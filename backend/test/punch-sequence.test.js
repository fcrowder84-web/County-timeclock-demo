'use strict';
process.env.TZ='UTC';

const assert = require('assert');
const { resolveCorrection,parsePunchEvent,requestedEvent }=require('../lib/punch-timestamps');
const { insertPunchIntoSequence, removePunchFromSequence, replaceDayPunchSequence } = require('../lib/punch-sequence');

function compact(sql) { return String(sql).replace(/\s+/g, ' ').trim(); }
function iso(value) { return value == null ? null : new Date(value).toISOString(); }

function makeClient(initialEntries = [], {overlap=false,pending=[]}={}) {
  let nextId = Math.max(0, ...initialEntries.map((row) => Number(row.id))) + 1;
  const entries = initialEntries.map((row) => ({ ...row }));
  const audits = [];

  return {
    entries,
    audits,
    async query(sql, params = []) {
      const text = compact(sql);
      if(text.startsWith('SELECT id FROM time_entries WHERE employee_id=$1')&&text.includes('NOT(id=ANY($7::int[]))')){
        return {rows:overlap?[{id:999}]:[]};
      }
      if (text.includes('FROM time_entries WHERE id=$1') && text.includes('FOR UPDATE')) {
        const [id, employeeId] = params;
        return { rows: entries.filter((row) => Number(row.id)===Number(id) && Number(row.employee_id)===Number(employeeId) && !row.deleted_at).map((row)=>({...row})) };
      }
      if (text.includes('FROM time_entries') && text.includes('(clock_in=$2::timestamp OR clock_out=$2::timestamp)')) {
        const [, punchAt] = params;
        return { rows: entries.filter((row) => !row.deleted_at && (iso(row.clock_in) === iso(punchAt) || iso(row.clock_out) === iso(punchAt))).slice(0, 1) };
      }
      if (text.includes('FROM time_entries') && (text.includes('clock_in::date=$2::timestamp::date') || text.includes('clock_in::date=$2::date'))) {
        const [, punchAt] = params;
        const day = iso(punchAt).slice(0, 10);
        return { rows: entries.filter((row) => !row.deleted_at && iso(row.clock_in).slice(0, 10) === day).sort((a, b) => new Date(a.clock_in) - new Date(b.clock_in)).map((row) => ({ ...row })) };
      }
      if (text.includes('FROM time_change_requests') && text.includes('time_entry_id=ANY')) {
        return { rows: pending.filter(row=>params[1].includes(row.time_entry_id)&&row.id!==params[2]) };
      }
      if (text.startsWith('INSERT INTO time_entry_audit')) {
        audits.push(params);
        return { rows: [] };
      }
      if (text.startsWith('UPDATE time_entries SET deleted_at=NOW()')) {
        const [id] = params;
        const row=entries.find((item)=>Number(item.id)===Number(id));
        row.deleted_at='now';
        return {rows:[{...row}]};
      }
      if (text.startsWith('UPDATE time_entries')) {
        const [clockIn, clockOut, id,clockInInstant,clockOutInstant] = params;
        const row = entries.find((item) => Number(item.id) === Number(id));
        assert(row, `time entry ${id} missing`);
        row.clock_in = clockIn;
        row.clock_out = clockOut;
        row.clock_in_instant=clockInInstant;row.clock_out_instant=clockOutInstant;
        row.status = clockOut ? 'closed' : 'open';
        return { rows: [{ ...row }] };
      }
      if (text.startsWith('INSERT INTO time_entries')) {
        const [employeeId, clockIn, clockOut, notes,clockInInstant,clockOutInstant] = params;
        const row = { id: nextId++, employee_id: employeeId, clock_in: clockIn, clock_out: clockOut, clock_in_instant:clockInInstant,clock_out_instant:clockOutInstant,notes, status: clockOut ? 'closed' : 'open', deleted_at: null };
        entries.push(row);
        return { rows: [{ ...row }] };
      }
      throw new Error(`unexpected SQL: ${text}`);
    },
  };
}

(async () => {
  // A mistaken 10:00 open punch plus an approved 8:00 punch is ordered as
  // 8:00 in / 10:00 out. The employee can delete the bad 10:00 first when
  // that is not what actually happened.
  let client = makeClient([
    { id: 1, employee_id: 7, clock_in: '2026-08-12T10:00:00', clock_out: null, status: 'open', deleted_at: null },
  ]);
  let result = await insertPunchIntoSequence({
    client,
    employeeId: 7,
    punchAt: '2026-08-12T08:00:00',
    actorEmployeeId: 22,
    reason: 'Forgot 8 AM punch',
  });
  assert.strictEqual(result.inferred_punch_type, 'clock_in');
  assert.strictEqual(result.entries.length, 1);
  assert.strictEqual(iso(result.entries[0].clock_in), '2026-08-12T08:00:00.000Z');
  assert.strictEqual(iso(result.entries[0].clock_out), '2026-08-12T10:00:00.000Z');

  // A later punch on an existing open row is placed as its clock out.
  client = makeClient([
    { id: 3, employee_id: 7, clock_in: '2026-08-12T08:00:00', clock_out: null, status: 'open', deleted_at: null },
  ]);
  result = await insertPunchIntoSequence({
    client,
    employeeId: 7,
    punchAt: '2026-08-12T17:00:00',
    actorEmployeeId: 22,
    reason: 'Forgot 5 PM punch',
  });
  assert.strictEqual(result.inferred_punch_type, 'clock_out');
  assert.strictEqual(iso(result.entries[0].clock_in), '2026-08-12T08:00:00.000Z');
  assert.strictEqual(iso(result.entries[0].clock_out), '2026-08-12T17:00:00.000Z');

  // With no punches on the date, the first approved punch starts an open row.
  client = makeClient([]);
  result = await insertPunchIntoSequence({
    client,
    employeeId: 7,
    punchAt: '2026-08-13T08:00:00',
    actorEmployeeId: 22,
    reason: 'Missing punch',
  });
  assert.strictEqual(result.inferred_punch_type, 'clock_in');
  assert.strictEqual(result.entries.length, 1);
  assert.strictEqual(iso(result.entries[0].clock_in), '2026-08-13T08:00:00.000Z');
  assert.strictEqual(result.entries[0].clock_out, null);

  // A supervisor can approve an older clock-in even with two other incomplete
  // dates, including a newer active day. Only the requested date is rebuilt.
  client=makeClient([
    {id:41,employee_id:7,clock_in:'2026-10-16T12:00:00',clock_out:null,status:'open',deleted_at:null},
    {id:42,employee_id:7,clock_in:'2026-10-18T12:00:00',clock_out:null,status:'open',deleted_at:null},
  ]);
  result=await insertPunchIntoSequence({
    client,employeeId:7,punchAt:'2026-10-15T12:00:00',
    actorEmployeeId:22,reason:'Historical missing clock-in',
  });
  assert.strictEqual(result.inferred_punch_type,'clock_in');
  assert.strictEqual(result.entries.length,1);
  assert.deepStrictEqual(client.entries.filter(row=>!row.clock_out).map(row=>iso(row.clock_in)),
    ['2026-10-16T12:00:00.000Z','2026-10-18T12:00:00.000Z','2026-10-15T12:00:00.000Z']);


  // Management removal operates on the day's chronological punch sequence.
  // Dan regression: 09:00,11:14,11:16,14:29,17:36 -> remove 11:14
  // must become 09:00-11:16 and 14:29-17:36, with no open row.
  client=makeClient([
    {id:202,employee_id:21,clock_in:'2026-09-23T09:00:00',clock_out:'2026-09-23T11:14:43',status:'closed',deleted_at:null},
    {id:214,employee_id:21,clock_in:'2026-09-23T11:16:59',clock_out:'2026-09-23T14:29:31',status:'closed',deleted_at:null},
    {id:230,employee_id:21,clock_in:'2026-09-23T17:36:32',clock_out:null,status:'open',deleted_at:null},
  ]);
  result=await removePunchFromSequence({
    client,employeeId:21,timeEntryId:202,punchKind:'out',
    actorEmployeeId:2,reason:'Correct first punch',
  });
  assert.strictEqual(result.entries.length,2);
  assert.strictEqual(iso(result.entries[0].clock_in),'2026-09-23T09:00:00.000Z');
  assert.strictEqual(iso(result.entries[0].clock_out),'2026-09-23T11:16:59.000Z');
  assert.strictEqual(iso(result.entries[1].clock_in),'2026-09-23T14:29:31.000Z');
  assert.strictEqual(iso(result.entries[1].clock_out),'2026-09-23T17:36:32.000Z');
  assert.strictEqual(result.entries.filter((row)=>!row.clock_out).length,0);

  client=makeClient([]);
  await assert.rejects(replaceDayPunchSequence({client,employeeId:7,workDate:'2026-11-01',punches:['2026-11-01 01:30'],actorEmployeeId:22,reason:'ambiguous'}),e=>e.statusCode===409);
  await replaceDayPunchSequence({client,employeeId:7,workDate:'2026-11-01',punches:['2026-11-01 01:30-05:00','2026-11-01 01:30-04:00'],actorEmployeeId:22,reason:'verified'});
  assert.equal(iso(client.entries[0].clock_in_instant),'2026-11-01T05:30:00.000Z');
  assert.equal(iso(client.entries[0].clock_out_instant),'2026-11-01T06:30:00.000Z');
  await insertPunchIntoSequence({client,employeeId:7,punchAt:'2026-11-01 02:30',actorEmployeeId:22,reason:'extra'});
  assert.equal(iso(client.entries[0].clock_out_instant),'2026-11-01T06:30:00.000Z');
  await removePunchFromSequence({client,employeeId:7,timeEntryId:client.entries[1].id,punchKind:'in',actorEmployeeId:22,reason:'remove extra'});
  assert.equal(iso(client.entries[0].clock_in_instant),'2026-11-01T05:30:00.000Z');
  assert.equal(iso(client.entries[0].clock_out_instant),'2026-11-01T06:30:00.000Z');
  // All correction paths share the same parser, including legacy wall-only
  // requests and explicit instants returned by mobile clients.
  const original={clock_in:'2026-11-01 01:45:00',clock_out:'2026-11-01 02:15:00',
    clock_in_instant:'2026-11-01T05:45:00Z',clock_out_instant:'2026-11-01T07:15:00Z'};
  const pair=resolveCorrection({entry:original,clockIn:'2026-11-01 01:45',clockOut:'2026-11-01 01:15-05:00'});
  assert.equal(iso(pair.clock_in_instant),'2026-11-01T05:45:00.000Z');
  assert.equal(iso(pair.clock_out_instant),'2026-11-01T06:15:00.000Z');
  assert.equal((pair.clock_out_instant-pair.clock_in_instant)/3600000,0.5);
  assert.throws(()=>resolveCorrection({entry:original,clockOut:'2026-11-01 01:15'}),/Ambiguous/);
  assert.throws(()=>parsePunchEvent('2026-03-08 02:15'),/Nonexistent/);
  assert.equal(parsePunchEvent('2026-08-12T19:45:00Z').timestamp,'2026-08-12 15:45:00.000');
  assert.equal(iso(requestedEvent({requested_clock_in_wall:pair.clock_out,requested_clock_in_instant:pair.clock_out_instant},'clock_in').instant),'2026-11-01T06:15:00.000Z');
  client=makeClient([{id:77,employee_id:7,clock_in:'2026-09-20 23:00:00',clock_out:'2026-09-21 01:00:00',status:'closed'}]);
  await assert.rejects(replaceDayPunchSequence({client,employeeId:7,workDate:'2026-09-20',punches:['2026-09-20 01:00','2026-09-20 23:00'],actorEmployeeId:22,reason:'Unsafe day editor'}),/overnight/);
  assert.equal(client.audits.length,0);
  assert.equal(client.entries[0].clock_out,'2026-09-21 01:00:00');
  // A different linked entry's pending request blocks the entire rebuild.
  const twoEntries=[
    {id:81,employee_id:7,clock_in:'2026-09-20 08:00',clock_out:'2026-09-20 12:00'},
    {id:82,employee_id:7,clock_in:'2026-09-20 13:00',clock_out:'2026-09-20 17:00'}
  ];
  client=makeClient(twoEntries,{pending:[{id:900,time_entry_id:82}]});
  await assert.rejects(removePunchFromSequence({client,employeeId:7,timeEntryId:81,punchKind:'out',actorEmployeeId:22,reason:'Do not change another request'}),/Resolve pending/);
  assert.deepStrictEqual(client.entries,twoEntries);
  assert.equal(client.audits.length,0);
  client=makeClient([],{overlap:true});
  await assert.rejects(replaceDayPunchSequence({client,employeeId:7,workDate:'2026-11-02',punches:['2026-11-02 00:15','2026-11-02 00:45'],actorEmployeeId:22,reason:'Overlapping legacy interval'}),/overlap/);
  assert.equal(client.entries.length,0);
  assert.equal(client.audits.length,0);
  console.log('punch sequence tests: PASS');
})().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
