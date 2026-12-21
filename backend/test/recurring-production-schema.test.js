'use strict';
// Uses the repository's structure-only schema plus relevant subsequent
// migrations, not production records. The CI service is disposable.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {normalizePermissions,deriveLegacyRole,currentAuthorizationForUser}=require('../lib/permissions');
const snapshotValidation={...require('../lib/portal-directory-snapshot'),...require('../lib/portal-authorization')};
const path=require('node:path');
const {Pool}=require('pg');
const {processDay,recordReview,runRecurringGeneration}=require('../lib/recurring-generation-job');
const {findGeneration}=require('../lib/recurring-generation-store');
const {recurringConflictDays,recurringPayrollReviewDays,unresolvedRecurringDays,coverageNeedsReview,loadCoverageRows}=require('../lib/recurring-generation-conflicts');
const {replaceDayPunchSequence,insertPunchIntoSequence,removePunchFromSequence}=require('../lib/punch-sequence');
const {createQuickPunchRouter}=require('../routes/quick-punch');
const {createLeaveRouter}=require('../routes/leave');
const {createPayrollRouter,finalizationState}=require('../routes/payroll');
const {createEmployeeRouter}=require('../routes/employee');
const {createSupervisorRouter}=require('../routes/supervisor');
const {createSettingsRouter}=require('../routes/settings');
const {loadHolidayCalendar,lockHolidayYear}=require('../lib/holiday-calendar');
const {createTeamStructureRouter}=require('../routes/team-structure');
const {canManageTeamStructureScope}=require('../lib/team-scope');
const {installTimecardOverrides}=require('../routes/timecard-overrides');
const {createRecurringSchedulesRouter}=require('../routes/recurring-schedules');
const express=require('express');
const {loadExtraHoursSummary}=require('../lib/timecard-extra-approval');
const {isPayrollSchemaReady,EXPECTED_SCHEMA_VERSION}=require('../lib/payroll-schema-readiness');

async function main(){
  const url=new URL(process.env.RECURRING_TEST_DATABASE_URL||'');
  if(url.hostname!=='127.0.0.1'||url.pathname!=='/recurring_test')throw Error('Disposable recurring_test database required');
  const owner=new Pool({connectionString:url.toString(),options:'-c timezone=America/New_York'});
  let app,liveApp;
  const read=file=>fs.readFileSync(path.join(__dirname,'../..',file),'utf8');
  try{
    const empty=await owner.query("SELECT to_regclass('public.employees') AS table_name");
    assert.equal(empty.rows[0].table_name,null,'Use a fresh test database');
    await owner.query("CREATE ROLE timeclock_app LOGIN PASSWORD 'recurring-test-only'");
    // Strip pg_dump psql-only restrict commands; schema contains no data.
    const snapshot=read('schema.sql').replace(/^\\(?:un)?restrict .*$/gm,'');
    const c=await owner.connect();
    try{await c.query(snapshot);await c.query('SET search_path TO public');}finally{c.release();}
    await owner.query(`INSERT INTO departments(id,name) VALUES(10,'Synthetic Test');
      INSERT INTO employees(id,first_name,last_name,department_id) VALUES(1,'Test','Admin',10),(2,'Test','Official',10),(3,'Test','Worker',10);
      INSERT INTO settings(key,value) VALUES('pay_period_start_date','2026-11-16'),('pay_period_length_days','14'),('force_gps','false');`);
    for(const file of ['012_pending_punch_placeholders.sql','013_forced_lunch.sql','014_forced_lunch_setting_history.sql','018_weekly_hours_cap.sql','019_payroll_entry_invariants.sql','020_weekly_hours_cap_history.sql','021_calendar_day_punch_state.sql','20261103_weekly_cap_extra_hours_supervisor_override.sql']){
      await owner.query(read('migrations/'+file));
    }
    await owner.query(`GRANT USAGE ON SCHEMA public TO timeclock_app;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO timeclock_app;
      GRANT INSERT,UPDATE ON employees,pay_period_approvals,time_entries,leave_entries,time_change_requests,forced_lunch_setting_history,forced_lunch_waiver_requests,forced_lunch_waivers,weekly_hours_cap_history,weekly_cap_extra_hours,settings,department_heads,supervisor_employee_assignments,departments,portal_directory_sync_log TO timeclock_app;
      GRANT INSERT ON timeclock_audit_log,time_entry_audit,time_punch_metadata,weekly_cap_extra_hours_audit,correction_requests TO timeclock_app;
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO timeclock_app;
      INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source)
      VALUES (2,'2026-11-16',40,'synthetic-test') ON CONFLICT(employee_id,effective_date) DO UPDATE SET weekly_hours_cap=40;`);
    await owner.query(read('backend/scripts/recurring-production-preflight.sql'));
    const migration=read('backend/scripts/recurring-schedules-migration.sql');
    await assert.rejects(owner.query('SELECT recurring_schema_ready()'),e=>e.code==='42883');
    // Existing duplicates must block preflight AND migration without deleting
    // either approval or leaving a partially installed migration.
    const legacyDuplicates=await owner.query(`INSERT INTO pay_period_approvals(employee_id,pay_period_start,pay_period_end,status)
      VALUES(3,'2026-09-07','2026-09-20','open'),(3,'2026-09-07','2026-09-20','employee_submitted') RETURNING id`);
    const duplicateCheck=await owner.connect();
    try {
      for(const sql of [read('backend/scripts/recurring-production-preflight.sql'),migration]){
        await assert.rejects(duplicateCheck.query(sql),e=>e.code==='23505'&&/Duplicate pay-period approvals/.test(e.message));
        await duplicateCheck.query('ROLLBACK');
      }
      const untouched=await duplicateCheck.query('SELECT id,status FROM pay_period_approvals WHERE id=ANY($1::int[]) ORDER BY id',[legacyDuplicates.rows.map(r=>r.id)]);
      assert.deepEqual(untouched.rows.map(r=>r.status),['open','employee_submitted']);
      assert.equal((await duplicateCheck.query("SELECT to_regclass('public.recurring_schema_version') AS present")).rows[0].present,null);
      // Remove only the synthetic fixture; production reconciliation is manual.
      await duplicateCheck.query('DELETE FROM pay_period_approvals WHERE id=ANY($1::int[])',[legacyDuplicates.rows.map(r=>r.id)]);
    }finally{await duplicateCheck.query('ROLLBACK');duplicateCheck.release();}

    const lockHolder=await owner.connect(),migrationClient=await owner.connect();
    try{
      await lockHolder.query('BEGIN');
      await lockHolder.query('LOCK TABLE employees IN ACCESS EXCLUSIVE MODE');
      const started=Date.now();
      await assert.rejects(migrationClient.query(migration),e=>e.code==='55P03');
      assert(Date.now()-started<10000,'Migration must have a bounded employee-table lock wait');
      await migrationClient.query('ROLLBACK');
    }finally{await lockHolder.query('ROLLBACK');lockHolder.release();migrationClient.release();}
    await owner.query(migration);
    await owner.query(migration);
    const badSchema=await owner.connect();
    try{
      await badSchema.query('ALTER TABLE recurring_generation_days ADD COLUMN incompatible_test integer');
      await assert.rejects(badSchema.query(migration),/schema differs from recorded migration/);
      await badSchema.query('ROLLBACK');
      await badSchema.query('ALTER TABLE recurring_generation_days DROP COLUMN incompatible_test');
      await badSchema.query(migration);
    }finally{badSchema.release();}
    await owner.query(`INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,days,clock_in,clock_out,lunch_minutes)
      VALUES(2,1,'active','2026-11-16',ARRAY[1,2,3,4,5]::smallint[],'08:00','17:00',60);
      INSERT INTO forced_lunch_setting_history(employee_id,effective_date,enabled,minutes) VALUES(2,'2026-11-16',true,60);`);
    const appUrl=new URL(url);appUrl.username='timeclock_app';appUrl.password='recurring-test-only';
    // Deliberately misconfigure the client session; generation must establish county time.
    app=new Pool({connectionString:appUrl.toString(),options:'-c timezone=UTC'});
    assert.equal((await app.query('SELECT recurring_schema_ready() AS ready')).rows[0].ready,true);
    await owner.query('ALTER TABLE recurring_generation_days ADD COLUMN readiness_drift integer');
    assert.equal((await app.query('SELECT recurring_schema_ready() AS ready')).rows[0].ready,false);
    await owner.query('ALTER TABLE recurring_generation_days DROP COLUMN readiness_drift');
    assert.equal((await app.query('SELECT recurring_schema_ready() AS ready')).rows[0].ready,true);
    assert.equal(await isPayrollSchemaReady(app),true);
    // The app must not trust an obsolete function's self-certified readiness.
    // Reproduce the old schema contract in a rolled-back disposable transaction.
    const obsolete=await owner.connect();
    try {
      await obsolete.query('BEGIN');
      await obsolete.query(`UPDATE recurring_schema_version SET version=2;
        ALTER TABLE pay_period_approvals DROP CONSTRAINT pay_period_approvals_employee_period_unique;
        CREATE OR REPLACE FUNCTION recurring_schema_ready() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;`);
      await obsolete.query('SET LOCAL ROLE timeclock_app');
      assert.equal((await obsolete.query('SELECT recurring_schema_ready() AS ready')).rows[0].ready,true);
      assert.equal(await isPayrollSchemaReady(obsolete),false,'Old revision must not be healthy');
      await obsolete.query('RESET ROLE');
      await obsolete.query('UPDATE recurring_schema_version SET version=$1',[EXPECTED_SCHEMA_VERSION]);
      await obsolete.query('SET LOCAL ROLE timeclock_app');
      assert.equal(await isPayrollSchemaReady(obsolete),false,'Even the right revision requires the effective unique constraint');
    }finally{await obsolete.query('ROLLBACK');obsolete.release();}
    assert.equal(await isPayrollSchemaReady(app),true);
    // Competing writes on separate application-role connections must not
    // create two approvals for the same employee/period.
    const raceSql="INSERT INTO pay_period_approvals(employee_id,pay_period_start,pay_period_end,status) VALUES(3,'2026-09-07','2026-09-20','open')";
    const race=await Promise.allSettled([app.query(raceSql),app.query(raceSql)]);
    assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(race.find(r=>r.status==='rejected').reason.code,'23505');
    assert.equal((await owner.query("SELECT count(*)::int n FROM pay_period_approvals WHERE employee_id=3 AND pay_period_start='2026-09-07'")).rows[0].n,1);
    await owner.query("DELETE FROM pay_period_approvals WHERE employee_id=3 AND pay_period_start='2026-09-07'");
    // Effective privileges, including inherited grants, must be checked.
    await owner.query('REVOKE USAGE ON SEQUENCE time_entry_audit_id_seq FROM timeclock_app');
    assert.equal((await app.query('SELECT recurring_schema_ready() AS ready')).rows[0].ready,false);
    await owner.query('GRANT USAGE ON SEQUENCE time_entry_audit_id_seq TO timeclock_app');
    await owner.query('CREATE ROLE audit_drift; GRANT UPDATE ON time_entry_audit TO audit_drift; GRANT audit_drift TO timeclock_app');
    assert.equal((await app.query('SELECT recurring_schema_ready() AS ready')).rows[0].ready,false);
    await owner.query('REVOKE audit_drift FROM timeclock_app; REVOKE UPDATE ON time_entry_audit FROM audit_drift; DROP ROLE audit_drift');
    assert.equal((await app.query('SELECT recurring_schema_ready() AS ready')).rows[0].ready,true);
    // The pre-deploy and runtime checks must reject the same missing
    // grants and inherited column-level audit mutation privileges.
    async function rejectPrivilegeDrift(change,restore,pattern){
      await owner.query(change);
      try{
        assert.equal((await app.query('SELECT recurring_schema_ready() AS ready')).rows[0].ready,false);
        const preflight=await owner.connect();
        try{await assert.rejects(preflight.query(read('backend/scripts/recurring-production-preflight.sql')),pattern);}
        finally{await preflight.query('ROLLBACK');preflight.release();}
      }finally{await owner.query(restore);}
      assert.equal((await app.query('SELECT recurring_schema_ready() AS ready')).rows[0].ready,true);
    }
    await rejectPrivilegeDrift('REVOKE UPDATE ON employees FROM timeclock_app','GRANT UPDATE ON employees TO timeclock_app',/row lock on employees/);
    await rejectPrivilegeDrift('REVOKE UPDATE ON pay_period_approvals FROM timeclock_app','GRANT UPDATE ON pay_period_approvals TO timeclock_app',/row lock on pay_period_approvals/);
    await rejectPrivilegeDrift('REVOKE INSERT ON pay_period_approvals FROM timeclock_app','GRANT INSERT ON pay_period_approvals TO timeclock_app',/cannot insert into pay_period_approvals/);
    await rejectPrivilegeDrift('REVOKE USAGE ON SEQUENCE pay_period_approvals_id_seq FROM timeclock_app','GRANT USAGE ON SEQUENCE pay_period_approvals_id_seq TO timeclock_app',/allocate IDs on pay_period_approvals_id_seq/);
    await rejectPrivilegeDrift('REVOKE UPDATE ON leave_entries FROM timeclock_app','GRANT UPDATE ON leave_entries TO timeclock_app',/row lock on leave_entries/);
    await rejectPrivilegeDrift('REVOKE INSERT ON leave_entries FROM timeclock_app','GRANT INSERT ON leave_entries TO timeclock_app',/cannot insert into leave_entries/);
    await rejectPrivilegeDrift('REVOKE USAGE ON SEQUENCE leave_entries_id_seq FROM timeclock_app','GRANT USAGE ON SEQUENCE leave_entries_id_seq TO timeclock_app',/allocate IDs on leave_entries_id_seq/);
    await rejectPrivilegeDrift('REVOKE INSERT ON forced_lunch_waivers FROM timeclock_app','GRANT INSERT ON forced_lunch_waivers TO timeclock_app',/cannot insert into forced_lunch_waivers/);
    await rejectPrivilegeDrift('REVOKE UPDATE ON portal_directory_sync_log FROM timeclock_app','GRANT UPDATE ON portal_directory_sync_log TO timeclock_app',/row lock on portal_directory_sync_log/);
    await rejectPrivilegeDrift('CREATE ROLE metadata_drift; GRANT UPDATE(location_status) ON time_punch_metadata TO metadata_drift; GRANT metadata_drift TO timeclock_app',
      'REVOKE metadata_drift FROM timeclock_app; REVOKE UPDATE(location_status) ON time_punch_metadata FROM metadata_drift; DROP ROLE metadata_drift',/Audit history not append-only/);
    const leaveTx=await app.connect();
    try {
      await leaveTx.query('BEGIN');
      const {id}=(await leaveTx.query("INSERT INTO leave_entries(employee_id,leave_date,leave_type,quarter_hours,status,created_by_employee_id) VALUES(3,'2026-11-20','sick',1,'pending',3) RETURNING id")).rows[0];
      await leaveTx.query('SELECT id FROM leave_entries WHERE id=$1 FOR UPDATE',[id]);
      for (const status of ['approved','voided']) await leaveTx.query('UPDATE leave_entries SET status=$2 WHERE id=$1',[id,status]);
    }finally{await leaveTx.query('ROLLBACK');leaveTx.release();}
    const approvalTx=await app.connect();
    try{
      await approvalTx.query('BEGIN');
      const row=(await approvalTx.query("INSERT INTO pay_period_approvals(employee_id,pay_period_start,pay_period_end,status) VALUES(3,'2026-12-14','2026-12-27','open') RETURNING id")).rows[0];
      await approvalTx.query('SELECT id FROM pay_period_approvals WHERE id=$1 FOR UPDATE',[row.id]);
      await approvalTx.query("UPDATE pay_period_approvals SET status='employee_submitted' WHERE id=$1",[row.id]);
    }finally{await approvalTx.query('ROLLBACK');approvalTx.release();}
    await rejectPrivilegeDrift('REVOKE INSERT ON supervisor_employee_assignments FROM timeclock_app','GRANT INSERT ON supervisor_employee_assignments TO timeclock_app',/cannot insert into supervisor_employee_assignments/);
    await rejectPrivilegeDrift('REVOKE USAGE ON SEQUENCE supervisor_employee_assignments_id_seq FROM timeclock_app','GRANT USAGE ON SEQUENCE supervisor_employee_assignments_id_seq TO timeclock_app',/allocate IDs on supervisor_employee_assignments_id_seq/);
    await rejectPrivilegeDrift('CREATE ROLE column_audit_drift; GRANT UPDATE(reason) ON time_entry_audit TO column_audit_drift; GRANT column_audit_drift TO timeclock_app',
      'REVOKE column_audit_drift FROM timeclock_app; REVOKE UPDATE(reason) ON time_entry_audit FROM column_audit_drift; DROP ROLE column_audit_drift',/Audit history not append-only/);
    const first=await processDay(app,2,'2026-11-18',{enforceRecoveryWindow:false});
    assert.equal(first.state,'generated',JSON.stringify(first));
    const punches=await owner.query(`SELECT to_char(clock_in,'HH24:MI') AS ci,to_char(clock_out,'HH24:MI') AS co FROM time_entries WHERE employee_id=2 AND deleted_at IS NULL ORDER BY clock_in`);
    assert.equal(punches.rows[0].ci,'08:00');
    assert.equal(punches.rows.at(-1).co,'17:00');
    assert.equal(punches.rows.length,2);
    // Actual production-like timestamp-without-time-zone, FK and overlap rules.
    assert.equal((await processDay(app,2,'2026-11-18',{enforceRecoveryWindow:false})).reason,'already_processed');
    const period={pay_period_start:'2026-11-16',pay_period_end:'2026-11-29'};
    assert.deepEqual(await recurringConflictDays(app,2,period),[]);
    // Review actual print/export handlers, not just the helper.
    const noAuth=(_req,_res,next)=>next&&next();
    const response=()=>({statusCode:200,body:null,status(n){this.statusCode=n;return this;},json(body){this.body=body;return this;}});
    const getHandler=(router,verb,url)=>router.stack.find(x=>x.route?.path===url&&x.route.methods[verb]).route.stack.at(-1).handle;
    const outputRouter=createPayrollRouter({pool:app,requireUser:noAuth,requireAnyPermission:()=>noAuth,audit:async()=>{},canAccessEmployee:async()=>true,getRequestedPayPeriod:async()=>period,recurringConflictCheck:recurringConflictDays});
    const output=async url=>{const r=response();await getHandler(outputRouter,'get',url)({user:{id:1}},r);return r;};
    for(const url of ['/payroll/export-current-period','/payroll/print-timecards']){
      const result=await output(url);
      assert.equal(result.statusCode,200,JSON.stringify(result.body));
      assert(result.body.rows.some(r=>Number(r.employee_id)===2&&r.system_generated),'Generated provenance must reach payroll outputs');
    }
    // Deliberately simulate missing constraint and duplicate legacy data.
    // Actual print/export handlers must fail closed, even in unhealthy schema.
    await owner.query('ALTER TABLE pay_period_approvals DROP CONSTRAINT pay_period_approvals_employee_period_unique');
    assert.equal((await app.query('SELECT recurring_schema_ready() AS ready')).rows[0].ready,false);
    const outputDuplicates=await owner.query(`INSERT INTO pay_period_approvals(employee_id,pay_period_start,pay_period_end,status)
      VALUES(2,'2026-11-16','2026-11-29','open'),(2,'2026-11-16','2026-11-29','open') RETURNING id`);
    try{
      for(const url of ['/payroll/export-current-period','/payroll/print-timecards']){
        const blocked=await output(url);
        assert.equal(blocked.statusCode,409,JSON.stringify(blocked.body));
        assert.match(blocked.body.error,/duplicate approval or punch rows/);
        assert(!blocked.body.rows&&!blocked.body.timecard_summaries);
      }
    }finally{
      await owner.query('DELETE FROM pay_period_approvals WHERE id=ANY($1::int[])',[outputDuplicates.rows.map(r=>r.id)]);
      await owner.query('ALTER TABLE pay_period_approvals ADD CONSTRAINT pay_period_approvals_employee_period_unique UNIQUE(employee_id,pay_period_start,pay_period_end)');
    }
    assert.equal((await app.query('SELECT recurring_schema_ready() AS ready')).rows[0].ready,true);
    const pending=await owner.query(`INSERT INTO leave_entries(employee_id,leave_date,leave_type,quarter_hours,status,created_by_employee_id) VALUES(2,'2026-11-18','vacation',32,'pending',1) RETURNING id`);
    const leaveApprovalRouter=createLeaveRouter({pool:app,requireUser:noAuth,audit:async()=>{},canAccessEmployee:async()=>true,getRequestedPayPeriod:async()=>period,userHasAnyPermission:()=>true});
    const approvalRes=response();
    await getHandler(leaveApprovalRouter,'post','/leave/:id/review')({user:{id:1},params:{id:pending.rows[0].id},body:{status:'approved'}},approvalRes);
    assert.equal(approvalRes.statusCode,200,JSON.stringify(approvalRes.body));
    assert.deepEqual(await recurringConflictDays(app,2,period),['2026-11-18']);
    for(const url of ['/payroll/export-current-period','/payroll/print-timecards']){
      const blocked=await output(url);
      assert.equal(blocked.statusCode,409,JSON.stringify(blocked.body));
      assert.deepEqual(blocked.body.recurring_conflicts,[{employee_id:2,dates:['2026-11-18']}]);
      assert(!blocked.body.rows,'No conflicted totals may be exported');
    }
    const client=await app.connect();
    try{
      await client.query('BEGIN');
      await replaceDayPunchSequence({client,employeeId:2,workDate:'2026-11-18',punches:[],actorEmployeeId:1,reason:'Synthetic correction'});
      await client.query('COMMIT');
    }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
    assert.equal((await findGeneration(app,2,'2026-11-18')).entry_ids.length,2);
    assert.equal((await processDay(app,2,'2026-11-18',{enforceRecoveryWindow:false})).reason,'already_processed');
    assert.deepEqual(await recurringConflictDays(app,2,period),[]);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM time_entry_audit')).rows[0].count,2);
    for(const url of ['/payroll/export-current-period','/payroll/print-timecards'])assert.equal((await output(url)).statusCode,200,'Corrected timecard should be available again');
    // Invalid cap-extra cannot slip through print/CSV while finalization
    // correctly blocks it. No result rows are returned.
    await owner.query("INSERT INTO weekly_cap_extra_hours(employee_id,pay_period_start,week_number,extra_hours) VALUES(2,'2026-11-16',1,1)");
    for(const url of ['/payroll/export-current-period','/payroll/print-timecards']){
      const rejected=await output(url);
      assert.equal(rejected.statusCode,409,JSON.stringify(rejected.body));
      assert.match(rejected.body.error,/Employee #2.*week 1/);
      assert(!rejected.body.rows);
    }
    await owner.query("DELETE FROM weekly_cap_extra_hours WHERE employee_id=2");
    // Hold the actual generation transaction after it acquires employee 2's
    // row. Unrelated employee 3 must be able to use real clock routes.
    liveApp=new Pool({connectionString:appUrl.toString(),options:'-c timezone=America/New_York'});
    const noop=(_req,_res,next)=>next&&next();
    const makeRes=()=>({statusCode:200,body:null,status(n){this.statusCode=n;return this;},json(body){this.body=body;return this;}});
    const route=(router,verb,url)=>router.stack.find(x=>x.route?.path===url&&x.route.methods[verb]).route.stack.at(-1).handle;
    const punchRouter=createQuickPunchRouter({pool:liveApp,requireUser:noop,requireAnyPermission:()=>noop,audit:async()=>{}});
    let unlock,notify;
    const held=new Promise(r=>{unlock=r;}),acquired=new Promise(r=>{notify=r;});
    const wrapped={connect:async()=>{const c=await liveApp.connect();return {
      query:async(sql,args)=>{const result=await c.query(sql,args);if(sql.includes('FOR NO KEY UPDATE NOWAIT')){notify();await held;}return result;},
      release:()=>c.release()
    };}};
    const generation=processDay(wrapped,2,'2026-11-20',{enforceRecoveryWindow:false});
    await Promise.race([acquired,generation.then(r=>{throw Error('Generation exited before lock '+JSON.stringify(r));})]);
    try{
      const req={user:{id:3,first_name:'Test',permissions:['clock_in_out']},body:{location_status:'unavailable'},headers:{}};
      const inRes=makeRes();
      await Promise.race([route(punchRouter,'post','/clock-in')(req,inRes),new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('Unrelated clock-in blocked')),3000);t.unref();})]);
      assert.equal(inRes.statusCode,200,JSON.stringify(inRes.body));
      // Shift only the disposable punch earlier, to bypass the real 5-minute
      // cooldown. Skip clock-out at the first six minutes of a local date.
      const enoughTime=(await owner.query("SELECT localtime > time '00:06' AS yes")).rows[0].yes;
      if(enoughTime){
        await owner.query("UPDATE time_entries SET clock_in=clock_in-interval '6 minutes' WHERE id=$1",[inRes.body.entry.id]);
        const outRes=makeRes();
        await Promise.race([route(punchRouter,'post','/clock-out')(req,outRes),new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('Unrelated clock-out blocked')),3000);t.unref();})]);
        assert.equal(outRes.statusCode,200,JSON.stringify(outRes.body));
      }
      assert.equal((await processDay(liveApp,2,'2026-11-20',{enforceRecoveryWindow:false})).reason,'concurrent_change_or_timeout');
    }finally{unlock();}
    assert.equal((await generation).state,'generated');
    // Exercise the real leave mutation route while it holds the same
    // employee lock. Generation must defer, not overwrite a pending change.
    let releaseLeave,leaveLocked;
    const waitLeave=new Promise(r=>{releaseLeave=r;}),gotLeave=new Promise(r=>{leaveLocked=r;});
    const leavePool={connect:async()=>{const c=await liveApp.connect();return {
      query:async(sql,args)=>{const result=await c.query(sql,args);if(sql==='SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE'){leaveLocked();await waitLeave;}return result;},
      release:()=>c.release()
    };},query:(...args)=>liveApp.query(...args)};
    const leaveRouter=createLeaveRouter({pool:leavePool,requireUser:noop,audit:async()=>{},canAccessEmployee:async()=>true,getRequestedPayPeriod:async()=>period,userHasAnyPermission:()=>true});
    const leaveRes=makeRes();
    const leaveWrite=route(leaveRouter,'post','/leave')({user:{id:2},body:{employee_id:2,leave_type:'vacation',start_date:'2026-11-23',end_date:'2026-11-23',hours:8}},leaveRes);
    await Promise.race([gotLeave,leaveWrite.then(()=>{throw Error('Leave route exited before lock '+JSON.stringify(leaveRes.body));})]);
    try{assert.equal((await processDay(liveApp,2,'2026-11-23',{enforceRecoveryWindow:false})).reason,'concurrent_change_or_timeout');}
    finally{releaseLeave();}
    await leaveWrite;
    assert.equal(leaveRes.statusCode,201,JSON.stringify(leaveRes.body));
    assert.notEqual((await processDay(liveApp,2,'2026-11-23',{enforceRecoveryWindow:false})).state,'generated');
    await owner.query("INSERT INTO pay_period_approvals(employee_id,pay_period_start,pay_period_end,status,payroll_finalized_at) VALUES(2,'2026-11-16','2026-11-29','payroll_finalized',now())");
    assert.equal((await processDay(app,2,'2026-11-19',{enforceRecoveryWindow:false})).reason,'timecard_locked');
    // No generated row does not mean payroll is complete. Simulate a long
    // outage: one scheduled day remains uncovered after manual work, an
    // audited skip and a full-day absence resolved the other three dates.
    const past={pay_period_start:'2026-10-19',pay_period_end:'2026-11-01'};
    await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id,active,is_active) VALUES(4,'Test','Missing Schedule',10,true,true);
      INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,end_date,days,clock_in,clock_out,lunch_minutes)
        VALUES(4,1,'active','2026-10-26','2026-10-29',ARRAY[1,2,3,4,5]::smallint[],'08:00','17:00',60);
      INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES(4,'2026-10-26 08:00','2026-10-26 16:00','closed');
      INSERT INTO leave_entries(employee_id,leave_date,leave_type,quarter_hours,status,created_by_employee_id)
        VALUES(4,'2026-10-28','vacation',32,'approved',1),(4,'2026-10-29','vacation',16,'approved',1);`);
    const shared={pool:liveApp,requireUser:noop,requireAnyPermission:()=>noop,audit:async()=>{},canAccessEmployee:async()=>true,getRequestedPayPeriod:async()=>past,userHasAnyPermission:()=>true,userHasPermission:()=>true,recurringReviewCheck:recurringPayrollReviewDays};
    const scheduleRouter=createRecurringSchedulesRouter(shared);
    const suppress=makeRes();
    await route(scheduleRouter,'post','/admin/recurring-schedules/:employeeId/suppress')({user:{id:1,app_admin_scope:'all'},params:{employeeId:'4'},body:{work_date:'2026-10-27',reason:'Authorized unpaid day'}},suppress);
    assert.equal(suppress.statusCode,201,JSON.stringify(suppress.body));
    await owner.query("INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES(4,'2026-10-29 08:00','2026-10-29 08:03','closed')");
    assert.deepEqual(await recurringConflictDays(app,4,past),[]);
    assert.deepEqual(await unresolvedRecurringDays(app,4,past),['2026-10-29']);
    assert.deepEqual(await unresolvedRecurringDays(app,3,past),[]);
    const er=createEmployeeRouter(shared),lr=createLeaveRouter(shared),sr=createSupervisorRouter(shared);
    const overrides=express.Router();installTimecardOverrides(overrides,shared);
    const signed=makeRes();await route(er,'post','/submit-timecard')({user:{id:4}},signed);
    assert.equal(signed.statusCode,409,JSON.stringify(signed.body));assert.match(signed.body.error,/2026-10-29/);
    const behalf=makeRes();await route(lr,'post','/leave/submit-timecard-on-behalf')({user:{id:1},body:{employee_id:4,reason:'Test'}},behalf);
    assert.equal(behalf.statusCode,409,JSON.stringify(behalf.body));assert.match(behalf.body.error,/2026-10-29/);
    const override=makeRes();await route(overrides,'post','/supervisor/override-employee-signoff')({user:{id:1},body:{employee_id:4,reason:'Test'}},override);
    assert.equal(override.statusCode,409,JSON.stringify(override.body));assert.match(override.body.error,/2026-10-29/);
    await owner.query("INSERT INTO pay_period_approvals(employee_id,pay_period_start,pay_period_end,status,employee_signed_at) VALUES(4,'2026-10-19','2026-11-01','employee_submitted',now())");
    const approve=makeRes();await route(sr,'post','/supervisor/approve-timecard')({user:{id:1},body:{employee_id:4}},approve);
    assert.equal(approve.statusCode,409,JSON.stringify(approve.body));assert.match(approve.body.error,/2026-10-29/);
    const final=await finalizationState(app,4,past,{recurringConflictCheck:recurringPayrollReviewDays});
    assert(final.blockers.some(b=>b.includes('2026-10-29')));
    const pastOutputs=createPayrollRouter({...shared,recurringConflictCheck:recurringPayrollReviewDays});
    for(const url of ['/payroll/export-current-period','/payroll/print-timecards']){
      const blocked=makeRes();await route(pastOutputs,'get',url)({user:{id:1}},blocked);
      assert.equal(blocked.statusCode,409,JSON.stringify(blocked.body));
      assert.deepEqual(blocked.body.recurring_conflicts,[{employee_id:4,dates:['2026-10-29']}]);
      assert(!blocked.body.rows);
    }
    // Restore the card to open, as staff would before correcting a signed card.
    await owner.query(`UPDATE pay_period_approvals SET status='returned_to_employee',employee_signed_at=NULL WHERE employee_id=4;
      UPDATE time_entries SET clock_out='2026-10-29 12:00' WHERE employee_id=4 AND clock_in::date='2026-10-29';`);
    assert.deepEqual(await unresolvedRecurringDays(app,4,past),[]);
    const correctedSignoff=makeRes();await route(er,'post','/submit-timecard')({user:{id:4}},correctedSignoff);
    assert.equal(correctedSignoff.statusCode,200,JSON.stringify(correctedSignoff.body));
    // Leave rescinded after the retry window must become unresolved again.
    await recordReview(app,4,'2026-10-28','skipped','full_day_approved_leave');
    await owner.query("UPDATE recurring_generation_reviews SET last_attempt_at=now()-interval '2 hours' WHERE employee_id=4 AND work_date='2026-10-28'");
    await owner.query("UPDATE leave_entries SET status='voided' WHERE employee_id=4 AND leave_date='2026-10-28'");
    assert.deepEqual(await unresolvedRecurringDays(app,4,past),['2026-10-28']);
    await runRecurringGeneration(app,{enabled:true,log:{warn(){},info(){},error(){}},process:async()=>({state:'review',reason:'test only'})});
    const reopened=await owner.query("SELECT state,reason FROM recurring_generation_reviews WHERE employee_id=4 AND work_date='2026-10-28'");
    assert.deepEqual(reopened.rows,[{state:'review',reason:'outside_automatic_recovery_window'}]);
    const cursor=await owner.query("SELECT to_char(next_date,'YYYY-MM-DD') AS next_date FROM recurring_generation_scan_cursor WHERE employee_id=4");
    assert(cursor.rows[0]?.next_date>'2026-10-29','A fully recorded old chunk must advance');

    // Inactive employee with no other period records must remain in payroll.
    await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id,active,is_active,access_removed_at)
      VALUES(5,'Test','Inactive Schedule',10,false,false,'2026-10-29 17:00-04'),
      (6,'Test','Evening',10,true,true,NULL),(7,'Test','Holiday',10,true,true,NULL);
      INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,end_date,days,clock_in,clock_out,lunch_minutes)
      VALUES(5,1,'active','2026-10-29','2026-10-29',ARRAY[4]::smallint[],'08:00','16:00',0),
      (7,1,'active','2026-11-26','2026-11-26',ARRAY[4]::smallint[],'08:00','16:00',0);
      INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES
       (6,'2026-11-22 19:00','2026-11-22 23:00','closed'),(6,'2026-11-29 19:00','2026-11-29 23:00','closed');`);
    for(const url of ['/payroll/export-current-period','/payroll/print-timecards']){
      const result=makeRes();await route(pastOutputs,'get',url)({user:{id:1}},result);
      assert.equal(result.statusCode,409,JSON.stringify(result.body));
      assert(result.body.recurring_conflicts.some(r=>r.employee_id===5&&r.dates.includes('2026-10-29')));
    }
    const bulk=makeRes();await route(pastOutputs,'post','/payroll/finalize-pay-period')({user:{id:1}},bulk);
    assert.equal(bulk.statusCode,409,JSON.stringify(bulk.body));assert(bulk.body.blockers.some(b=>b.employee_id===5));
    // Explicit Eastern date prevents Sunday evening punches shifting weeks.
    await owner.query("INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source) VALUES(6,'2026-11-16',NULL,'synthetic-test') ON CONFLICT(employee_id,effective_date) DO UPDATE SET weekly_hours_cap=NULL");
    const evening=await loadExtraHoursSummary(liveApp,6,period);
    assert.equal(evening.summary.weeks[0].total_worked_hours,4);
    assert.equal(evening.summary.weeks[1].total_worked_hours,4);
    assert.deepEqual(await unresolvedRecurringDays(app,7,period),['2026-11-26']);
    await owner.query("INSERT INTO leave_entries(employee_id,leave_date,leave_type,quarter_hours,status,created_by_employee_id) VALUES(7,'2026-11-26','holiday',32,'approved',1)");
    assert.deepEqual(await unresolvedRecurringDays(app,7,period),[]);
    // Generated day remains reviewable when changed lunch rules reduce pay.
    await owner.query("INSERT INTO forced_lunch_setting_history(employee_id,effective_date,enabled,minutes) VALUES(2,'2026-11-20',true,90)");
    assert((await unresolvedRecurringDays(app,2,period)).includes('2026-11-20'));
    // Recovery cutoff: old dates must not generate, even when dispatched directly.
    const expiredDay=(await owner.query("SELECT to_char((now() AT TIME ZONE 'America/New_York')::date-32,'YYYY-MM-DD') AS day")).rows[0].day;
    const expired=await processDay(app,5,expiredDay);
    assert.equal(expired.reason,'outside_automatic_recovery_window');
    assert.equal(await findGeneration(app,5,expiredDay),null);
    // A busy FK target cannot indefinitely stall the review write.
    const heldEmployee=await owner.connect();
    try{
      await heldEmployee.query('BEGIN');await heldEmployee.query('SELECT id FROM employees WHERE id=5 FOR UPDATE');
      await assert.rejects(Promise.race([recordReview(app,5,'2026-10-30','retry','busy'),new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('review write stalled')),2500);t.unref();})]),e=>e.code==='55P03');
      await recordReview(app,6,'2026-10-30','review','other employee progresses');
    }finally{await heldEmployee.query('ROLLBACK');heldEmployee.release();}
    // Small pool: scoped authorization must use the held read/lock client,
    // never request a second slot. Two simultaneous outputs must complete.
    const one=new Pool({connectionString:appUrl.toString(),options:'-c timezone=America/New_York',max:1,connectionTimeoutMillis:1500});
    try{
      const scoped=createPayrollRouter({...shared,pool:one,recurringConflictCheck:recurringPayrollReviewDays,
        canAccessEmployee:async(_user,id,_permissions,db)=>{assert(db,'scope check must use held client');return (await db.query('SELECT id FROM employees WHERE id=$1',[id])).rows.length>0;}});
      const responses=await Promise.all(['/payroll/export-current-period','/payroll/print-timecards'].map(async url=>{const r=makeRes();await route(scoped,'get',url)({user:{id:1}},r);return r;}));
      assert(responses.every(r=>r.statusCode===409),JSON.stringify(responses));
      const signRouter=createEmployeeRouter({...shared,pool:one,getRequestedPayPeriod:async()=>{
        await one.query('SELECT 1');return past;
      },audit:async(_actor,_action,_type,_id,_details,db)=>{assert(db);await db.query('SELECT 1');}});
      const sign=makeRes();
      await route(signRouter,'post','/submit-timecard')({user:{id:5}},sign);
      assert.equal(sign.statusCode,409,JSON.stringify(sign.body));
      assert.match(sign.body.error,/2026-10-29/);
    }finally{await one.end();}
    // Employment history survives a portal reactivation that clears the
    // transient removal date. The initial inactive state is a known gap.
    await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id,active,is_active,access_removed_at)
      VALUES(8,'Test','Rehired',10,false,false,'2026-11-18 12:00-05');
      INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,days,clock_in,clock_out,lunch_minutes)
      VALUES(8,1,'active','2026-11-16',ARRAY[1,2,3,4,5]::smallint[],'08:00','16:00',0);
      UPDATE employees SET active=true,is_active=true,access_removed_at=NULL WHERE id=8;`);
    assert.equal((await processDay(app,8,'2026-11-19',{enforceRecoveryWindow:false})).reason,'employment_gap_or_boundary');
    assert.equal(await findGeneration(app,8,'2026-11-19'),null);
    assert(!(await unresolvedRecurringDays(app,8,period)).includes('2026-11-19'));
    // Real transition, not just seeded data.
    await liveApp.query('UPDATE employees SET active=false,is_active=false WHERE id=8');
    await liveApp.query('UPDATE employees SET active=true,is_active=true,access_removed_at=NULL WHERE id=8');
    await assert.rejects(liveApp.query('UPDATE recurring_employment_gaps SET end_date=NULL WHERE employee_id=8'),e=>e.code==='42501');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM recurring_employment_gaps WHERE employee_id=8 AND end_date IS NOT NULL')).rows[0].n,2);
    // Manual work plus approved leave exceeds the scheduled net. An explicit
    // acknowledgement accepts exactly the reviewed facts and no later change.
    await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id) VALUES(9,'Test','Coverage',10);
      INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,end_date,days,clock_in,clock_out,lunch_minutes)
      VALUES(9,1,'active','2026-11-26','2026-11-26',ARRAY[4]::smallint[],'08:00','16:00',0);
      INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES(9,'2026-11-26 08:00','2026-11-26 16:00','closed');
      INSERT INTO leave_entries(employee_id,leave_date,leave_type,quarter_hours,status,created_by_employee_id)
      VALUES(9,'2026-11-26','holiday',32,'approved',1);`);
    assert.deepEqual(await unresolvedRecurringDays(app,9,period),['2026-11-26']);
    const dayPeriod={pay_period_start:'2026-11-26',pay_period_end:'2026-11-26'};
    const [facts]=await loadCoverageRows(app, [9],dayPeriod);
    const acknowledge=(token)=>{const r=makeRes();return route(scheduleRouter,'post','/admin/recurring-schedules/:employeeId/acknowledge')(
      {user:{id:1,app_admin_scope:'all'},params:{employeeId:'9'},body:{work_date:'2026-11-26',reason:'Authorized holiday work plus credit',facts_token:token}},r).then(()=>r);};
    assert.equal((await acknowledge('stale')).statusCode,409);
    const accepted=await acknowledge(facts.facts_token);assert.equal(accepted.statusCode,201,JSON.stringify(accepted.body));
    assert.deepEqual(await unresolvedRecurringDays(app,9,period),[]);
    await owner.query("UPDATE time_entries SET clock_out='2026-11-26 15:00' WHERE employee_id=9");
    assert.deepEqual(await unresolvedRecurringDays(app,9,period),['2026-11-26']);
    await owner.query("UPDATE time_entries SET clock_out='2026-11-26 16:00' WHERE employee_id=9");
    assert.deepEqual(await unresolvedRecurringDays(app,9,period),['2026-11-26'],'A-B-A must not resurrect the acknowledgement');
    const [backToA]=await loadCoverageRows(app,[9],dayPeriod);
    assert.notEqual(backToA.facts_token,facts.facts_token);
    const freshAck=await acknowledge(backToA.facts_token);assert.equal(freshAck.statusCode,201,JSON.stringify(freshAck.body));
    await owner.query("UPDATE leave_entries SET quarter_hours=28 WHERE employee_id=9");
    await owner.query("UPDATE leave_entries SET quarter_hours=32 WHERE employee_id=9");
    assert.deepEqual(await unresolvedRecurringDays(app,9,period),['2026-11-26'],'Leave A-B-A must also invalidate the newer acknowledgment');
    // Ambiguous fall-back endpoint: the canonical shared payroll loader and
    // coverage agree on elapsed hours and the day requires review.
    await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id) VALUES(10,'Test','DST',10);
      INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,end_date,days,clock_in,clock_out,lunch_minutes)
      VALUES(10,1,'active','2026-11-01','2026-11-01',ARRAY[7]::smallint[],'00:00','01:30',0);
      INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES(10,'2026-11-01 00:00','2026-11-01 01:30','closed');
      INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source) VALUES(10,'2026-10-19',NULL,'synthetic-test') ON CONFLICT DO NOTHING;`);
    const [dst]=await loadCoverageRows(app,[10],past);
    assert.equal(dst.dst_uncertain,true);
    assert.equal((await loadExtraHoursSummary(app,10,past)).summary.period.total_worked_hours,0);
    assert.deepEqual(await unresolvedRecurringDays(app,10,past),['2026-11-01']);
    // The output implementation must agree if inspected independently of its
    // recurring guard, and must block when the real guard is enabled.
    for(const url of ['/payroll/export-current-period','/payroll/print-timecards']){
      const scoped={...shared,canAccessEmployee:async(_u,id)=>Number(id)===10};
      const inspect=createPayrollRouter({...scoped,recurringConflictCheck:recurringConflictDays});
      const inspected=makeRes();await route(inspect,'get',url)({user:{id:1}},inspected);
      assert.equal(inspected.statusCode,200,JSON.stringify(inspected.body));
      assert.equal(inspected.body.timecard_summaries[10].period.total_worked_hours,0);
      const guarded=createPayrollRouter({...scoped,recurringConflictCheck:recurringPayrollReviewDays});
      const denied=makeRes();await route(guarded,'get',url)({user:{id:1}},denied);
      assert.equal(denied.statusCode,409);assert.deepEqual(denied.body.recurring_conflicts,[{employee_id:10,dates:['2026-11-01']}]);
    }
    // No recurring schedule is needed for an ambiguous legacy punch to hold
    // payroll. Resolve against verified offsets, not a generic acknowledgement.
    await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id) VALUES(13,'Test','Ordinary DST',10);
      INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES(13,'2026-11-01 01:30','2026-11-01 02:30','closed');
      INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source) VALUES(13,'2026-10-19',NULL,'synthetic-test') ON CONFLICT DO NOTHING;`);
    assert.deepEqual(await recurringPayrollReviewDays(app,13,past),['2026-11-01']);
    const unknownScope={...shared,canAccessEmployee:async(_u,id)=>Number(id)===13};
    const legacySign=makeRes();await route(createEmployeeRouter(unknownScope),'post','/submit-timecard')({user:{id:13}},legacySign);
    assert.equal(legacySign.statusCode,409,JSON.stringify(legacySign.body));
    const legacyPayroll=createPayrollRouter({...unknownScope,recurringConflictCheck:recurringPayrollReviewDays});
    for(const url of ['/payroll/export-current-period','/payroll/print-timecards']){
      const blocked=makeRes();await route(legacyPayroll,'get',url)({user:{id:1}},blocked);
      assert.equal(blocked.statusCode,409,JSON.stringify(blocked.body));
      assert.deepEqual(blocked.body.recurring_conflicts,[{employee_id:13,dates:['2026-11-01']}]);
    }
    const ordinaryId=(await owner.query('SELECT id FROM time_entries WHERE employee_id=13')).rows[0].id;
    const verified=makeRes();
    await route(scheduleRouter,'post','/admin/recurring-schedules/:employeeId/resolve-timestamp')({user:{id:1,app_admin_scope:'all'},params:{employeeId:'13'},body:{entry_id:ordinaryId,clock_in_instant:'2026-11-01T01:30:00-04:00',clock_out_instant:'2026-11-01T02:30:00-05:00',reason:'Verified against synthetic source record'}},verified);
    assert.equal(verified.statusCode,200,JSON.stringify(verified.body));
    assert.deepEqual(await recurringPayrollReviewDays(app,13,past),[]);
    assert.equal((await loadExtraHoursSummary(app,13,past)).summary.period.total_worked_hours,2);
    // Ordinary quick punches in both DST occurrences, using real route
    // handlers and SQL with only the database clock pinned to synthetic time.
    await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id) VALUES
      (16,'Test','First DST',10),(17,'Test','Second DST',10),(18,'Test','Backward DST',10);
      INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source)
      SELECT id,'2026-10-19',NULL,'synthetic-test' FROM employees WHERE id IN (16,17,18) ON CONFLICT DO NOTHING;`);
    for(const [id,start,end,hours] of [
      [16,'2026-11-01T00:00:00-04:00','2026-11-01T01:30:00-04:00',1.5],
      [17,'2026-11-01T00:00:00-04:00','2026-11-01T01:30:00-05:00',2.5],
      [18,'2026-11-01T01:45:00-04:00','2026-11-01T01:15:00-05:00',0.5]
    ]){
      let instant=start;
      const pin=sql=>sql.replace(/\b(?:now|statement_timestamp|clock_timestamp)\(\)/gi,()=>`('${instant}'::timestamptz)`);
      const pinned={query:(sql,args)=>liveApp.query(pin(sql),args),connect:async()=>{
        const c=await liveApp.connect();return {query:(sql,args)=>c.query(pin(sql),args),release:()=>c.release()};
      }};
      const punch=createQuickPunchRouter({pool:pinned,requireUser:noop,requireAnyPermission:()=>noop,audit:async()=>{}});
      const req={user:{id,first_name:'Test',permissions:['clock_in_out']},body:{location_status:'unavailable'},headers:{}};
      const inRes=makeRes();await route(punch,'post','/clock-in')(req,inRes);assert.equal(inRes.statusCode,200,JSON.stringify(inRes.body));
      instant=end;
      const outRes=makeRes();await route(punch,'post','/clock-out')(req,outRes);assert.equal(outRes.statusCode,200,JSON.stringify(outRes.body));
      assert.equal(new Date(outRes.body.entry.clock_in_instant).toISOString(),new Date(start).toISOString());
      assert.equal(new Date(outRes.body.entry.clock_out_instant).toISOString(),new Date(end).toISOString());
      assert.deepEqual(await recurringPayrollReviewDays(app,id,past),[]);
      assert.equal((await loadExtraHoursSummary(app,id,past)).summary.period.total_worked_hours,hours);
      if(id===18){
        const correction=await liveApp.connect();
        try{
          await correction.query('BEGIN');
          const changed=await replaceDayPunchSequence({client:correction,employeeId:id,workDate:'2026-11-01',punches:[start.replace('T',' '),end.replace('T',' ')],actorEmployeeId:1,reason:'Verified same punches'});
          assert.equal(new Date(changed.entries[0].clock_in_instant).toISOString(),new Date(start).toISOString());
          const added=await insertPunchIntoSequence({client:correction,employeeId:id,punchAt:'2026-11-01 02:30',actorEmployeeId:1,reason:'Additional punch'});
          await removePunchFromSequence({client:correction,employeeId:id,timeEntryId:added.entries[1].id,punchKind:'in',actorEmployeeId:1,reason:'Remove additional punch'});
          await correction.query('COMMIT');
        }catch(err){await correction.query('ROLLBACK');throw err;}finally{correction.release();}
        assert.equal((await loadExtraHoursSummary(app,id,past)).summary.period.total_worked_hours,hours);
      }
      const scoped={...shared,canAccessEmployee:async(_u,target)=>Number(target)===id};
      const signed=makeRes();await route(createEmployeeRouter(scoped),'post','/submit-timecard')({user:{id}},signed);
      assert.equal(signed.statusCode,200,JSON.stringify(signed.body));
      const approved=makeRes();await route(createSupervisorRouter(scoped),'post','/supervisor/approve-timecard')({user:{id:1},body:{employee_id:id}},approved);
      assert.equal(approved.statusCode,200,JSON.stringify(approved.body));
      const payroll=createPayrollRouter({...scoped,recurringConflictCheck:recurringPayrollReviewDays});
      const finalized=makeRes();await route(payroll,'post','/payroll/finalize-timecard')({user:{id:1},body:{employee_id:id}},finalized);
      assert.equal(finalized.statusCode,200,JSON.stringify(finalized.body));
      for(const url of ['/payroll/export-current-period','/payroll/print-timecards']){
        const exported=makeRes();await route(payroll,'get',url)({user:{id:1}},exported);
        assert.equal(exported.statusCode,200,JSON.stringify(exported.body));
        assert.equal(exported.body.timecard_summaries[id].period.total_worked_hours,hours);
      }
    }
    // Cross-actor schedule saves need compatible key-share locks on actors.
    const future=(await owner.query("SELECT to_char((now() AT TIME ZONE 'America/New_York')::date+21,'YYYY-MM-DD') AS day")).rows[0].day;
    const schedulePayload={state:'active',effective_date:future,days:[1,2,3,4,5],clock_in:'08:00',clock_out:'16:00',lunch_minutes:0};
    const save=async(actor,id,expected)=>{const r=makeRes();await route(scheduleRouter,'post','/admin/recurring-schedules/:employeeId')({user:{id:actor,app_admin_scope:'all'},params:{employeeId:String(id)},body:{...schedulePayload,expected_revision_id:expected}},r);return r;};
    const cross=await Promise.all([save(1,6,null),save(6,1,null)]);
    assert(cross.every(r=>r.statusCode===201),JSON.stringify(cross));
    await owner.query("INSERT INTO pay_period_approvals(employee_id,pay_period_start,pay_period_end,status,employee_signed_at) VALUES(7,$1::date,$1::date+13,'employee_submitted',now())",[future]);
    const priorRevision=(await owner.query('SELECT id::text AS id FROM recurring_schedule_revisions WHERE employee_id=7 ORDER BY id DESC LIMIT 1')).rows[0].id;
    const lockedSchedule=await save(1,7,priorRevision);
    assert.equal(lockedSchedule.statusCode,409,JSON.stringify(lockedSchedule.body));assert.match(lockedSchedule.body.error,/locked timecard/);
    // Scope and detail reads must share a single snapshot, even if a
    // department transfer occurs after the first authorization query.
    await owner.query("INSERT INTO departments(id,name) VALUES(20,'Transferred')");
    const scopedOne=new Pool({connectionString:appUrl.toString(),options:'-c timezone=America/New_York',max:1,connectionTimeoutMillis:1500});
    try{
      let entered,releaseScope;const authorized=new Promise(r=>entered=r),resume=new Promise(r=>releaseScope=r);
      let paused=false;
      const scopedSchedule=createRecurringSchedulesRouter({...shared,pool:scopedOne,canAccessEmployee:async(_user,id,_permissions,db)=>{
        assert(db,'Scope must use held snapshot');
        const target=(await db.query('SELECT department_id FROM employees WHERE id=$1',[id])).rows[0];
        if(!paused){paused=true;entered();await resume;}
        return target?.department_id===10;
      }});
      const history=()=>{const r=makeRes();return route(scopedSchedule,'get','/admin/recurring-schedules/:employeeId/history')(
        {user:{id:1,app_admin_scope:'own',department_id:10},params:{employeeId:'9'}},r).then(()=>r);};
      const inFlight=history();
      await Promise.race([authorized,inFlight.then(()=>{throw Error('History returned before authorization barrier');})]);
      try{await owner.query('UPDATE employees SET department_id=20 WHERE id=9');}finally{releaseScope();}
      assert.equal((await inFlight).statusCode,200,'Authorized snapshot may finish consistently');
      assert.equal((await history()).statusCode,403,'New request must observe transfer');
    }finally{await scopedOne.end();}
    // A target who changes departments between the initial authorization and
    // employee lock must be rejected by BOTH actual payroll mutation routes.
    for(const url of ['/payroll/finalize-timecard','/payroll/finalize-pay-period']){
      await owner.query('UPDATE employees SET department_id=10 WHERE id=9');
      let entered,releaseScope;const authorized=new Promise(r=>entered=r),resume=new Promise(r=>releaseScope=r);
      let paused=false;
      const payrollTransfer=createPayrollRouter({...shared,canAccessEmployee:async(_user,id,_perm,db=liveApp)=>{
        if(Number(id)!==9)return false;
        const target=(await db.query('SELECT department_id FROM employees WHERE id=$1',[id])).rows[0];
        if(!paused){paused=true;entered();await resume;}
        return target?.department_id===10;
      },recurringConflictCheck:recurringPayrollReviewDays});
      const rejected=makeRes();const pending=route(payrollTransfer,'post',url)({user:{id:1},body:{employee_id:9}},rejected);
      await Promise.race([authorized,pending.then(()=>{throw Error('Finalization returned before transfer barrier');})]);
      try{await owner.query('UPDATE employees SET department_id=20 WHERE id=9');}finally{releaseScope();}
      await pending;
      assert.equal(rejected.statusCode,403,JSON.stringify(rejected.body));
      assert.match(rejected.body.error,/scope changed/);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM pay_period_approvals WHERE employee_id=9 AND payroll_finalized_at IS NOT NULL')).rows[0].n,0);
    }
    // Remaining scoped write routes must reauthorize after the target
    // transfer, before writing an approval or leave entry.
    for(const [kind,url,body] of [
      ['leave','/leave/submit-timecard-on-behalf',{employee_id:9,reason:'Transfer test'}],
      ['supervisor','/supervisor/approve-timecard',{employee_id:9}],
      ['override','/supervisor/override-employee-signoff',{employee_id:9,reason:'Transfer test'}],
      ['leave','/leave',{employee_id:9,start_date:'2026-11-20',end_date:'2026-11-20',hours:1,leave_type:'vacation'}]
    ]){
      await owner.query('UPDATE employees SET department_id=10 WHERE id=9');
      const before=(await owner.query(`SELECT
        (SELECT count(*)::int FROM pay_period_approvals WHERE employee_id=9) approvals,
        (SELECT count(*)::int FROM leave_entries WHERE employee_id=9) leaves`)).rows[0];
      let entered,resume;const authorized=new Promise(r=>entered=r),release=new Promise(r=>resume=r);let paused=false;
      const deps={...shared,canAccessEmployee:async(_user,id,_perm,db=liveApp)=>{
        assert.equal(Number(id),9);
        const target=(await db.query('SELECT department_id FROM employees WHERE id=$1',[id])).rows[0];
        if(!paused){paused=true;entered();await release;}
        return target?.department_id===10;
      }};
      const scopedRouter=kind==='leave'?createLeaveRouter(deps):kind==='supervisor'?createSupervisorRouter(deps):express.Router();
      if(kind==='override')installTimecardOverrides(scopedRouter,deps);
      const rejected=makeRes(),request=route(scopedRouter,'post',url)({user:{id:1},body},rejected);
      await Promise.race([authorized,request.then(()=>{throw Error('Returned before transfer barrier: '+url+' '+JSON.stringify(rejected.body));})]);
      try{await owner.query('UPDATE employees SET department_id=20 WHERE id=9');}finally{resume();}
      await request;
      assert.equal(rejected.statusCode,403,url+' '+JSON.stringify(rejected.body));
      const after=(await owner.query(`SELECT
        (SELECT count(*)::int FROM pay_period_approvals WHERE employee_id=9) approvals,
        (SELECT count(*)::int FROM leave_entries WHERE employee_id=9) leaves`)).rows[0];
      assert.deepEqual(after,before);
    }
    await owner.query(`UPDATE employees SET department_id=10 WHERE id=9;
      INSERT INTO employees(id,first_name,last_name,department_id,auth_source,role,portal_permissions,app_admin_scope,portal_user_id)
      VALUES(24,'Test','Scoped Actor',10,'portal','admin','["app_admin"]','own','00000000-0000-4000-8000-000000000024'),
        (25,'Test','Reassigned Actor',10,'portal','supervisor','["approve_timecard"]','own','00000000-0000-4000-8000-000000000025');
      INSERT INTO supervisor_employee_assignments(supervisor_employee_id,employee_id,department_id) VALUES(25,9,10);`);
    const authzSource=read('backend/server.js').split('async function isAssignedEmployee(')[1].split('const APPLICATION_ROLES=')[0];
    const realAccess=vm.runInNewContext('async function isAssignedEmployee('+authzSource+';canAccessEmployee',{pool:liveApp,...require('../lib/permissions')});
    for(const [id,role,permissions,change] of [
      [24,'admin',['app_admin'],"UPDATE employees SET department_id=20 WHERE id=24"],
      [25,'supervisor',['approve_timecard'],"UPDATE supervisor_employee_assignments SET active=false WHERE supervisor_employee_id=25 AND employee_id=9"]
    ]){
      let entered,resume;const authorized=new Promise(r=>entered=r),release=new Promise(r=>resume=r);let paused=false;
      const scoped=createSupervisorRouter({...shared,canAccessEmployee:async(...args)=>{
        const allowed=await realAccess(...args);
        if(!paused){assert(allowed,'Initial scope should permit action');paused=true;entered();await release;}
        return allowed;
      }});
      const rejected=makeRes();const pending=route(scoped,'post','/supervisor/approve-timecard')({user:{id,role,permissions,app_admin_scope:'own',department_id:10},body:{employee_id:9}},rejected);
      await Promise.race([authorized,pending.then(()=>{throw Error('Returned before actor scope barrier '+JSON.stringify(rejected.body));})]);
      try{await owner.query(change);}finally{resume();}
      await pending;assert.equal(rejected.statusCode,403,JSON.stringify(rejected.body));
    }
    // Revoking just the assignment tick after the initial authorization
    // cannot be masked by the remaining lunch-settings permission.
    const realLockedActor=vm.runInNewContext('async function isAssignedEmployee('+authzSource+';lockedActor',{pool:liveApp,...require('../lib/permissions')});
    const assignmentPermissions=['manage_supervisor_assignments','manage_employee_lunch_settings'];
    for(const action of ['assign','unassign']){
      await owner.query("UPDATE employees SET role='timeclock_manager',department_id=10,portal_permissions=$1::jsonb WHERE id=24",[JSON.stringify(assignmentPermissions)]);
      let entered,resume;const authorized=new Promise(r=>entered=r),release=new Promise(r=>resume=r);let paused=false;
      const team=createTeamStructureRouter({...shared,lockedActor:realLockedActor,canManageTeamStructure:async(user,dept)=>{
        const allowed=canManageTeamStructureScope(user,dept);
        if(!paused){assert(allowed);paused=true;entered();await release;}
        return allowed;
      }});
      const before=(await owner.query('SELECT * FROM supervisor_employee_assignments WHERE employee_id=9 ORDER BY id')).rows;
      const rejected=makeRes();
      const pending=route(team,'post','/supervisor/team-structure/'+action)({user:{id:24,role:'timeclock_manager',department_id:10,permissions:assignmentPermissions},body:{employee_id:9,supervisor_employee_id:25,department_id:10}},rejected);
      await Promise.race([authorized,pending.then(()=>{throw Error('Returned before assignment authorization barrier');})]);
      try{await owner.query("UPDATE employees SET portal_permissions=$1::jsonb WHERE id=24",[JSON.stringify(["manage_employee_lunch_settings"])]);}finally{resume();}
      await pending;
      assert.equal(rejected.statusCode,403,JSON.stringify(rejected.body));
      assert.deepEqual((await owner.query('SELECT * FROM supervisor_employee_assignments WHERE employee_id=9 ORDER BY id')).rows,before);
    }
    // A transferred employee cannot retain an active cross-department assignment.
    await owner.query("UPDATE supervisor_employee_assignments SET active=true,ended_at=NULL WHERE supervisor_employee_id=25 AND employee_id=9");
    await owner.query('UPDATE employees SET department_id=20 WHERE id=9');
    assert.equal((await owner.query('SELECT active FROM supervisor_employee_assignments WHERE supervisor_employee_id=25 AND employee_id=9')).rows[0].active,false);
    assert.equal(await realAccess({id:25,role:'supervisor',department_id:10,permissions:['approve_timecard']},9,['approve_timecard']),false);
    await owner.query('UPDATE employees SET department_id=10 WHERE id=9');
    // Two valid recovered days may be needed to validate previously approved
    // extra hours. The first commits and payroll stays blocked until the second.
    await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id,weekly_hours_cap) VALUES(14,'Test','Recover Extras',10,35);
      INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source) VALUES(14,'2026-11-16',35,'synthetic-test') ON CONFLICT DO NOTHING;
      INSERT INTO weekly_cap_extra_hours(employee_id,pay_period_start,week_number,extra_hours) VALUES(14,'2026-11-16',1,5);
      INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,end_date,days,clock_in,clock_out,lunch_minutes)
      VALUES(14,1,'active','2026-11-16','2026-11-17',ARRAY[1,2]::smallint[],'08:00','13:00',0);
      INSERT INTO time_entries(employee_id,clock_in,clock_out,status)
      SELECT 14,d::date+time '08:00',d::date+time '18:00','closed' FROM generate_series('2026-11-18'::date,'2026-11-20'::date,interval '1 day') d;`);
    const dayOne=await processDay(app,14,'2026-11-16',{enforceRecoveryWindow:false});
    assert.equal(dayOne.state,'generated',JSON.stringify(dayOne));
    assert.equal(dayOne.reason,'generated_pending_cap_extra_review');
    assert((await loadExtraHoursSummary(app,14,period)).summary.period.cap_extra_invalid);
    assert((await findGeneration(app,14,'2026-11-16')).entry_ids.length===1);
    const dayTwo=await processDay(liveApp,14,'2026-11-17',{enforceRecoveryWindow:false});
    assert.equal(dayTwo.state,'generated',JSON.stringify(dayTwo));
    const recovered=(await loadExtraHoursSummary(app,14,period)).summary.period;
    assert.equal(recovered.total_worked_hours,40);
    assert(!recovered.cap_extra_invalid);
    assert.equal((await owner.query("SELECT count(*)::int n FROM timeclock_audit_log WHERE target_id='14' AND action='recurring_time_generated'")).rows[0].n,2);
    // Non-holiday mixed coverage in both insertion orders. Equal split is
    // accepted; a second full day's work or leave reopens coverage.
    await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id) VALUES(11,'Test','Mixed',10);
      INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,end_date,days,clock_in,clock_out,lunch_minutes)
      VALUES(11,1,'active','2026-11-16','2026-11-17',ARRAY[1,2]::smallint[],'08:00','16:00',0);
      INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES(11,'2026-11-16 08:00','2026-11-16 12:00','closed');
      INSERT INTO leave_entries(employee_id,leave_date,leave_type,quarter_hours,status,created_by_employee_id)
      VALUES(11,'2026-11-16','vacation',16,'approved',1),(11,'2026-11-17','vacation',16,'approved',1);
      INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES(11,'2026-11-17 08:00','2026-11-17 12:00','closed');`);
    assert.deepEqual(await unresolvedRecurringDays(app,11,period),[]);
    await owner.query("UPDATE time_entries SET clock_out=clock_in+interval '8 hours' WHERE employee_id=11");
    await owner.query("UPDATE leave_entries SET quarter_hours=32 WHERE employee_id=11");
    assert.deepEqual(await unresolvedRecurringDays(app,11,period),['2026-11-16','2026-11-17']);
    // Real PostgreSQL directory lock behavior with one app pool connection.
    // Hold the directory advisory lock (SSO) and a target employee row (batch).
    const syncOne=new Pool({connectionString:appUrl.toString(),options:'-c timezone=America/New_York',max:1,connectionTimeoutMillis:1500});
    const syncSource=read('backend/server.js').split('const APPLICATION_ROLES=')[1].split("let payrollStartupReady=")[0];
    const portalId='00000000-0000-4000-8000-000000000008';
    try{
      await owner.query("UPDATE employees SET auth_source='portal',portal_user_id=$1 WHERE id=8",[portalId]);
      await owner.query("GRANT INSERT,UPDATE ON portal_directory_sync_log,departments TO timeclock_app");
      const sync=vm.runInNewContext('const APPLICATION_ROLES='+syncSource+';({syncPortalUser,syncPortalDirectory})',{
        pool:syncOne,normalizePermissions,deriveLegacyRole,...snapshotValidation,fetchPortalAuthorization:async({portalUserId})=>({portal_user_id:portalUserId,exists:false}),process:{env:{PORTAL_DIRECTORY_URL:'https://fixture.invalid',PORTAL_DIRECTORY_API_KEY:'fixture'}},
        fetch:async()=>({ok:true,json:async()=>({employees:[{portal_user_id:portalId,first_name:'Test',last_name:'Rehired'}]})}),AbortSignal,console
      });
      const holder=await owner.connect();
      try{
        await holder.query('BEGIN');await holder.query('SELECT pg_advisory_xact_lock(84726,hashtext($1))',[portalId]);
        const started=Date.now();
        await assert.rejects(sync.syncPortalUser({sub:portalId,first_name:'Test',last_name:'Rehired'}),e=>e.statusCode===503);
        assert(Date.now()-started<2000,'SSO must not wait on its own identity mutex');
        assert.equal((await syncOne.query('SELECT 1 AS ok')).rows[0].ok,1);
        await holder.query('ROLLBACK');await holder.query('BEGIN');
        await holder.query('SELECT id FROM employees WHERE id=8 FOR NO KEY UPDATE');
        const start=Date.now();
        await assert.rejects(sync.syncPortalDirectory(),e=>e.code==='55P03');
        assert(Date.now()-start<2500,'Directory prelock must fail fast');
        assert.equal((await syncOne.query('SELECT 1 AS ok')).rows[0].ok,1,'Pool slot released while target stays locked');
        // An unrelated clock-out uses the same one-slot pool while the
        // directory target remains locked. This also checks the real auth
        // refresh path for a different Portal identity before clocking out.
        if((await owner.query("SELECT localtime>time '00:10' AS yes")).rows[0].yes){
          const otherPortalId='00000000-0000-4000-8000-000000000012';
          await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id,auth_source,portal_user_id) VALUES(12,'Test','Unrelated Clock',10,'portal','${otherPortalId}');
            INSERT INTO time_entries(employee_id,clock_in,status) VALUES(12,(now() AT TIME ZONE 'America/New_York')-interval '10 minutes','open');`);
          const refreshed=await sync.syncPortalUser({sub:otherPortalId,first_name:'Test',last_name:'Unrelated Clock',permissions:['access','clock_in_out']});
          assert.equal(refreshed.user.id,12,'Another Portal identity must authenticate while target stays locked');
          const otherRouter=createQuickPunchRouter({pool:syncOne,requireUser:noop,requireAnyPermission:()=>noop,audit:async()=>{}});
          const otherOut=makeRes();
          await Promise.race([route(otherRouter,'post','/clock-out')({user:{id:12,first_name:'Test',permissions:['clock_in_out']},body:{location_status:'unavailable'},headers:{}},otherOut),
            new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('Unrelated clock-out stalled')),2500);t.unref();})]);
          assert.equal(otherOut.statusCode,200,JSON.stringify(otherOut.body));
        }
      }finally{await holder.query('ROLLBACK');holder.release();}
    }finally{await syncOne.end();}
    // Exercise actual requireUser + refreshPortalAuthorization, not a
    // preauthenticated request. A held directory employee must not prevent two
    // other Portal employees from recording their clock-outs at pool sizes 1/10.
    const serverSource=read('backend/server.js');
    const authSource=serverSource.slice(serverSource.indexOf('async function getUserByIdLocal('),serverSource.indexOf('function selfApprovalRouteAllowed('));
    for(const [max,ids] of [[1,[20,21]],[10,[22,23]]]){
      const identity=id=>'00000000-0000-4000-8000-'+String(id).padStart(12,'0');
      for(const id of ids)await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id,auth_source,portal_user_id)
        VALUES($1,'Test','Authenticated Clock',10,'portal',$2)`,[id,identity(id)]);
      for(const id of ids)await owner.query(`INSERT INTO time_entries(employee_id,clock_in,status,clock_in_instant)
        VALUES($1,'2026-12-17 08:00','open','2026-12-17T08:00:00-05:00')`,[id]);
      const directoryRows=(await owner.query("SELECT portal_user_id::text,first_name,last_name FROM employees WHERE auth_source='portal' AND active ORDER BY id")).rows;
      const portalRecords=new Map(directoryRows.map(row=>[row.portal_user_id,{...row,exists:true,is_active:true,timeclock_access:true,
        department_name:'Synthetic Test',permissions:['access','clock_in_out']}]));
      const realPool=new Pool({connectionString:appUrl.toString(),options:'-c timezone=America/New_York',max,connectionTimeoutMillis:3000});
      const holder=await owner.connect();
      try{
        await holder.query('BEGIN');await holder.query('SELECT id FROM employees WHERE id=8 FOR NO KEY UPDATE');
        let notify,interruptRevocation=false;const locked=new Promise(r=>notify=r);
        const pool={query:(sql,args)=>realPool.query(sql,args),connect:async()=>{
          const c=await realPool.connect();return {query:async(sql,args)=>{
            const result=await c.query(sql,args);
            if(sql.includes('pg_try_advisory_xact_lock')&&args?.[0]===portalId)notify();
            if(interruptRevocation&&sql.includes("UPDATE employees SET portal_permissions='[]'"))throw Error('Interrupted revoked authorization');
            return result;
          },release:()=>c.release()};
        }};
        const context={pool,normalizePermissions,deriveLegacyRole,currentAuthorizationForUser,...snapshotValidation,process:{env:{
          PORTAL_DIRECTORY_URL:'https://fixture.invalid',PORTAL_DIRECTORY_API_KEY:'fixture',PORTAL_AUTH_CACHE_TTL_MS:'0'}},
          fetch:async()=>({ok:true,json:async()=>({employees:directoryRows})}),AbortSignal,console,
          fetchPortalAuthorization:async({portalUserId})=>portalRecords.get(String(portalUserId)),
          getBearerToken:req=>req.headers.authorization,
          sessionStore:{getActive:token=>({employee_id:Number(token),expires_at:Date.now()+60000,auth_source:'portal',permissions:['access','clock_in_out']}),destroy(){}},
          reviewerAuth:{config:()=>({})}};
        const auth=vm.runInNewContext('const APPLICATION_ROLES='+syncSource+';'+authSource+';({requireUser,syncPortalDirectory})',context);
        const batch=auth.syncPortalDirectory().then(()=>null,e=>e);
        await Promise.race([locked,batch.then(e=>{throw Error('Directory failed before identity lock '+e);})]);
        // Only route time is pinned; authorization and directory writes use the
        // actual database clock and real locks.
        const at='2026-12-17T08:10:00-05:00';
        const pin=sql=>sql.replace(/\b(?:now|statement_timestamp|clock_timestamp)\(\)/gi,()=>`('${at}'::timestamptz)`);
        const pinned={query:(sql,args)=>realPool.query(pin(sql),args),connect:async()=>{
          const c=await realPool.connect();return {query:(sql,args)=>c.query(pin(sql),args),release:()=>c.release()};
        }};
        const realLockedActor=vm.runInNewContext('async function isAssignedEmployee('+authzSource+';lockedActor',{pool:realPool,...require('../lib/permissions')});
        const clock=createQuickPunchRouter({pool:pinned,requireUser:auth.requireUser,requireAnyPermission:()=>noop,audit:async()=>{},lockedActor:realLockedActor});
        const results=await Promise.race([Promise.all(ids.map(async id=>{
          const req={headers:{authorization:String(id)},body:{location_status:'unavailable'}};
          const res=makeRes();let authorized=false;
          await auth.requireUser(req,res,err=>{if(err)throw err;authorized=true;});
          assert(authorized,'Authentication failed: '+JSON.stringify(res.body));
          assert.equal(req.user.id,id);assert(req.user.permissions.includes('clock_in_out'));
          await route(clock,'post','/clock-out')(req,res);return res;
        })),new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('Authenticated concurrent clock-outs stalled for pool '+max)),5000);t.unref();})]);
        assert(results.every(r=>r.statusCode===200),JSON.stringify(results));
        assert(results.every(r=>new Date(r.body.entry.clock_out_instant).toISOString()===new Date(at).toISOString()));
        assert.equal((await batch)?.code,'55P03');
        if(max===1){
          const id=ids[0],portalKey=identity(id),eligible=portalRecords.get(portalKey);
          await owner.query('UPDATE employees SET active=false,is_active=false WHERE id=$1',[id]);
          const gaps=async()=> (await owner.query('SELECT id,start_date,end_date FROM recurring_employment_gaps WHERE employee_id=$1 ORDER BY id',[id])).rows;
          const original=await gaps();assert(original.some(g=>g.end_date===null));
          portalRecords.set(portalKey,{...eligible,is_active:false,timeclock_access:false});
          interruptRevocation=true;
          await assert.rejects(auth.requireUser({headers:{authorization:String(id)}},makeRes(),err=>{if(err)throw err;}),/Interrupted revoked authorization/);
          interruptRevocation=false;
          assert.deepEqual(await gaps(),original,'Interrupted refresh must not close an existing employment gap');
          const revoked=makeRes();
          await auth.requireUser({headers:{authorization:String(id)}},revoked,err=>{throw err||Error('Revoked account authenticated');});
          assert.equal(revoked.statusCode,401);
          assert.deepEqual(await gaps(),original,'Successful revoked refresh must not create a false rehire');
          portalRecords.set(portalKey,eligible);
          let reauthorized=false;
          await auth.requireUser({headers:{authorization:String(id)}},makeRes(),err=>{if(err)throw err;reauthorized=true;});
          assert(reauthorized);
          assert((await gaps()).every(g=>g.end_date!==null),'Only a true eligible rehire closes the gap');
        }
      }finally{await holder.query('ROLLBACK');holder.release();await realPool.end();}
    }
    // Discovery cannot wait indefinitely on DDL/table-level contention.
    const discoveryBlocker=await owner.connect();
    try{
      await discoveryBlocker.query('BEGIN');await discoveryBlocker.query('LOCK TABLE recurring_schedule_revisions IN ACCESS EXCLUSIVE MODE');
      const started=Date.now();
      await assert.rejects(runRecurringGeneration(app,{enabled:true,log:{warn(){},info(){},error(){}}}),e=>e.code==='55P03');
      assert(Date.now()-started<2500,'Initial discovery lock timeout must be bounded');
      assert.equal((await app.query('SELECT 1 AS ok')).rows[0].ok,1);
    }finally{await discoveryBlocker.query('ROLLBACK');discoveryBlocker.release();}
    // Real scheduler-to-ledger race: run two workers against the same recent
    // synthetic shift, pause after reservation and inject an interruption.
    // Scope discovery to this fixture; processDay and recordReview are real.
    const recent='2026-12-15';
    await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id) VALUES(15,'Test','Worker Race',10);
      INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,end_date,days,clock_in,clock_out,lunch_minutes)
      VALUES(15,1,'active','2026-12-15','2026-12-15',ARRAY[2]::smallint[],'08:00','16:00',0);
      INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source) VALUES(15,'2026-11-16',NULL,'synthetic-test') ON CONFLICT DO NOTHING;`);
    let reservationReached,resumeReservation;
    const reserved=new Promise(r=>reservationReached=r),resume=new Promise(r=>resumeReservation=r);
    const scopedWorker=(pool,interrupt=false)=>({connect:async()=>{
      const c=await pool.connect();return {query:async(sql,args)=>{
        if(sql.includes('FROM dates d CROSS JOIN bounds b')){const at=sql.lastIndexOf('WHERE r.state=');sql=sql.slice(0,at)+sql.slice(at).replace('WHERE r.state=', 'WHERE d.employee_id=15 AND r.state=');}
        const result=await c.query(sql.replace(/\b(?:now|clock_timestamp)\(\)/gi, "('2026-12-17 12:00:00-05:00'::timestamptz)"),args);
        if(interrupt&&sql.includes('INSERT INTO recurring_generation_days')){
          reservationReached();await resume;throw Error('Synthetic interruption after ledger reservation');
        }
        return result;
      },release:()=>c.release()};
    }});
    const raceLog={warn(){},info(){},error(){}};
    const workerA=runRecurringGeneration(scopedWorker(app,true),{enabled:true,log:raceLog});
    await Promise.race([reserved,workerA.then(r=>{throw Error('Worker never reserved: '+JSON.stringify(r));})]);
    try{
      const workerB=await runRecurringGeneration(scopedWorker(liveApp),{enabled:true,log:raceLog});
      assert.equal(workerB.generated,0);
      assert(workerB.retry>0||workerB.errors>0,'Concurrent worker should observe lock contention');
    }finally{resumeReservation();}
    const interrupted=await workerA;assert(interrupted.errors>0);
    assert.equal(await findGeneration(app,15,recent),null);
    assert.equal((await owner.query('SELECT count(*)::int n FROM time_entries WHERE employee_id=15')).rows[0].n,0);
    const restarted=await runRecurringGeneration(scopedWorker(liveApp),{enabled:true,log:raceLog});
    assert.equal(restarted.generated,1,JSON.stringify(restarted));
    assert.equal((await findGeneration(app,15,recent)).entry_ids.length,1);
    assert.equal((await owner.query("SELECT count(*)::int n FROM timeclock_audit_log WHERE target_id='15' AND action='recurring_time_generated'")).rows[0].n,1);
    assert.equal((await runRecurringGeneration(scopedWorker(app),{enabled:true,log:raceLog})).generated,0);
    // Synthetic 60-employee historical backlog, including failed review
    // persistence and two concurrent worker instances.
    await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id)
      SELECT i,'Synthetic','Load '||i,10 FROM generate_series(100,159) i;
      INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,end_date,days,clock_in,clock_out,lunch_minutes)
      SELECT i,1,'active','2026-01-01','2026-04-30',ARRAY[1,2,3,4,5]::smallint[],'08:00','16:00',0 FROM generate_series(100,159) i;`);
    const quiet={warn(){},info(){},error(){}}, fake=async()=>({state:'review',reason:'synthetic'});
    const failed=await runRecurringGeneration(app,{enabled:true,log:quiet,process:fake,
      record:async(db,id,day,state,reason,opts)=>{if(id===100&&day==='2026-01-01')throw Error('simulated review persistence failure');return recordReview(db,id,day,state,reason,opts);}});
    assert(failed.errors>0);
    assert(failed.processed<=200);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM recurring_generation_reviews WHERE employee_id=100 AND work_date='2026-01-01'")).rows[0].n,0);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM recurring_generation_scan_cursor WHERE employee_id=100')).rows[0].n,0);
    const start=Date.now();
    const parallel=await Promise.all([runRecurringGeneration(app,{enabled:true,log:quiet,process:fake}),runRecurringGeneration(liveApp,{enabled:true,log:quiet,process:fake})]);
    assert(parallel.every(r=>r.processed<=200));
    assert(Date.now()-start<30000,'Bounded synthetic recovery must return promptly');
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM recurring_generation_reviews WHERE employee_id=100 AND work_date='2026-01-01'")).rows[0].n,1);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM recurring_generation_days WHERE employee_id>=100')).rows[0].n,0,'No historical auto backfill');
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM (SELECT employee_id,work_date FROM recurring_generation_reviews GROUP BY employee_id,work_date HAVING count(*)>1) dup")).rows[0].n,0);
    {
    // Ordinary correction routes must preserve verified endpoints after request
    // storage and approval (no recurring schedule required).
    await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id) VALUES
      (26,'Test','Linked correction',10),(27,'Test','Independent request',10),(28,'Test','Overnight',10),(29,'Test','Multiple requests',10);
      INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source)
        SELECT id,'2026-10-19',NULL,'synthetic-test' FROM employees WHERE id IN (26,27,28,29);
      INSERT INTO time_entries(employee_id,clock_in,clock_out,clock_in_instant,clock_out_instant,status) VALUES
        (26,'2026-11-01 01:45','2026-11-01 02:15','2026-11-01 05:45Z','2026-11-01 07:15Z','closed'),
        (28,'2026-10-31 23:00','2026-11-01 01:00','2026-11-01 03:00Z','2026-11-01 05:00Z','closed');`);
    const testEmployee=createEmployeeRouter(shared),testSupervisor=createSupervisorRouter(shared);
    const manager={id:1,role:'admin',app_admin_scope:'all',permissions:['app_admin']};
    const callCorrection=async(router,path,user,body)=>{
      const r=makeRes();await route(router,'post',path)({user,body},r);return r;
    };
    const linkedId=(await owner.query('SELECT id FROM time_entries WHERE employee_id=26')).rows[0].id;
    const linkedBody={time_entry_id:linkedId,requested_clock_out:'2026-11-01 01:15-05:00',employee_reason:'Verified actual clock-out'};
    const ambiguous=await callCorrection(testEmployee,'/employee/request-time-change',{id:26},{...linkedBody,requested_clock_out:'2026-11-01 01:15'});
    assert.equal(ambiguous.statusCode,409,JSON.stringify(ambiguous.body));
    const requested=await callCorrection(testEmployee,'/employee/request-time-change',{id:26},linkedBody);
    assert.equal(requested.statusCode,200,JSON.stringify(requested.body));
    const saved=(await owner.query('SELECT requested_clock_out_instant FROM time_change_requests WHERE id=$1',[requested.body.request_id])).rows[0];
    assert.equal(saved.requested_clock_out_instant.toISOString(),'2026-11-01T06:15:00.000Z');
    const approvals=await Promise.all([1,2].map(()=>callCorrection(testSupervisor,'/supervisor/approve-change-request',manager,{request_id:requested.body.request_id})));
    assert.deepEqual(approvals.map(r=>r.statusCode).sort(),[200,409]);
    const accepted=approvals.find(r=>r.statusCode===200);
    assert.equal(accepted.statusCode,200,JSON.stringify(accepted.body));
    assert.equal(accepted.body.entry.clock_in_instant.toISOString(),'2026-11-01T05:45:00.000Z');
    assert.equal(accepted.body.entry.clock_out_instant.toISOString(),'2026-11-01T06:15:00.000Z');
    assert.equal((await loadExtraHoursSummary(app,26,past)).summary.period.total_worked_hours,0.5);
    const direct=await callCorrection(testSupervisor,'/supervisor/edit-time-entry',manager,{time_entry_id:linkedId,new_clock_in:'2026-11-01 01:45:00',new_clock_out:'2026-11-01 01:30-05:00',reason:'Verified later clock out'});
    assert.equal(direct.statusCode,200,JSON.stringify(direct.body));
    assert.equal(direct.body.entry.clock_in_instant.toISOString(),'2026-11-01T05:45:00.000Z');
    assert.equal(direct.body.entry.clock_out_instant.toISOString(),'2026-11-01T06:30:00.000Z');
    assert.equal((await loadExtraHoursSummary(app,26,past)).summary.period.total_worked_hours,0.75);
    for(const offset of ['-04:00','-05:00']){
      const single=await callCorrection(testEmployee,'/employee/request-time-change',{id:27},{requested_punch:'2026-11-01 01:30'+offset,employee_reason:'Verified independent event'});
      assert.equal(single.statusCode,200,JSON.stringify(single.body));
    }
    const singleId=(await owner.query('SELECT id FROM time_change_requests WHERE employee_id=27 ORDER BY id LIMIT 1')).rows[0].id;
    const paired=await callCorrection(testEmployee,'/supervisor/approve-single-punch',manager,{request_id:singleId});
    assert.equal(paired.statusCode,200,JSON.stringify(paired.body));
    assert.equal((await loadExtraHoursSummary(app,27,past)).summary.period.total_worked_hours,1);
    // Multiple candidates are ranked by actual time but never implicitly approved.
    const ids=[];
    for(const value of ['01:20-05:00','01:21-04:00','01:40-05:00']){
      const r=await callCorrection(testEmployee,'/employee/request-time-change',{id:29},{requested_punch:'2026-11-01 '+value,employee_reason:'Independent event'});
      assert.equal(r.statusCode,200,JSON.stringify(r.body));ids.push(r.body.request_id);
    }
    const choose=await callCorrection(testEmployee,'/supervisor/approve-single-punch',manager,{request_id:ids[0]});
    assert.equal(choose.statusCode,409,JSON.stringify(choose.body));
    assert.equal(choose.body.code,'COMPANION_SELECTION_REQUIRED');
    assert.deepEqual(choose.body.candidates.map(c=>[c.request_id,c.distance_minutes]),[[ids[2],20],[ids[1],59]]);
    assert.equal((await owner.query("SELECT count(*)::int n FROM time_entries WHERE employee_id=29")).rows[0].n,0);
    const selected=await Promise.all([1,2].map(()=>callCorrection(testEmployee,'/supervisor/approve-single-punch',manager,{request_id:ids[0],companion_request_id:ids[2]})));
    assert.deepEqual(selected.map(r=>r.statusCode).sort(),[200,409]);
    assert.equal((await owner.query("SELECT status FROM time_change_requests WHERE id=$1",[ids[1]])).rows[0].status,'pending');
    assert.equal((await owner.query("SELECT extract(epoch FROM clock_out_instant-clock_in_instant)::int AS seconds FROM time_entries WHERE employee_id=29")).rows[0].seconds,1200);
    const extend=await callCorrection(testSupervisor,'/supervisor/edit-time-entry',manager,{time_entry_id:linkedId,new_clock_in:'2026-11-01 01:45-04:00',new_clock_out:'2026-11-01 02:30-05:00',reason:'Extend for offset audit'});
    assert.equal(extend.statusCode,200,JSON.stringify(extend.body));
    const corrected=await callCorrection(testSupervisor,'/supervisor/edit-time-entry',manager,{time_entry_id:linkedId,new_clock_in:'2026-11-01 01:45-05:00',new_clock_out:'2026-11-01 02:30-05:00',reason:'Offset-only audit'});
    assert.equal(corrected.statusCode,200,JSON.stringify(corrected.body));
    const offsetAudit=(await owner.query("SELECT old_clock_in=new_clock_in AS same_wall,old_clock_in_instant,new_clock_in_instant FROM time_entry_audit WHERE reason='Offset-only audit'")).rows[0];
    assert.equal(offsetAudit.same_wall,true);
    assert.equal(offsetAudit.new_clock_in_instant-offsetAudit.old_clock_in_instant,3600000);
    assert.equal((await loadExtraHoursSummary(app,26,past)).summary.period.total_worked_hours,0.75);
    const overnight=await callCorrection(testEmployee,'/supervisor/replace-day-punches',manager,{employee_id:28,work_date:'2026-10-31',punches:['2026-10-31 01:00','2026-10-31 23:00'],reason:'Unsafe day editor'});
    assert.equal(overnight.statusCode,409,JSON.stringify(overnight.body));
    assert.match(overnight.body.error,/overnight/i);
    assert.equal((await loadExtraHoursSummary(app,28,past)).summary.period.total_worked_hours,2);
    assert.equal((await owner.query('SELECT count(*)::int n FROM time_entry_audit a JOIN time_entries e ON e.id=a.time_entry_id WHERE e.employee_id=28')).rows[0].n,0);
    const gap=await callCorrection(testEmployee,'/supervisor/add-time-entry',manager,{employee_id:28,clock_in:'2026-03-08 02:15',clock_out:'2026-03-08 04:00',reason:'Nonexistent time'});
    assert.equal(gap.statusCode,409,JSON.stringify(gap.body));
    // Signoff must fail while a correction is pending, and any permitted edit
    // of signed hours must invalidate the signature with a durable prior record.
    await owner.query("INSERT INTO employees(id,first_name,last_name,department_id) VALUES(1301,'Fixture','Signature',10); INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source) VALUES(1301,'2026-10-19',NULL,'fixture'); INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES(1301,'2026-10-26 08:00','2026-10-26 12:00','closed')");
    const signatureUser={id:1301,role:'employee',permissions:['submit_timecard','request_punch_correction']};
    const signatureRequest=await callCorrection(testEmployee,'/employee/request-time-change',signatureUser,{requested_punch:'2026-10-26 11:00',employee_reason:'Fixture pending correction'});
    assert.equal(signatureRequest.statusCode,200);
    const blockedSign=await callCorrection(testEmployee,'/submit-timecard',signatureUser,{});
    assert.equal(blockedSign.statusCode,409,JSON.stringify(blockedSign.body));
    // Model an already signed legacy card with a pending request.
    const prior=(await owner.query("INSERT INTO pay_period_approvals(employee_id,pay_period_start,pay_period_end,status,employee_signed_at) VALUES(1301,'2026-10-19','2026-11-01','employee_submitted',now()) RETURNING id,employee_signed_at")).rows[0];
    await owner.query('REVOKE INSERT ON timeclock_audit_log FROM timeclock_app');
    try {
      const failed=await callCorrection(testEmployee,'/supervisor/approve-single-punch',manager,{request_id:signatureRequest.body.request_id});
      assert(failed.statusCode>=400);
      assert.equal((await owner.query('SELECT employee_signed_at FROM pay_period_approvals WHERE id=$1',[prior.id])).rows[0].employee_signed_at.toISOString(),prior.employee_signed_at.toISOString());
      assert.equal((await owner.query('SELECT status FROM time_change_requests WHERE id=$1',[signatureRequest.body.request_id])).rows[0].status,'pending');
    } finally {await owner.query('GRANT INSERT ON timeclock_audit_log TO timeclock_app');}
    const signedEdit=await callCorrection(testEmployee,'/supervisor/approve-single-punch',manager,{request_id:signatureRequest.body.request_id});
    assert.equal(signedEdit.statusCode,200,JSON.stringify(signedEdit.body));
    const afterSign=(await owner.query("SELECT status,employee_signed_at FROM pay_period_approvals WHERE id=$1",[prior.id])).rows[0];
    assert.equal(afterSign.status,'open');assert.equal(afterSign.employee_signed_at,null);
    const priorAudit=(await owner.query("SELECT details FROM timeclock_audit_log WHERE action='invalidate_timecard_approval' AND target_id=$1",[String(prior.id)])).rows[0];
    assert.equal(priorAudit.details.previous_approval.employee_signed_at,prior.employee_signed_at.toISOString());
    }

    // Both leave mutation paths use the exact same gross worked time as payroll.
    {
      await owner.query("INSERT INTO employees(id,first_name,last_name,department_id) VALUES(1303,'Fixture','Rounding',10); INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source) VALUES(1303,'2026-10-19',NULL,'fixture'); INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES(1303,'2026-10-26 08:00','2026-10-26 15:59:50','closed')");
      const leave=createLeaveRouter(shared);
      const staff={id:1,role:'admin',app_admin_scope:'all',permissions:['app_admin']};
      const request=makeRes();
      await route(leave,'post','/leave')({user:staff,body:{employee_id:1303,leave_type:'sick',start_date:'2026-10-26',end_date:'2026-10-26',hours:0.25}},request);
      assert.equal(request.statusCode,409,JSON.stringify(request.body));
      assert.equal(request.body.daily_checks[0].worked_hours,8);
      assert.equal(request.body.daily_checks[0].total_hours,8.25);
      const id=(await owner.query("INSERT INTO leave_entries(employee_id,leave_date,leave_type,quarter_hours,status,created_by_employee_id) VALUES(1303,'2026-10-26','sick',1,'approved',1) RETURNING id")).rows[0].id;
      const edit=makeRes();
      await route(leave,'patch','/leave/:id')({user:staff,params:{id},body:{leave_type:'sick',leave_date:'2026-10-26',hours:0.25,reason:'Rounding fixture'}},edit);
      assert.equal(edit.statusCode,409,JSON.stringify(edit.body));
      assert.equal(edit.body.daily_checks[0].worked_hours,8);
      assert.equal((await loadExtraHoursSummary(app,1303,past)).summary.days.find(row=>row.work_date==='2026-10-26').gross_worked_hours,8);
      const payroll=createPayrollRouter({...shared,canAccessEmployee:async(_user,employeeId)=>Number(employeeId)===1303,recurringConflictCheck:recurringConflictDays});
      for(const path of ['/payroll/export-current-period','/payroll/print-timecards']){
        const output=makeRes();await route(payroll,'get',path)({user:staff},output);
        assert.equal(output.statusCode,200,JSON.stringify(output.body));
        const day=output.body.timecard_summaries[1303].days.find(row=>row.work_date==='2026-10-26');
        assert.equal(day.gross_worked_hours,8);
      }
    }

    // Self-void and whole-entry void preserve the exact verified occurrence.
    {
      await owner.query("INSERT INTO employees(id,first_name,last_name,department_id) VALUES(1306,'Fixture','First void',10),(1307,'Fixture','Second void',10)");
      const quick=createQuickPunchRouter(shared);
      const callVoid=async(id,entry,punch_kind)=>{const res=makeRes();await route(quick,'post','/delete-punch')({user:{id,role:'employee',permissions:['void_own_unapproved_punch']},body:{time_entry_id:entry,punch_kind,reason:'Verified void fixture'}},res);return res;};
      for (const [id,instant] of [[1306,'2026-11-01 05:25:00.123456Z'],[1307,'2026-11-01 06:25:00.123456Z']]) {
        const {id:entry}=(await owner.query("INSERT INTO time_entries(employee_id,clock_in,clock_out,status,clock_in_instant,clock_out_instant) VALUES($1,'2026-11-01 00:55','2026-11-01 01:25:00.123456','closed','2026-11-01 04:55Z',$2) RETURNING id",[id,instant])).rows[0];
        for (const table of ['time_entry_audit','timeclock_audit_log']) {
          await owner.query('REVOKE INSERT ON '+table+' FROM timeclock_app');
          try {
            assert((await callVoid(id,entry,'out')).statusCode>=400);
            assert.equal((await owner.query('SELECT clock_out_instant=$2::timestamptz AS intact FROM time_entries WHERE id=$1',[entry,instant])).rows[0].intact,true);
            assert.equal((await owner.query('SELECT COUNT(*)::int n FROM time_entry_audit WHERE time_entry_id=$1',[entry])).rows[0].n,0);
          } finally {await owner.query('GRANT INSERT ON '+table+' TO timeclock_app');}
        }
        assert.equal((await callVoid(id,entry,'out')).statusCode,200);
        const audited=(await owner.query('SELECT old_clock_out_instant=$2::timestamptz AS actual,old_clock_out=$2::timestamptz AT TIME ZONE \'America/New_York\' AS wall,new_clock_out_instant FROM time_entry_audit WHERE time_entry_id=$1',[entry,instant])).rows[0];
        assert.equal(audited.actual,true);assert.equal(audited.wall,true);assert.equal(audited.new_clock_out_instant,null);
        assert.equal((await callVoid(id,entry,'entry')).statusCode,200);
        assert.equal((await owner.query('SELECT COUNT(*)::int n FROM time_entry_audit WHERE time_entry_id=$1',[entry])).rows[0].n,2);
      }
    }

    // A legacy ambiguous sibling and duplicate instant cannot silently be
    // paired, nor may they block an explicitly selected verified companion.
    {
      await owner.query("INSERT INTO employees(id,first_name,last_name,department_id) VALUES(1308,'Fixture','Mixed companion',10)");
      const employee=createEmployeeRouter(shared);
      const actor={id:1,role:'admin',app_admin_scope:'all',permissions:['app_admin']};
      const call=async(path,user,body)=>{const res=makeRes();await route(employee,'post',path)({user,body},res);return res;};
      const legacy=(await owner.query("ALTER TABLE time_change_requests DISABLE TRIGGER recurring_validate_request_order; INSERT INTO time_change_requests(employee_id,requested_clock_in,status,employee_reason) VALUES(1308,'2026-11-01 01:35','pending','Pre-migration fixture') RETURNING id"));
      const legacyId=legacy[1].rows[0].id;
      await owner.query('ALTER TABLE time_change_requests ENABLE TRIGGER recurring_validate_request_order');
      const ids=[];
      for(const requested_punch of ['2026-11-01 01:20-04:00','2026-11-01 01:40-05:00']){
        const res=await call('/employee/request-time-change',{id:1308},{requested_punch,employee_reason:'Verified fixture'});
        assert.equal(res.statusCode,200,JSON.stringify(res.body));ids.push(res.body.request_id);
      }
      const duplicate=(await owner.query("INSERT INTO time_change_requests(employee_id,requested_clock_in,requested_clock_in_instant,status,employee_reason) VALUES(1308,'2026-11-01 01:20','2026-11-01 05:20Z','pending','Duplicate fixture') RETURNING id")).rows[0].id;
      const approve=body=>call('/supervisor/approve-single-punch',actor,body);
      const choose=await approve({request_id:ids[0]});
      assert.equal(choose.statusCode,409);assert.equal(choose.body.code,'COMPANION_SELECTION_REQUIRED');
      assert.deepEqual(choose.body.candidates.map(c=>c.request_id),[ids[1]]);
      assert.deepEqual(choose.body.unresolved_request_ids,[legacyId]);
      assert.deepEqual(choose.body.duplicate_request_ids,[duplicate]);
      for(const invalidId of [legacyId,duplicate,-1]){
        assert((await approve({request_id:ids[0],companion_request_id:invalidId})).statusCode>=400);
      }
      const selected=await Promise.all([1,2].map(()=>approve({request_id:ids[0],companion_request_id:ids[1]})));
      assert.deepEqual(selected.map(row=>row.statusCode).sort(),[200,409]);
      assert.equal((await owner.query("SELECT count(*)::int n FROM time_entries WHERE employee_id=1308")).rows[0].n,1);
      assert.equal((await owner.query("SELECT count(*)::int n FROM time_change_requests WHERE id=ANY($1::int[]) AND status='pending'",[[legacyId,duplicate]])).rows[0].n,2);
    }

    const tenthManager={id:1,role:'admin',app_admin_scope:'all',permissions:['app_admin']};
    const callTenthCorrection=async(router,path,user,body)=>{
      const r=makeRes();await route(router,'post',path)({user,body},r);return r;
    };
    // Tenth review: a legacy unresolved overnight shift reaches into the next
    // pay period. None of the correction workflows may insert overlapping pay.
    {
      const id=1401,day='2026-11-02',nextPeriod={pay_period_start:day,pay_period_end:'2026-11-15'};
      const options={...shared,getRequestedPayPeriod:async()=>nextPeriod,canAccessEmployee:async(_u,eid)=>Number(eid)===id};
      await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id) VALUES(1401,'Fixture','Overnight overlap',10);
        INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source) VALUES(1401,'2026-10-19',NULL,'fixture');
        INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES(1401,'2026-11-01 01:30','2026-11-02 00:45','closed')`);
      const employee=createEmployeeRouter(options);
      const requests=[];
      for(const requested_punch of ['2026-11-02 00:15','2026-11-02 00:30']){
        const r=await callTenthCorrection(employee,'/employee/request-time-change',{id},{requested_punch,employee_reason:'Verify overlap'});
        assert.equal(r.statusCode,200,JSON.stringify(r.body));requests.push(r.body.request_id);
      }
      const both=await callTenthCorrection(employee,'/supervisor/approve-single-punch',tenthManager,{request_id:requests[0],companion_request_id:requests[1]});
      assert.equal(both.statusCode,409,JSON.stringify(both.body));assert.match(both.body.error,/overlap/);
      assert.equal((await owner.query("SELECT count(*)::int n FROM time_change_requests WHERE id=ANY($1::int[]) AND status='pending'",[requests])).rows[0].n,2);
      const mutation=await liveApp.connect();
      try {
        for(const rebuild of [
          ()=>replaceDayPunchSequence({client:mutation,employeeId:id,workDate:day,punches:[day+' 00:15',day+' 00:30'],actorEmployeeId:1,reason:'Overlap fixture'}),
          ()=>insertPunchIntoSequence({client:mutation,employeeId:id,punchAt:day+' 00:15',actorEmployeeId:1,reason:'Overlap fixture'})
        ]){
          await mutation.query('BEGIN');
          await mutation.query('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE',[id]);
          await assert.rejects(rebuild(),e=>e.statusCode===409&&/overlap/.test(e.message));
          await mutation.query('ROLLBACK');
        }
      }finally{await mutation.query('ROLLBACK');mutation.release();}
      assert.equal((await owner.query('SELECT count(*)::int n FROM time_entries WHERE employee_id=$1 AND deleted_at IS NULL',[id])).rows[0].n,1);
      // Simulate already-existing bad data. The independent payroll gate
      // must still reject even after the earlier request is no longer pending.
      await owner.query('DELETE FROM time_change_requests WHERE id=ANY($1::int[])',[requests]);
      await owner.query("INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES(1401,'2026-11-02 00:15','2026-11-02 00:45','closed')");
      assert.deepEqual(await recurringPayrollReviewDays(liveApp,id,nextPeriod),[day]);
      const sign=await callTenthCorrection(employee,'/submit-timecard',{id,permissions:['submit_timecard']},{});
      assert.equal(sign.statusCode,409,JSON.stringify(sign.body));assert.match(sign.body.error,/punch timestamps need review/);
      assert.equal((await owner.query('SELECT count(*)::int n FROM pay_period_approvals WHERE employee_id=$1',[id])).rows[0].n,0);
      const payroll=createPayrollRouter({...options,recurringConflictCheck:recurringPayrollReviewDays});
      for(const path of ['/payroll/print-timecards','/payroll/export-current-period']){
        const r=makeRes();await route(payroll,'get',path)({user:tenthManager},r);
        assert.equal(r.statusCode,409,JSON.stringify(r.body));
        assert.deepEqual(r.body.recurring_conflicts,[{employee_id:id,dates:[day]}]);
        assert(!r.body.rows&&!r.body.timecard_summaries);
      }
    }

    // Print/export must retain actual chronological order and identify both
    // fall-back occurrences, without changing existing wall-label fields.
    {
      const id=1402;
      await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id) VALUES(1402,'Fixture','Chronological DST',10);
        INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source) VALUES(1402,'2026-10-19',NULL,'fixture');
        INSERT INTO time_entries(employee_id,clock_in,clock_out,clock_in_instant,clock_out_instant,status) VALUES
          (1402,'2026-11-01 01:45','2026-11-01 01:05','2026-11-01 05:45Z','2026-11-01 06:05Z','closed'),
          (1402,'2026-11-01 01:15','2026-11-01 01:30','2026-11-01 06:15Z','2026-11-01 06:30Z','closed')`);
      const payroll=createPayrollRouter({...shared,canAccessEmployee:async(_u,eid)=>Number(eid)===id,recurringConflictCheck:recurringPayrollReviewDays});
      for(const path of ['/payroll/print-timecards','/payroll/export-current-period']){
        const r=makeRes();await route(payroll,'get',path)({user:tenthManager},r);
        assert.equal(r.statusCode,200,JSON.stringify(r.body));
        assert.deepEqual(r.body.rows.map(row=>row.clock_in_raw.toISOString()),['2026-11-01T05:45:00.000Z','2026-11-01T06:15:00.000Z']);
        assert.deepEqual(r.body.rows.map(row=>row.clock_in_label),['01:45 AM (UTC-04:00)','01:15 AM (UTC-05:00)']);
        assert.deepEqual(r.body.rows.map(row=>row.clock_out_label),['01:05 AM (UTC-05:00)','01:30 AM (UTC-05:00)']);
        assert.equal(r.body.timecard_summaries[id].period.total_worked_hours,0.5);
      }
    }

    // Staff removal must not change an interval covered by another pending request.
    {
      const id=1403;
      await owner.query("INSERT INTO employees(id,first_name,last_name,department_id) VALUES(1403,'Fixture','Pending reconstruction',10); INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source) VALUES(1403,'2026-10-19',NULL,'fixture')");
      const {rows:entries}=await owner.query(`INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES
        (1403,'2026-10-27 08:00','2026-10-27 12:00','closed'),
        (1403,'2026-10-27 13:00','2026-10-27 17:00','closed') RETURNING id`);
      const employee=createEmployeeRouter(shared);
      const pending=await callTenthCorrection(employee,'/employee/request-time-change',{id},{time_entry_id:entries[1].id,requested_clock_out:'2026-10-27 17:30',employee_reason:'Pending second interval'});
      assert.equal(pending.statusCode,200,JSON.stringify(pending.body));
      const before=(await owner.query('SELECT * FROM time_entries WHERE employee_id=$1 ORDER BY id',[id])).rows;
      const quick=createQuickPunchRouter(shared);
      const denied=await callTenthCorrection(quick,'/delete-punch',tenthManager,{time_entry_id:entries[0].id,punch_kind:'out',reason:'Staff remove first interval endpoint'});
      assert.equal(denied.statusCode,409,JSON.stringify(denied.body));
      assert.match(denied.body.error,/pending punch corrections/);
      assert.deepEqual((await owner.query('SELECT * FROM time_entries WHERE employee_id=$1 ORDER BY id',[id])).rows,before);
      assert.equal((await owner.query('SELECT status FROM time_change_requests WHERE id=$1',[pending.body.request_id])).rows[0].status,'pending');
    }

    // Explicit signoff history is durable, including an authorized staff return.
    {
      const id=1310;
      await owner.query("INSERT INTO employees(id,first_name,last_name,department_id) VALUES($1,'Fixture','Signoff audit',10)",[id]);
      const employee=createEmployeeRouter(shared),leave=createLeaveRouter(shared),supervisor=createSupervisorRouter(shared);
      const employeeUser={id,role:'employee',permissions:['submit_timecard']};
      const staff={id:1,role:'admin',app_admin_scope:'all',permissions:['app_admin']};
      const call=async(router,path,user,body={})=>{
        const res=makeRes();await route(router,'post',path)({user,body},res);return res;
      };
      const current=async()=>(await owner.query('SELECT * FROM pay_period_approvals WHERE employee_id=$1',[id])).rows[0];
      const assertAudit=async(action,prior)=>{
        const event=(await owner.query('SELECT details FROM timeclock_audit_log WHERE action=$1 AND target_id=$2 ORDER BY id DESC LIMIT 1',[action,String(id)])).rows[0];
        assert.equal(event.details.previous_approval.employee_signed_at,prior.employee_signed_at.toISOString());
        assert.equal(event.details.previous_approval.supervisor_override_reason,prior.supervisor_override_reason);
      };

      const submit=()=>call(employee,'/submit-timecard',employeeUser);
      const unlock=()=>call(employee,'/employee/unlock-timecard',employeeUser);
      const onBehalf=()=>call(leave,'/leave/submit-timecard-on-behalf',staff,{employee_id:id,reason:'Fixture'});
      const returnCard=()=>call(supervisor,'/supervisor/return-timecard',staff,{employee_id:id,target_stage:'employee',supervisor_note:'Fixture'});
      const rejectWithoutAudit=async(action)=>{
        const before=await current();
        await owner.query('REVOKE INSERT ON timeclock_audit_log FROM timeclock_app');
        try{
          const response=await action();
          assert.equal(response.statusCode,500,JSON.stringify(response.body));
          assert.deepEqual(await current(),before);
        }finally{await owner.query('GRANT INSERT ON timeclock_audit_log TO timeclock_app');}
      };
      await rejectWithoutAudit(submit);
      const signed=await submit();
      assert.equal(signed.statusCode,200,JSON.stringify(signed.body));
      const signature=await current();
      await rejectWithoutAudit(unlock);
      const unlocked=await unlock();
      assert.equal(unlocked.statusCode,200,JSON.stringify(unlocked.body));
      assert.equal((await current()).employee_signed_at,null);
      await assertAudit('employee_unlock_timecard',signature);

      await owner.query("UPDATE pay_period_approvals SET status='supervisor_approved',employee_signed_at=now(),supervisor_approved_at=now(),supervisor_employee_id=1,supervisor_override_reason='Fixture prior override' WHERE employee_id=$1",[id]);
      const old=await current();
      await rejectWithoutAudit(onBehalf);
      const completed=await onBehalf();
      assert.equal(completed.statusCode,200,JSON.stringify(completed.body));
      assert.equal((await current()).supervisor_override_reason,null);
      await assertAudit('submit_timecard_on_behalf',old);
      const newSignature=await current();
      await rejectWithoutAudit(returnCard);
      const returned=await returnCard();
      assert.equal(returned.statusCode,200,JSON.stringify(returned.body));
      assert.equal((await current()).employee_signed_at,null);
      await assertAudit('return_timecard',newSignature);
      // First-time concurrent staff signoff creates only one approval.
      const newId=1311;
      await owner.query("INSERT INTO employees(id,first_name,last_name,department_id) VALUES($1,'Fixture','First staff signoff',10)",[newId]);
      const concurrent=await Promise.all([1,2].map(()=>call(leave,'/leave/submit-timecard-on-behalf',staff,{employee_id:newId,reason:'Fixture'})));
      for(const first of concurrent)assert.equal(first.statusCode,200,JSON.stringify(first.body));
      assert.equal(concurrent[0].body.approval.id,concurrent[1].body.approval.id);
      assert.equal((await owner.query('SELECT count(*)::int n FROM pay_period_approvals WHERE employee_id=$1',[newId])).rows[0].n,1);
    }

    // Assignment mutations and mandatory audit records are indivisible.
    {
      const team=createTeamStructureRouter({...shared,canManageTeamStructure:async()=>true});
      const manager={id:1,role:'admin',app_admin_scope:'all',permissions:['app_admin']};
      await owner.query('INSERT INTO supervisor_employee_assignments(supervisor_employee_id,employee_id,department_id) VALUES(26,28,10)');
      const assignmentRows=async()=>(await owner.query('SELECT * FROM supervisor_employee_assignments WHERE employee_id=28 ORDER BY id')).rows;
      const call=async action=>{const res=makeRes();await route(team,'post','/supervisor/team-structure/'+action)({user:manager,body:{employee_id:28,supervisor_employee_id:27,department_id:10}},res);return res;};
      const before=await assignmentRows();
      await owner.query('REVOKE INSERT ON timeclock_audit_log FROM timeclock_app');
      try{
        for(const action of ['assign','unassign']){
          const rejected=await call(action);
          assert(rejected.statusCode>=400,JSON.stringify(rejected.body));
          assert.deepEqual(await assignmentRows(),before,'Audit failure must roll back '+action);
        }
      }finally{await owner.query('GRANT INSERT ON timeclock_audit_log TO timeclock_app');}
      assert.equal((await call('assign')).statusCode,200);
      assert.equal((await assignmentRows()).filter(r=>r.active)[0].supervisor_employee_id,27);
      assert.equal((await call('unassign')).statusCode,200);
      assert.equal((await assignmentRows()).filter(r=>r.active).length,0);
      assert.equal((await owner.query("SELECT COUNT(*)::int n FROM timeclock_audit_log WHERE target_id='28' AND action IN ('assign_supervisor','unassign_supervisor')")).rows[0].n,2);
    }
    // County calendar writes serialize across admins and with holiday leave creation.
    {
      const admin={id:1,permissions:['app_admin'],app_admin_scope:'all'};
      const settings=createSettingsRouter({...shared,lockedActor:async(_db,user)=>user});
      const call=async (verb,url,body={},params={},user=admin)=>{
        const res=makeRes();
        await route(settings,verb,url)({user,body,params,query:{}},res);
        return res;
      };
      const add=(date,name='Synthetic holiday')=>call('post','/admin/settings/holidays',{date,name});
      const remove=date=>call('delete','/admin/settings/holidays/:date',{}, {date});
      const confirm=holidays=>call('post','/admin/settings/holidays/confirm',{year:2099,holidays});
      assert.equal((await loadHolidayCalendar(app,2026)).holidays.length,12);
      assert.equal((await loadHolidayCalendar(app,2099)).confirmed,false);
      assert.equal((await add('2020-01-01')).statusCode,409);
      assert.equal((await add('2099-02-30')).statusCode,400);
      const restricted=await call('post','/admin/settings/holidays',{date:'2099-02-01',name:'No'}, {},{...admin,app_admin_scope:'own'});
      assert.equal(restricted.statusCode,403);
      const both=await Promise.all([add('2099-01-01'),add('2099-01-02')]);
      for(const result of both)assert.equal(result.statusCode,200,JSON.stringify(result.body));
      const calendar=await loadHolidayCalendar(app,2099);
      assert.equal(calendar.holidays.length,2);
      assert.equal(calendar.confirmed,false);
      assert.equal((await add('2099-01-01')).statusCode,409);
      assert.equal((await confirm(calendar.holidays.slice(0,1))).statusCode,409);
      assert.equal((await confirm(calendar.holidays)).statusCode,200);
      assert.equal((await loadHolidayCalendar(app,2099)).confirmed,true);
      await owner.query('REVOKE INSERT ON timeclock_audit_log FROM timeclock_app');
      try{
        assert.equal((await add('2099-01-03')).statusCode,500);
        assert.deepEqual(await loadHolidayCalendar(app,2099),{...calendar,confirmed:true});
      }finally{await owner.query('GRANT INSERT ON timeclock_audit_log TO timeclock_app');}
      const holder=await app.connect();
      try{
        await holder.query('BEGIN');
        await lockHolidayYear(holder,2099,true);
        let finished=false;
        const deleting=remove('2099-01-01').then(r=>{finished=true;return r;});
        await new Promise(resolve=>setTimeout(resolve,100));
        assert.equal(finished,false,'Calendar change must wait for a holiday leave transaction');
        await holder.query("INSERT INTO leave_entries(employee_id,leave_date,leave_type,quarter_hours,status,created_by_employee_id) VALUES(3,'2099-01-01','holiday',32,'pending',3)");
        await holder.query('COMMIT');
        assert.equal((await deleting).statusCode,409);
      }finally{await holder.query('ROLLBACK');holder.release();}
      assert.equal((await remove('2099-01-02')).statusCode,200);
      assert.deepEqual(await loadHolidayCalendar(app,2099),{confirmed:false,holidays:[calendar.holidays[0]]});
      // Reverting a holiday must not resurrect an invalidated coverage decision.
      // This also verifies unrelated dates, confirmation, and failed writes
      // do not invalidate an otherwise unchanged acknowledgment.
      const id=1501, changed='2099-01-03', untouched='2099-01-04';
      const future={pay_period_start:changed,pay_period_end:'2099-01-16'};
      await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id) VALUES(1501,'Holiday','Coverage',10);
        INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,end_date,days,clock_in,clock_out,lunch_minutes)
        VALUES(1501,1,'active','2099-01-03','2099-01-04',ARRAY[1,2,3,4,5,6,7]::smallint[],'08:00','16:00',0)`);
      const coverage=()=>loadCoverageRows(app,[id],future);
      const ack=async (date,token)=>{
        const r=makeRes();
        await route(scheduleRouter,'post','/admin/recurring-schedules/:employeeId/acknowledge')(
          {user:admin,params:{employeeId:String(id)},body:{work_date:date,reason:'Synthetic unpaid scheduled day',facts_token:token}},r);
        return r;
      };
      for(const row of await coverage())assert.equal((await ack(row.work_date,row.facts_token)).statusCode,201);
      const initial=await coverage();
      assert.equal(initial.length,2);
      assert(initial.every(row=>row.acknowledged));
      const historyBefore=(await loadCoverageRows(app,[9],dayPeriod))[0].facts_token;
      await owner.query('REVOKE INSERT ON timeclock_audit_log FROM timeclock_app');
      try{
        assert.equal((await add(changed)).statusCode,500);
        assert.deepEqual((await coverage()).map(row=>row.facts_token),initial.map(row=>row.facts_token));
      }finally{await owner.query('GRANT INSERT ON timeclock_audit_log TO timeclock_app');}
      assert.equal((await add(changed)).statusCode,200);
      let rows=await coverage();
      assert.equal(rows[0].fixed_holiday,true);
      assert.equal(rows[0].facts.holiday_revision,1);
      assert.equal(rows[0].acknowledged,false);
      assert.equal(rows[1].work_date,untouched);
      assert.equal(rows[1].facts_token,initial[1].facts_token);
      assert.equal(rows[1].acknowledged,true);
      assert.equal((await remove(changed)).statusCode,200);
      rows=await coverage();
      assert.equal(rows[0].fixed_holiday,false);
      assert.equal(rows[0].facts.holiday_revision,2);
      assert.notEqual(rows[0].facts_token,initial[0].facts_token);
      assert.equal(rows[0].acknowledged,false);
      assert.equal(rows[1].facts_token,initial[1].facts_token);
      assert.equal(rows[1].acknowledged,true);
      assert.equal((await loadCoverageRows(app,[9],dayPeriod))[0].facts_token,historyBefore);
      assert.equal((await confirm((await loadHolidayCalendar(app,2099)).holidays)).statusCode,200);
      assert.deepEqual((await coverage()).map(row=>row.facts_token),rows.map(row=>row.facts_token));
      const employeeRouter=createEmployeeRouter({...shared,getRequestedPayPeriod:async()=>future});
      const submit=async()=>{const r=makeRes();await route(employeeRouter,'post','/submit-timecard')({user:{id}},r);return r;};
      assert.equal((await submit()).statusCode,409);
      assert.equal((await ack(changed,initial[0].facts_token)).statusCode,409);
      assert.equal((await ack(changed,rows[0].facts_token)).statusCode,201);
      assert.equal((await submit()).statusCode,200);
      const leaveRouter=createLeaveRouter(shared);
      const lookup=makeRes();
      await route(leaveRouter,'get','/leave/holiday-calendar')({user:{id:3},query:{year:'2099'}},lookup);
      assert.deepEqual(lookup.body.fixed_holidays,[calendar.holidays[0]]);
    }
    // An inactive person with only pending leave must still be visible to
    // their authorized supervisor, never to an out-of-scope supervisor.
    {
      await owner.query(`INSERT INTO employees(id,first_name,last_name,department_id,active,is_active) VALUES
        (1502,'Inactive','Pending',10,false,false),(1503,'Inactive','OutsidePeriod',10,false,false),
        (1504,'Inactive','OutOfScope',10,false,false),(1505,'Active','Pending',10,true,true);
        INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source) VALUES
        (1502,'2099-02-01',NULL,'fixture'),(1505,'2099-02-01',NULL,'fixture') ON CONFLICT DO NOTHING;
        INSERT INTO leave_entries(employee_id,leave_date,leave_type,quarter_hours,status,created_by_employee_id) VALUES
        (1502,'2099-02-02','sick',16,'pending',1),(1503,'2099-03-01','sick',16,'pending',1),
        (1504,'2099-02-02','sick',16,'pending',1),(1505,'2099-02-02','vacation',32,'pending',1)`);
      const scoped=createSupervisorRouter({...shared,
        getRequestedPayPeriod:async()=>({pay_period_start:'2099-02-01',pay_period_end:'2099-02-14'}),
        canAccessEmployee:async(_user,id)=>[1502,1503,1505].includes(Number(id))});
      const res=makeRes();
      await route(scoped,'get','/supervisor/pay-period-status')({user:{id:1}},res);
      assert.equal(res.statusCode,200,JSON.stringify(res.body));
      assert.deepEqual(res.body.employees.map(row=>Number(row.id)).sort(),[1502,1505]);
      const inactive=res.body.employees.find(row=>Number(row.id)===1502);
      assert.equal(inactive.pending_leave_count,1);
      assert.equal(inactive.pending_leave_entries[0].leave_type,'sick');
      assert.equal(Number(inactive.pending_leave_entries[0].hours),4);
    }
    console.log('Recurring generation repository-schema integration tests: PASS');
  }finally{if(liveApp)await liveApp.end();if(app)await app.end();await owner.end();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
