'use strict';

const assert = require('assert');
const { createEmployeeRouter, validDate } = require('../routes/employee');

function noop(req, res, next) { if (next) next(); }
function allow() { return noop; }
function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
  };
}
function handlerFor(router, method, path) {
  const layer = router.stack.find((x) => x.route && x.route.path === path && x.route.methods[method]);
  assert(layer, `${method.toUpperCase()} ${path} missing`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
function compact(sql) { return String(sql).replace(/\s+/g, ' ').trim(); }

(async () => {
  const period = { pay_period_start: '2026-08-03', pay_period_end: '2026-08-16' };

  assert(validDate('2026-08-12T08:00:00Z'));
  assert.strictEqual(validDate('not-a-date'), null);

  const router = createEmployeeRouter({
    requireUser: noop,
    requireAnyPermission: allow,
    canAccessEmployee: async () => true,
    getRequestedPayPeriod: async () => period,
    audit: async () => {},
    pool: {
      query: async () => { throw new Error('unexpected query'); },
      connect: async () => { throw new Error('unexpected connect'); },
    },
  });

  assert.deepStrictEqual(
    router.stack.filter((x) => x.route).map((x) => `${Object.keys(x.route.methods)[0]} ${x.route.path}`),
    [
      'post /submit-timecard',
      'post /employee/unlock-timecard',
      'get /employee/my-timecard',
      'get /employee/denied-change-requests',
      'post /employee/denied-change-requests/:requestId/acknowledge',
      'get /employee/activity-log',
      'post /employee/edit-time-entry',
      'post /employee/request-time-change',
      'post /employee/withdraw-time-change',
      'post /supervisor/replace-day-punches',
      'post /supervisor/add-time-entry',
      'post /supervisor/approve-single-punch',
    ],
  );

  const signingQueries=[];
  const signingClient={
    async query(sql){
      const text=compact(sql);signingQueries.push(text);
      if(['BEGIN','COMMIT','ROLLBACK'].includes(text))return {rows:[]};
      if(text.startsWith('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE'))return {rows:[{id:7}]};
      if(text.startsWith('SELECT id FROM time_entries'))return {rows:[]};
      if(text.includes('FROM pay_period_approvals'))return {rows:[]};
      if(text.startsWith('SELECT tcr.id FROM time_change_requests'))return {rows:[]};
      if(text.startsWith('INSERT INTO pay_period_approvals'))return {rows:[{id:1}]};
      if(text.startsWith('INSERT INTO timeclock_audit_log'))return {rows:[]};
      throw new Error('unexpected signing SQL: '+text);
    },release(){},
  };
  const signingRouter=createEmployeeRouter({requireUser:noop,requireAnyPermission:allow,
    canAccessEmployee:async()=>true,getRequestedPayPeriod:async()=>period,audit:async()=>{},
    pool:{connect:async()=>signingClient}});
  let signingResponse=makeRes();
  await handlerFor(signingRouter,'post','/submit-timecard')({user:{id:7},body:{}},signingResponse);
  assert.strictEqual(signingResponse.statusCode,200);
  assert(signingQueries.findIndex(q=>q.startsWith('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE'))
    <signingQueries.findIndex(q=>q.startsWith('SELECT id FROM time_entries')),
  'signing must lock the employee before checking for an open punch');

  let res = makeRes();
  await handlerFor(router, 'post', '/employee/edit-time-entry')(
    { user: { id: 7 }, body: {} },
    res,
  );
  assert.strictEqual(res.statusCode, 403);
  assert.match(res.body.error, /supervisor approval/i);

  res = makeRes();
  await handlerFor(router, 'post', '/employee/request-time-change')(
    { user: { id: 7 }, body: { time_entry_id: 1, employee_reason: 'fix' } },
    res,
  );
  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /punch date and time/i);

  const otherEmployeeRouter = createEmployeeRouter({
    requireUser: noop,
    requireAnyPermission: allow,
    canAccessEmployee: async () => true,
    getRequestedPayPeriod: async () => period,
    audit: async () => {},
    pool: {
      async connect(){const read=this.query;return {async query(sql,args){const q=compact(sql);if(['BEGIN','COMMIT','ROLLBACK'].includes(q))return {rows:[]};if(q.startsWith('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE'))return {rows:[{id:7}]};return read(sql,args);},release(){}};},
      query: async () => ({ rows: [{ id: 1, employee_id: 99, clock_in: '2026-08-12T08:00:00Z' }] }),
    },
  });
  res = makeRes();
  await handlerFor(otherEmployeeRouter, 'post', '/employee/request-time-change')(
    {
      user: { id: 7 },
      body: {
        time_entry_id: 1,
        requested_clock_out: '2026-08-12T17:00:00Z',
        employee_reason: 'fix',
      },
    },
    res,
  );
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual(res.body.error, 'Cannot modify another employee');

  const invalidPairRouter = createEmployeeRouter({
    requireUser: noop,
    requireAnyPermission: allow,
    canAccessEmployee: async () => true,
    getRequestedPayPeriod: async () => period,
    audit: async () => {},
    pool: {
      async connect(){const read=this.query;return {async query(sql,args){const q=compact(sql);if(['BEGIN','COMMIT','ROLLBACK'].includes(q))return {rows:[]};if(q.startsWith('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE'))return {rows:[{id:7}]};return read(sql,args);},release(){}};},
      query: async () => ({
        rows: [{
          id: 1,
          employee_id: 7,
          clock_in: '2026-08-12T08:00:00Z',
          clock_out: '2026-08-12T17:00:00Z',
        }],
      }),
    },
  });
  res = makeRes();
  await handlerFor(invalidPairRouter, 'post', '/employee/request-time-change')(
    {
      user: { id: 7 },
      body: {
        time_entry_id: 1,
        requested_clock_in: '2026-08-12T19:45:00Z',
        employee_reason: 'wrong AM/PM',
      },
    },
    res,
  );
  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /Clock out must be after clock in/);

  // A single Add Punch request is stored independently. It does not require
  // the employee to invent the matching in/out punch in the request form.
  const singleQueries = [];
  const singleAudit = [];
  const singlePunchRouter = createEmployeeRouter({
    requireUser: noop,
    requireAnyPermission: allow,
    canAccessEmployee: async () => true,
    getRequestedPayPeriod: async () => period,
    audit: async (...args) => singleAudit.push(args),
    pool: {
      async connect(){const read=this.query;return {async query(sql,args){const q=compact(sql);if(['BEGIN','COMMIT','ROLLBACK'].includes(q))return {rows:[]};if(q.startsWith('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE'))return {rows:[{id:7}]};return read(sql,args);},release(){}};},
      query: async (sql) => {
        const text = compact(sql);
        singleQueries.push(text);
        if (text.includes('FROM pay_period_approvals')) return { rows: [] };
        if (text.includes('FROM time_entries')) return { rows: [] };
        if (text.includes('FROM time_change_requests') && text.includes('requested_clock_out IS NULL')) return { rows: [] };
        if (text.startsWith('INSERT INTO time_change_requests')) return { rows: [{ id: 42 }] };
        throw new Error(`unexpected single punch query: ${text}`);
      },
    },
  });
  res = makeRes();
  await handlerFor(singlePunchRouter, 'post', '/employee/request-time-change')(
    {
      user: { id: 7 },
      body: {
        requested_punch: '2026-08-12T08:00:00Z',
        employee_reason: 'Forgot to clock in',
      },
    },
    res,
  );
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.request_id, 42);
  assert.match(res.body.message, /waiting for supervisor approval/i);
  assert(singleQueries.some((sql) => sql.startsWith('INSERT INTO time_change_requests')));
  assert(singleAudit.some((call) => call[1] === 'request_single_punch'));

  async function makeSubmitRouter({ openRows = [], approvalRows = [], pendingRows = [] }) {
    const txQueries = [];
    const client = {
      async query(sql) {
        const text = compact(sql);
        txQueries.push(text);
        if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] };
        if (text.startsWith('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE')) return { rows: [{id:7}] };
        if (text.startsWith('SELECT id FROM time_entries')) return { rows: openRows };
        if (text.startsWith('SELECT * FROM pay_period_approvals')) return { rows: approvalRows };
        if (text.startsWith('SELECT tcr.id FROM time_change_requests')) return {rows:pendingRows};
        if (text.startsWith('UPDATE pay_period_approvals')) return { rows: [] };
        if (text.startsWith('INSERT INTO pay_period_approvals')) return { rows: [] };
        if (text.startsWith('INSERT INTO timeclock_audit_log')) return { rows: [] };
        throw new Error(`unexpected submit query: ${text}`);
      },
      release() {},
    };
    const submitRouter = createEmployeeRouter({
      requireUser: noop,
      requireAnyPermission: allow,
    canAccessEmployee: async () => true,
      getRequestedPayPeriod: async () => period,
      audit: async () => {},
      pool: {
        query: async () => { throw new Error('pool query not expected'); },
        connect: async () => client,
      },
    });
    return { submitRouter, txQueries };
  }

  const signed = await makeSubmitRouter({
    approvalRows: [{ id: 4, employee_signed_at: '2026-08-12T18:00:00Z', status: 'employee_submitted' }],
  });
  res = makeRes();
  await handlerFor(signed.submitRouter, 'post', '/submit-timecard')(
    { user: { id: 7 }, body: {}, query: {} },
    res,
  );
  assert.strictEqual(res.statusCode, 409);
  assert.match(res.body.error, /already signed/i);
  assert(signed.txQueries.some((sql) => sql.includes('deleted_at IS NULL')));
  assert(signed.txQueries.includes('ROLLBACK'));

  const openPunch = await makeSubmitRouter({ openRows: [{ id: 9 }] });
  res = makeRes();
  await handlerFor(openPunch.submitRouter, 'post', '/submit-timecard')(
    { user: { id: 7 }, body: {}, query: {} },
    res,
  );
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(res.body.error, 'Clock out before submitting your timecard');

  const pending = await makeSubmitRouter({pendingRows:[{id:37}]});
  res=makeRes();
  await handlerFor(pending.submitRouter,'post','/submit-timecard')({user:{id:7},body:{}},res);
  assert.strictEqual(res.statusCode,409);
  assert.match(res.body.error,/pending punch corrections/i);
  assert(!pending.txQueries.some(sql=>sql.startsWith('INSERT INTO pay_period_approvals')||sql.startsWith('UPDATE pay_period_approvals')));

  // A signed employee may unlock only before a supervisor or payroll approves.
  async function unlockWithApproval(approval) {
    const queries = [];
    const auditEvents = [];
    const client = {
      async query(sql,args) {
        const q = compact(sql);
        queries.push(q);
        if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(q)) return {rows:[]};
        if (q.startsWith('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE')) return {rows:[{id:7}]};
        if (q.includes('FROM pay_period_approvals')) return {rows:approval ? [approval] : []};
        if (q.startsWith('UPDATE pay_period_approvals')) return {rows:[]};
        if (q.startsWith('INSERT INTO timeclock_audit_log')) {
          auditEvents.push(args);
          return {rows:[]};
        }
        throw new Error('Unexpected unlock query: '+q);
      },
      release() {},
    };
    const unlockRouter = createEmployeeRouter({
      requireUser:noop, requireAnyPermission:allow,
      canAccessEmployee:async()=>true, getRequestedPayPeriod:async()=>period,
      audit:async (...args)=>auditEvents.push(args),
      pool:{connect:async()=>client},
    });
    const response = makeRes();
    await handlerFor(unlockRouter,'post','/employee/unlock-timecard')(
      {user:{id:7},body:{period_start:period.pay_period_start}},response);
    return {response,queries,auditEvents};
  }
  const unlocked = await unlockWithApproval({id:4,status:'employee_submitted',
    employee_signed_at:'2026-08-12T18:00:00Z', supervisor_approved_at:null, payroll_finalized_at:null});
  assert.strictEqual(unlocked.response.statusCode,200);
  assert(unlocked.queries.some(q=>q.includes("SET status='returned_to_employee',employee_signed_at=NULL")));
  assert(unlocked.queries.includes('COMMIT'));
  assert(unlocked.auditEvents.some(event=>event[1]==='employee_unlock_timecard'));
  assert.equal(JSON.parse(unlocked.auditEvents.find(event=>event[1]==='employee_unlock_timecard')[4]).previous_approval.employee_signed_at,
    '2026-08-12T18:00:00Z');
  assert(unlocked.queries.findIndex(q=>q.startsWith('INSERT INTO timeclock_audit_log'))<unlocked.queries.indexOf('COMMIT'));
  for (const approval of [
    null,
    {id:4,status:'open',employee_signed_at:null},
    {id:4,status:'employee_submitted',employee_signed_at:'2026-08-12T18:00:00Z',supervisor_approved_at:'2026-08-13T09:00:00Z'},
    {id:4,status:'employee_submitted',employee_signed_at:'2026-08-12T18:00:00Z',payroll_finalized_at:'2026-08-13T09:00:00Z'},
  ]) {
    const rejected=await unlockWithApproval(approval);
    assert.strictEqual(rejected.response.statusCode,409);
    assert(rejected.queries.includes('ROLLBACK'));
    assert(!rejected.queries.some(q=>q.startsWith('UPDATE pay_period_approvals')));
  }

  // The employee timecard query must always hide soft-deleted work intervals.
  const timecardQueries = [];
  const timecardRouter = createEmployeeRouter({
    requireUser: noop,
    requireAnyPermission: allow,
    canAccessEmployee: async () => true,
    getRequestedPayPeriod: async () => period,
    audit: async () => {},
    pool: {
      connect: async () => { throw new Error('unexpected connect'); },
      query: async (sql) => {
        const text = compact(sql);
        timecardQueries.push(text);
        if (text.includes('FROM pay_period_approvals')) return { rows: [] };
        if (text.includes('FROM time_entries')) return { rows: [] };
        if (text.includes('FROM leave_entries')) return { rows: [] };
        if (text.includes('FROM time_change_requests')) return { rows: [] };
        if (text.includes('FROM forced_lunch_setting_history')) return { rows: [] };
        if (text.includes('FROM forced_lunch_waivers')) return { rows: [] };
        if (text.includes('FROM forced_lunch_waiver_requests')) return { rows: [] };
        if (text.includes('FROM weekly_hours_cap_history')) return { rows: [{employee_id:7,effective_date_iso:period.pay_period_start,weekly_hours_cap:32}] };
        if (text.includes('FROM weekly_cap_extra_hours')) return { rows: [] };
        throw new Error(`unexpected timecard query: ${text}`);
      },
    },
  });
  res = makeRes();
  await handlerFor(timecardRouter, 'get', '/employee/my-timecard')(
    { user: { id: 7, weekly_hours_cap: 40 }, body: {}, query: {} },
    res,
  );
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body.timecard_summary.weekly_hours_caps, [32, 32]);
  const timeEntryRead = timecardQueries.find((sql) => sql.includes('FROM time_entries')) || '';
  assert.match(timeEntryRead, /deleted_at IS NULL/);

  console.log('employee route tests: PASS');
})().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});

// Regression: activity-log must cast employee IDs explicitly when the same
// PostgreSQL parameter is also compared as text.
{
  const fs = require('fs');
  const routeSource = fs.readFileSync(require.resolve('../routes/employee'), 'utf8');
  const integerComparisons = routeSource.match(/employee_id=\$1::int/g) || [];
  assert.ok(integerComparisons.length >= 4);
}


