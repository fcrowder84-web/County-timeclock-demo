'use strict';

// Keep wall timestamps separate from absolute instants throughout re-pairing.
const eastern = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});
function easternWall(date) {
  const p = Object.fromEntries(eastern.formatToParts(date).map(x => [x.type,x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}.${String(date.getUTCMilliseconds()).padStart(3,'0')}`;
}
function punchError(message,statusCode=409) { return Object.assign(new Error(message),{statusCode}); }
function wallInput(value) {
  // pg returns timestamp WITHOUT time zone as a local Date, not an instant.
  if (value instanceof Date) {
    const p=n=>String(n).padStart(2,'0');
    return `${value.getFullYear()}-${p(value.getMonth()+1)}-${p(value.getDate())} ${p(value.getHours())}:${p(value.getMinutes())}:${p(value.getSeconds())}.${String(value.getMilliseconds()).padStart(3,'0')}`;
  }
  return String(value||'');
}
function parsePunchEvent(value) {
  const m=wallInput(value).match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/);
  if(!m) throw punchError('Valid punch date and time are required',400);
  const wall=`${m[1]} ${m[2]}:${m[3]||'00'}.${(m[4]||'').padEnd(3,'0')}`;
  const candidates=['-04:00','-05:00'].map(offset=>new Date(wall.replace(' ','T')+offset))
    .filter(d=>Number.isFinite(+d)&&easternWall(d)===wall);
  if(m[5]) {
    const instant=new Date(wall.replace(' ','T')+m[5]);
    if(!Number.isFinite(+instant)||!candidates.some(d=>+d===+instant))
      throw punchError('Punch offset does not match the selected Eastern wall time');
    return {timestamp:wall,instant};
  }
  if(candidates.length!==1) throw punchError('Ambiguous or nonexistent Eastern punch time; specify the actual offset (-04:00 or -05:00)');
  return {timestamp:wall,instant:candidates[0]};
}
function parsePunchTimestamp(value) { return parsePunchEvent(value).instant; }
function retained(entry,kind) {
  const timestamp=entry[kind+'_wall']||wallInput(entry[kind]);
  const verified=entry[kind+'_instant'];
  if(verified) return {timestamp:easternWall(new Date(verified)),instant:new Date(verified)};
  return parsePunchEvent(timestamp);
}
function eventPair(events,i) {
  return {clock_in:events[i].timestamp,clock_out:events[i+1]?.timestamp||null,
    clock_in_instant:events[i].instant,clock_out_instant:events[i+1]?.instant||null};
}
function changedPair(row,next) {
  return +retained(row,'clock_in').instant!==+next.clock_in_instant ||
    Boolean(row.clock_out)!==Boolean(next.clock_out) ||
    (row.clock_out && +retained(row,'clock_out').instant!==+next.clock_out_instant);
}
const WALL_COLUMNS = "*,to_char(clock_in,'YYYY-MM-DD HH24:MI:SS.MS') AS clock_in_wall,to_char(clock_out,'YYYY-MM-DD HH24:MI:SS.MS') AS clock_out_wall";

async function insertPunchIntoSequence({
  client,
  employeeId,
  punchAt,
  actorEmployeeId,
  reason,
  ignoreRequestId = null,
}) {
  const parsedPunch = parsePunchEvent(punchAt);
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

  if (entries.length) {
    const entryIds = entries.map((row) => Number(row.id));
    const linkedPending = await client.query(
      `SELECT id
         FROM time_change_requests
        WHERE employee_id=$1
          AND status='pending'
          AND time_entry_id=ANY($2::int[])
          AND ($3::int IS NULL OR id<>$3::int)
        LIMIT 1`,
      [employeeId, entryIds, ignoreRequestId],
    );
    if (linkedPending.rows.length) {
      const error = new Error('Resolve the other pending punch correction on this date before inserting another punch');
      error.statusCode = 409;
      throw error;
    }
  }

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

    await client.query(
      `INSERT INTO time_entry_audit(
         time_entry_id,changed_by_employee_id,old_clock_in,old_clock_out,
         new_clock_in,new_clock_out,reason
       ) VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [oldRow.id, actorEmployeeId, oldRow.clock_in, oldRow.clock_out, next.clock_in, next.clock_out, reason],
    );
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
    await client.query(
      `INSERT INTO time_entry_audit(
         time_entry_id,changed_by_employee_id,old_clock_in,old_clock_out,
         new_clock_in,new_clock_out,reason
       ) VALUES($1,$2,NULL,NULL,$3,$4,$5)`,
      [inserted.rows[0].id, actorEmployeeId, next.clock_in, next.clock_out, reason],
    );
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

  // Retire surplus rows before rebuilding so an old open row cannot collide
  // with the one-open-punch unique index during the transaction.
  for(let i=desired.length;i<entries.length;i+=1){
    const oldRow=entries[i];
    await client.query(
      `INSERT INTO time_entry_audit(time_entry_id,changed_by_employee_id,old_clock_in,old_clock_out,new_clock_in,new_clock_out,reason) VALUES($1,$2,$3,$4,NULL,NULL,$5)`,
      [oldRow.id,actorEmployeeId,oldRow.clock_in,oldRow.clock_out,reason],
    );
    await client.query(
      `UPDATE time_entries SET deleted_at=NOW(),deleted_by_employee_id=$2,deletion_reason=$3 WHERE id=$1 AND deleted_at IS NULL`,
      [oldRow.id,actorEmployeeId,reason],
    );
  }
  for(let i=0;i<desired.length;i+=1){
    const oldRow=entries[i],next=desired[i];
    const changed=changedPair(oldRow,next);
    if(!changed) continue;
    await client.query(
      `INSERT INTO time_entry_audit(time_entry_id,changed_by_employee_id,old_clock_in,old_clock_out,new_clock_in,new_clock_out,reason) VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [oldRow.id,actorEmployeeId,oldRow.clock_in,oldRow.clock_out,next.clock_in,next.clock_out,reason],
    );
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
  if(old.length){const pending=await client.query(`SELECT id FROM time_change_requests WHERE employee_id=$1 AND status='pending' AND time_entry_id=ANY($2::int[]) LIMIT 1`,[employeeId,old.map(r=>Number(r.id))]);if(pending.rows.length){const e=new Error('Resolve pending punch corrections on this date before editing the day');e.statusCode=409;throw e;}}
  for(const row of old){await client.query(`INSERT INTO time_entry_audit(time_entry_id,changed_by_employee_id,old_clock_in,old_clock_out,new_clock_in,new_clock_out,reason) VALUES($1,$2,$3,$4,NULL,NULL,$5)`,[row.id,actorEmployeeId,row.clock_in,row.clock_out,reason]);await client.query(`UPDATE time_entries SET deleted_at=NOW(),deleted_by_employee_id=$2,deletion_reason=$3 WHERE id=$1 AND deleted_at IS NULL`,[row.id,actorEmployeeId,reason]);}
  const created=[];for(let i=0;i<events.length;i+=2){const pair=eventPair(events,i),ci=pair.clock_in,co=pair.clock_out;const row=(await client.query(`INSERT INTO time_entries(employee_id,clock_in,clock_out,notes,status,clock_in_instant,clock_out_instant) VALUES($1,$2,$3,$4,CASE WHEN $3::timestamp IS NULL THEN 'open' ELSE 'closed' END,$5,$6) RETURNING *`,[employeeId,ci,co,reason,pair.clock_in_instant,pair.clock_out_instant])).rows[0];created.push(row);await client.query(`INSERT INTO time_entry_audit(time_entry_id,changed_by_employee_id,old_clock_in,old_clock_out,new_clock_in,new_clock_out,reason) VALUES($1,$2,NULL,NULL,$3,$4,$5)`,[row.id,actorEmployeeId,row.clock_in,row.clock_out,reason]);}
  return {entries:created,punch_count:events.length};
}

module.exports = { insertPunchIntoSequence, removePunchFromSequence, replaceDayPunchSequence, parsePunchTimestamp, parsePunchEvent };
