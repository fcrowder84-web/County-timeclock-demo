'use strict';

const {writePunchAudit}=require('./punch-audit');
const {parsePunchEvent,parsePunchTimestamp,retained,wallInput,WALL_COLUMNS,assertSameDayEntries,resolveEndpoint,assertNoPunchOverlap}=require('./punch-timestamps');
function eventPair(events,i) {
  return {clock_in:events[i].timestamp,clock_out:events[i+1]?.timestamp||null,
    clock_in_instant:events[i].instant,clock_out_instant:events[i+1]?.instant||null};
}
function changedPair(row,next) {
  return +retained(row,'clock_in').instant!==+next.clock_in_instant ||
    Boolean(row.clock_out)!==Boolean(next.clock_out) ||
    (row.clock_out && +retained(row,'clock_out').instant!==+next.clock_out_instant);
}

// Each rebuild is prepared from locked rows. Check every resulting pair
// against rows outside that rebuild, including earlier overnight intervals.
async function validateRebuild(client,employeeId,entries,desired) {
  const excluded=entries.map(row=>Number(row.id));
  for(const pair of desired) await assertNoPunchOverlap(client,employeeId,null,pair,excluded);
}
async function assertNoLinkedPending(client,employeeId,entries,ignoreRequestId=null) {
  if(!entries.length)return;
  const pending=await client.query(
    `SELECT id FROM time_change_requests
      WHERE employee_id=$1 AND status='pending' AND time_entry_id=ANY($2::int[])
        AND ($3::int IS NULL OR id<>$3::int) LIMIT 1`,
    [employeeId,entries.map(row=>Number(row.id)),ignoreRequestId]);
  if(pending.rows.length)throw Object.assign(new Error('Resolve pending punch corrections on this date before rebuilding the punch sequence'),{statusCode:409});
}

async function insertPunchIntoSequence({
  client,
  employeeId,
  punchAt,
  actorEmployeeId,
  reason,
  ignoreRequestId = null,
  punchInstant = null,
}) {
  const parsedPunch = resolveEndpoint(punchAt,null,'clock_in',punchInstant);
  punchAt=parsedPunch.timestamp;

  const entriesResult = await client.query(
    `SELECT ${WALL_COLUMNS}
       FROM time_entries
      WHERE employee_id=$1
        AND deleted_at IS NULL
        AND clock_in::date=$2::timestamp::date
      ORDER BY recurring_resolved_instant(clock_in,clock_in_instant),id
      FOR UPDATE`,
    [employeeId, punchAt],
  );
  const entries = entriesResult.rows;
  assertSameDayEntries(entries,punchAt.slice(0,10));

  await assertNoLinkedPending(client,employeeId,entries,ignoreRequestId);

  const events = [];
  for (const entry of entries) {
    events.push({ ...retained(entry,'clock_in'), source_entry_id: Number(entry.id), source_kind: 'clock_in' });
    if (entry.clock_out) {
      events.push({ ...retained(entry,'clock_out'), source_entry_id: Number(entry.id), source_kind: 'clock_out' });
    }
  }
  events.push({ ...parsedPunch, source_entry_id: null, source_kind: 'inserted' });
  events.sort((a, b) => a.instant-b.instant);

  for (let i = 1; i < events.length; i += 1) {
    if (+events[i - 1].instant===+events[i].instant) {
      const error = new Error('That punch already exists');
      error.statusCode = 409;
      throw error;
    }
  }

  const insertedIndex = events.findIndex((event) => event.source_kind === 'inserted');
  const inferredPunchType = insertedIndex % 2 === 0 ? 'clock_in' : 'clock_out';
  const desired = [];
  for (let i = 0; i < events.length; i += 2) {
    desired.push(eventPair(events,i));
  }

  await validateRebuild(client,employeeId,entries,desired);

  // An existing open row is always the last row. If adding the missing punch
  // makes the event count even, close that row first so the one-open-punch
  // unique index cannot be violated transiently while the day is rebuilt.
  const existingOpenIndex = entries.findIndex((row) => !row.clock_out);
  const updateOrder = [];
  if (existingOpenIndex >= 0) updateOrder.push(existingOpenIndex);
  for (let i = 0; i < entries.length; i += 1) {
    if (i !== existingOpenIndex) updateOrder.push(i);
  }

  for (const i of updateOrder) {
    const oldRow = entries[i];
    const next = desired[i];
    if (!next) continue;
    const changed = changedPair(oldRow,next);
    if (!changed) continue;

    await writePunchAudit(client,oldRow.id,actorEmployeeId,oldRow,next,reason);
    await client.query(
      `UPDATE time_entries
          SET clock_in=$1,
              clock_out=$2,clock_in_instant=$4,clock_out_instant=$5,
              status=CASE WHEN $2::timestamp IS NULL THEN 'open' ELSE 'closed' END
        WHERE id=$3
          AND deleted_at IS NULL`,
      [next.clock_in, next.clock_out, oldRow.id,next.clock_in_instant,next.clock_out_instant],
    );
  }

  for (let i = entries.length; i < desired.length; i += 1) {
    const next = desired[i];
    const inserted = await client.query(
      `INSERT INTO time_entries(employee_id,clock_in,clock_out,notes,status,clock_in_instant,clock_out_instant)
       VALUES($1,$2,$3,$4,CASE WHEN $3::timestamp IS NULL THEN 'open' ELSE 'closed' END,$5,$6)
       RETURNING *`,
      [employeeId, next.clock_in, next.clock_out, reason,next.clock_in_instant,next.clock_out_instant],
    );
    await writePunchAudit(client,inserted.rows[0].id,actorEmployeeId,null,next,reason);
  }

  const rebuilt = await client.query(
    `SELECT ${WALL_COLUMNS}
       FROM time_entries
      WHERE employee_id=$1
        AND deleted_at IS NULL
        AND clock_in::date=$2::timestamp::date
      ORDER BY recurring_resolved_instant(clock_in,clock_in_instant),id`,
    [employeeId, punchAt],
  );

  return {
    inferred_punch_type: inferredPunchType,
    inserted_index: insertedIndex,
    events,
    entries: rebuilt.rows,
  };
}


async function removePunchFromSequence({ client, employeeId, timeEntryId, punchKind, actorEmployeeId, reason }) {
  const targetResult = await client.query(
    `SELECT ${WALL_COLUMNS} FROM time_entries WHERE id=$1 AND employee_id=$2 AND deleted_at IS NULL LIMIT 1 FOR UPDATE`,
    [timeEntryId, employeeId],
  );
  const target = targetResult.rows[0] || null;
  if (!target) { const error=new Error('Time entry not found'); error.statusCode=404; throw error; }
  const removeAt = punchKind === 'out' ? target.clock_out : target.clock_in;
  if (!removeAt) { const error=new Error('Selected punch does not exist'); error.statusCode=409; throw error; }

  const entriesResult = await client.query(
    `SELECT ${WALL_COLUMNS} FROM time_entries WHERE employee_id=$1 AND deleted_at IS NULL AND clock_in::date=$2::timestamp::date ORDER BY recurring_resolved_instant(clock_in,clock_in_instant),id FOR UPDATE`,
    [employeeId, target.clock_in_wall||wallInput(target.clock_in)],
  );
  const entries=entriesResult.rows;
  assertSameDayEntries(entries,wallInput(target.clock_in_wall||target.clock_in).slice(0,10));
  await assertNoLinkedPending(client,employeeId,entries);
  const events=[];
  for (const entry of entries) {
    events.push({ ...retained(entry,'clock_in'),source_entry_id:Number(entry.id),source_kind:'in'});
    if(entry.clock_out) events.push({ ...retained(entry,'clock_out'),source_entry_id:Number(entry.id),source_kind:'out'});
  }
  const removeIndex=events.findIndex((event)=>Number(event.source_entry_id)===Number(timeEntryId)&&event.source_kind===punchKind);
  if(removeIndex<0){const error=new Error('Punch could not be located in the day sequence');error.statusCode=409;throw error;}
  events.splice(removeIndex,1);
  events.sort((a,b)=>a.instant-b.instant);
  const desired=[];
  for(let i=0;i<events.length;i+=2) desired.push(eventPair(events,i));

  await validateRebuild(client,employeeId,entries,desired);

  // Retire surplus rows before rebuilding so an old open row cannot collide
  // with the one-open-punch unique index during the transaction.
  for(let i=desired.length;i<entries.length;i+=1){
    const oldRow=entries[i];
    await writePunchAudit(client,oldRow.id,actorEmployeeId,oldRow,null,reason);
    await client.query(
      `UPDATE time_entries SET deleted_at=NOW(),deleted_by_employee_id=$2,deletion_reason=$3 WHERE id=$1 AND deleted_at IS NULL`,
      [oldRow.id,actorEmployeeId,reason],
    );
  }
  for(let i=0;i<desired.length;i+=1){
    const oldRow=entries[i],next=desired[i];
    const changed=changedPair(oldRow,next);
    if(!changed) continue;
    await writePunchAudit(client,oldRow.id,actorEmployeeId,oldRow,next,reason);
    await client.query(
      `UPDATE time_entries SET clock_in=$1,clock_out=$2,clock_in_instant=$4,clock_out_instant=$5,status=CASE WHEN $2::timestamp IS NULL THEN 'open' ELSE 'closed' END WHERE id=$3 AND deleted_at IS NULL`,
      [next.clock_in,next.clock_out,oldRow.id,next.clock_in_instant,next.clock_out_instant],
    );
  }
  const rebuilt=await client.query(
    `SELECT ${WALL_COLUMNS} FROM time_entries WHERE employee_id=$1 AND deleted_at IS NULL AND clock_in::date=$2::timestamp::date ORDER BY recurring_resolved_instant(clock_in,clock_in_instant),id`,
    [employeeId,target.clock_in_wall||wallInput(target.clock_in)],
  );
  return {removed_timestamp:removeAt,entries:rebuilt.rows};
}


async function replaceDayPunchSequence({ client, employeeId, workDate, punches, actorEmployeeId, reason }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(workDate || '')) || !Array.isArray(punches)) { const e=new Error('Valid work date and punch list are required'); e.statusCode=400; throw e; }
  const events=punches.map(parsePunchEvent).sort((a,b)=>a.instant-b.instant);
  for(let i=0;i<events.length;i+=1){ if(!events[i].timestamp.startsWith(workDate+' ')){const e=new Error('All punches must be on the selected work date');e.statusCode=400;throw e;} if(i&&+events[i].instant===+events[i-1].instant){const e=new Error('Duplicate punch times are not allowed');e.statusCode=409;throw e;} }
  const old=(await client.query(`SELECT ${WALL_COLUMNS} FROM time_entries WHERE employee_id=$1 AND deleted_at IS NULL AND clock_in::date=$2::date ORDER BY recurring_resolved_instant(clock_in,clock_in_instant),id FOR UPDATE`,[employeeId,workDate])).rows;
  assertSameDayEntries(old,workDate);
  await assertNoLinkedPending(client,employeeId,old);
  const desired=[];
  for(let i=0;i<events.length;i+=2)desired.push(eventPair(events,i));
  await validateRebuild(client,employeeId,old,desired);
  for(const row of old){await writePunchAudit(client,row.id,actorEmployeeId,row,null,reason);await client.query(`UPDATE time_entries SET deleted_at=NOW(),deleted_by_employee_id=$2,deletion_reason=$3 WHERE id=$1 AND deleted_at IS NULL`,[row.id,actorEmployeeId,reason]);}
  const created=[];for(const pair of desired){const ci=pair.clock_in,co=pair.clock_out;const row=(await client.query(`INSERT INTO time_entries(employee_id,clock_in,clock_out,notes,status,clock_in_instant,clock_out_instant) VALUES($1,$2,$3,$4,CASE WHEN $3::timestamp IS NULL THEN 'open' ELSE 'closed' END,$5,$6) RETURNING *`,[employeeId,ci,co,reason,pair.clock_in_instant,pair.clock_out_instant])).rows[0];created.push(row);await writePunchAudit(client,row.id,actorEmployeeId,null,pair,reason);}
  return {entries:created,punch_count:events.length};
}

module.exports = { insertPunchIntoSequence, removePunchFromSequence, replaceDayPunchSequence, parsePunchTimestamp, parsePunchEvent };
