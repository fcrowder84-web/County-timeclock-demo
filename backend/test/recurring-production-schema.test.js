'use strict';
// Uses the repository's structure-only schema plus relevant subsequent
// migrations, not production records. The CI service is disposable.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {Pool}=require('pg');
const {processDay,recordReview,runRecurringGeneration}=require('../lib/recurring-generation-job');
const {findGeneration}=require('../lib/recurring-generation-store');
const {recurringConflictDays,recurringPayrollReviewDays,unresolvedRecurringDays}=require('../lib/recurring-generation-conflicts');
const {replaceDayPunchSequence}=require('../lib/punch-sequence');
const {createQuickPunchRouter}=require('../routes/quick-punch');
const {createLeaveRouter}=require('../routes/leave');
const {createPayrollRouter,finalizationState}=require('../routes/payroll');
const {createEmployeeRouter}=require('../routes/employee');
const {createSupervisorRouter}=require('../routes/supervisor');
const {installTimecardOverrides}=require('../routes/timecard-overrides');
const {createRecurringSchedulesRouter}=require('../routes/recurring-schedules');
const express=require('express');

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
      GRANT INSERT,UPDATE ON employees,pay_period_approvals,time_entries,leave_entries,time_change_requests,forced_lunch_setting_history,forced_lunch_waiver_requests,forced_lunch_waivers,weekly_hours_cap_history,weekly_cap_extra_hours,settings TO timeclock_app;
      GRANT INSERT ON timeclock_audit_log,time_entry_audit,time_punch_metadata TO timeclock_app;
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO timeclock_app;
      INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap,source)
      VALUES (2,'2026-11-16',40,'synthetic-test') ON CONFLICT(employee_id,effective_date) DO UPDATE SET weekly_hours_cap=40;`);
    await owner.query(read('backend/scripts/recurring-production-preflight.sql'));
    await owner.query(read('backend/scripts/recurring-schedules-migration.sql'));
    await owner.query(`INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,days,clock_in,clock_out,lunch_minutes)
      VALUES(2,1,'active','2026-11-16',ARRAY[1,2,3,4,5]::smallint[],'08:00','17:00',60);
      INSERT INTO forced_lunch_setting_history(employee_id,effective_date,enabled,minutes) VALUES(2,'2026-11-16',true,60);`);
    const appUrl=new URL(url);appUrl.username='timeclock_app';appUrl.password='recurring-test-only';
    // Deliberately misconfigure the client session; generation must establish county time.
    app=new Pool({connectionString:appUrl.toString(),options:'-c timezone=UTC'});
    const first=await processDay(app,2,'2026-11-18');
    assert.equal(first.state,'generated',JSON.stringify(first));
    const punches=await owner.query(`SELECT to_char(clock_in,'HH24:MI') AS ci,to_char(clock_out,'HH24:MI') AS co FROM time_entries WHERE employee_id=2 AND deleted_at IS NULL ORDER BY clock_in`);
    assert.equal(punches.rows[0].ci,'08:00');
    assert.equal(punches.rows.at(-1).co,'17:00');
    assert.equal(punches.rows.length,2);
    // Actual production-like timestamp-without-time-zone, FK and overlap rules.
    assert.equal((await processDay(app,2,'2026-11-18')).reason,'already_processed');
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
    assert.equal((await processDay(app,2,'2026-11-18')).reason,'already_processed');
    assert.deepEqual(await recurringConflictDays(app,2,period),[]);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM time_entry_audit')).rows[0].count,2);
    for(const url of ['/payroll/export-current-period','/payroll/print-timecards'])assert.equal((await output(url)).statusCode,200,'Corrected timecard should be available again');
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
      query:async(sql,args)=>{const result=await c.query(sql,args);if(sql.includes('FOR UPDATE NOWAIT')){notify();await held;}return result;},
      release:()=>c.release()
    };}};
    const generation=processDay(wrapped,2,'2026-11-20');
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
      assert.equal((await processDay(liveApp,2,'2026-11-20')).reason,'concurrent_change_or_timeout');
    }finally{unlock();}
    assert.equal((await generation).state,'generated');
    // Exercise the real leave mutation route while it holds the same
    // employee lock. Generation must defer, not overwrite a pending change.
    let releaseLeave,leaveLocked;
    const waitLeave=new Promise(r=>{releaseLeave=r;}),gotLeave=new Promise(r=>{leaveLocked=r;});
    const leavePool={connect:async()=>{const c=await liveApp.connect();return {
      query:async(sql,args)=>{const result=await c.query(sql,args);if(sql==='SELECT id FROM employees WHERE id=$1 FOR UPDATE'){leaveLocked();await waitLeave;}return result;},
      release:()=>c.release()
    };},query:(...args)=>liveApp.query(...args)};
    const leaveRouter=createLeaveRouter({pool:leavePool,requireUser:noop,audit:async()=>{},canAccessEmployee:async()=>true,getRequestedPayPeriod:async()=>period,userHasAnyPermission:()=>true});
    const leaveRes=makeRes();
    const leaveWrite=route(leaveRouter,'post','/leave')({user:{id:2},body:{employee_id:2,leave_type:'vacation',start_date:'2026-11-23',end_date:'2026-11-23',hours:8}},leaveRes);
    await Promise.race([gotLeave,leaveWrite.then(()=>{throw Error('Leave route exited before lock '+JSON.stringify(leaveRes.body));})]);
    try{assert.equal((await processDay(liveApp,2,'2026-11-23')).reason,'concurrent_change_or_timeout');}
    finally{releaseLeave();}
    await leaveWrite;
    assert.equal(leaveRes.statusCode,201,JSON.stringify(leaveRes.body));
    assert.notEqual((await processDay(liveApp,2,'2026-11-23')).state,'generated');
    await owner.query("INSERT INTO pay_period_approvals(employee_id,pay_period_start,pay_period_end,status,payroll_finalized_at) VALUES(2,'2026-11-16','2026-11-29','payroll_finalized',now())");
    assert.equal((await processDay(app,2,'2026-11-19')).reason,'timecard_locked');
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
      INSERT INTO time_entries(employee_id,clock_in,clock_out,status) VALUES(4,'2026-10-29 08:00','2026-10-29 12:00','closed');`);
    assert.deepEqual(await unresolvedRecurringDays(app,4,past),[]);
    const correctedSignoff=makeRes();await route(er,'post','/submit-timecard')({user:{id:4}},correctedSignoff);
    assert.equal(correctedSignoff.statusCode,200,JSON.stringify(correctedSignoff.body));
    // Leave rescinded after the retry window must become unresolved again.
    await recordReview(app,4,'2026-10-28','skipped','full_day_approved_leave');
    await owner.query("UPDATE leave_entries SET status='voided' WHERE employee_id=4 AND leave_date='2026-10-28'");
    assert.deepEqual(await unresolvedRecurringDays(app,4,past),['2026-10-28']);
    await runRecurringGeneration(app,{enabled:true,log:{warn(){},info(){},error(){}},process:async()=>({state:'review',reason:'test only'})});
    const reopened=await owner.query("SELECT state,reason FROM recurring_generation_reviews WHERE employee_id=4 AND work_date='2026-10-28'");
    assert.deepEqual(reopened.rows,[{state:'review',reason:'outside_automatic_recovery_window'}]);
    console.log('Recurring generation repository-schema integration tests: PASS');
  }finally{if(liveApp)await liveApp.end();if(app)await app.end();await owner.end();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
