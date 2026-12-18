'use strict';
// Run only against a disposable PostgreSQL instance with an empty database.
// The fixture models the columns consumed by the management and preview routes.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const express=require('express');
const {Pool}=require('pg');
const {createRecurringSchedulesRouter}=require('../routes/recurring-schedules');
const {persistCandidate,findGeneration}=require('../lib/recurring-generation-store');
const {processDay,recordReview,runRecurringGeneration}=require('../lib/recurring-generation-job');
const {recurringConflictDays}=require('../lib/recurring-generation-conflicts');
const {replaceDayPunchSequence}=require('../lib/punch-sequence');
const {canManageTeamStructureScope}=require('../lib/team-scope');
const {userHasPermission}=require('../lib/permissions');

async function main(){
  const url=process.env.RECURRING_TEST_DATABASE_URL;
  if(!url)throw new Error('Disposable RECURRING_TEST_DATABASE_URL required');
  const parsed=new URL(url);
  if(parsed.hostname!=='127.0.0.1'||parsed.pathname!=='/recurring_test')throw new Error('Refusing non-test database');
  const owner=new Pool({connectionString:url,options:'-c timezone=America/New_York'});
  let appPool,server;
  try{
    await owner.query(`
      CREATE ROLE timeclock_app LOGIN PASSWORD 'recurring-test-only';
      CREATE TABLE employees(id serial PRIMARY KEY,department_id integer,first_name text,last_name text,active boolean,is_active boolean);
      ALTER TABLE employees ADD COLUMN weekly_hours_cap numeric, ADD COLUMN access_removed_at timestamptz;
      CREATE TABLE department_heads(id serial PRIMARY KEY,employee_id integer,department_id integer,active boolean);
      CREATE TABLE supervisor_employee_assignments(id bigserial PRIMARY KEY,employee_id integer,supervisor_employee_id integer,department_id integer,active boolean,ended_at timestamptz);
      CREATE TABLE timeclock_audit_log(id serial PRIMARY KEY,actor_employee_id integer,action text,target_type text,target_id text,details jsonb);
      CREATE TABLE pay_period_approvals(id serial PRIMARY KEY,employee_id integer,pay_period_start date,pay_period_end date,status text,employee_signed_at timestamptz,supervisor_approved_at timestamptz,payroll_finalized_at timestamptz);
      CREATE TABLE time_entries(id serial PRIMARY KEY,employee_id integer,clock_in timestamp,clock_out timestamp,deleted_at timestamptz,notes text,status text,deleted_by_employee_id integer,deletion_reason text);
      CREATE TABLE time_entry_audit(id serial PRIMARY KEY,time_entry_id integer,changed_by_employee_id integer,old_clock_in timestamp,old_clock_out timestamp,new_clock_in timestamp,new_clock_out timestamp,reason text);
      CREATE TABLE leave_entries(id serial PRIMARY KEY,employee_id integer,leave_date date,status text,quarter_hours integer,leave_type text DEFAULT 'vacation');
      CREATE TABLE time_change_requests(id serial PRIMARY KEY,employee_id integer,time_entry_id integer,status text,requested_clock_in timestamp,requested_clock_out timestamp);
      CREATE TABLE forced_lunch_waiver_requests(id serial PRIMARY KEY,employee_id integer,work_date date,status text);
      CREATE TABLE forced_lunch_setting_history(id serial PRIMARY KEY,employee_id integer,effective_date date,enabled boolean,minutes integer);
      CREATE TABLE forced_lunch_waivers(id serial PRIMARY KEY,employee_id integer,work_date date,active boolean);
      INSERT INTO employees(id,department_id,first_name,last_name,active,is_active) VALUES (1,10,'Admin','All',true,true),(2,10,'Employee','One',true,true),(3,20,'Employee','Two',true,true),(4,10,'Employee','Inactive',false,false);
      CREATE TABLE weekly_hours_cap_history(id serial PRIMARY KEY,employee_id integer,effective_date date,weekly_hours_cap numeric);
      CREATE TABLE weekly_cap_extra_hours(employee_id integer,pay_period_start date,week_number integer,extra_hours numeric);
      CREATE TABLE settings(key text,value text);
      INSERT INTO settings VALUES ('pay_period_start_date','2026-11-16'),('pay_period_length_days','14');
      INSERT INTO weekly_hours_cap_history(employee_id,effective_date,weekly_hours_cap) VALUES (2,'2026-11-16',40);
      CREATE TABLE departments(id serial PRIMARY KEY);
      CREATE TABLE portal_directory_sync_log(id serial PRIMARY KEY);
      CREATE TABLE time_punch_metadata(id serial PRIMARY KEY);
      CREATE TABLE weekly_cap_extra_hours_audit(id bigserial PRIMARY KEY);
      CREATE TABLE correction_requests(id serial PRIMARY KEY);
      GRANT USAGE ON SCHEMA public TO timeclock_app;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO timeclock_app;
      GRANT UPDATE ON employees,department_heads,supervisor_employee_assignments,pay_period_approvals,time_entries,time_change_requests,leave_entries,forced_lunch_setting_history,forced_lunch_waiver_requests,forced_lunch_waivers,weekly_hours_cap_history,weekly_cap_extra_hours,settings,departments,portal_directory_sync_log TO timeclock_app;
      GRANT INSERT ON employees,department_heads,supervisor_employee_assignments,pay_period_approvals,time_entries,time_change_requests,leave_entries,forced_lunch_setting_history,forced_lunch_waiver_requests,forced_lunch_waivers,weekly_hours_cap_history,weekly_cap_extra_hours,settings,departments,portal_directory_sync_log,timeclock_audit_log,time_entry_audit,time_punch_metadata,weekly_cap_extra_hours_audit,correction_requests TO timeclock_app;
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO timeclock_app;
    `);
    await owner.query(fs.readFileSync(path.join(__dirname,'../scripts/recurring-schedules-migration.sql'),'utf8'));
    // Fixed historical revision for the dry-run; the UI/API intentionally cannot backdate.
    await owner.query(`INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,days,clock_in,clock_out,lunch_minutes)
      VALUES (2,1,'active','2026-11-01',ARRAY[1,2,3,4,5]::smallint[],'08:00','17:00',60)`);
    const appUrl=new URL(url);appUrl.username='timeclock_app';appUrl.password='recurring-test-only';
    appPool=new Pool({connectionString:appUrl.toString(),options:'-c timezone=America/New_York'});
    const admins={global:{id:1,role:'admin',permissions:['app_admin'],app_admin_scope:'all',department_id:10},scoped:{id:1,role:'admin',permissions:['app_admin'],app_admin_scope:'own',department_id:10},regular:{id:2,role:'employee',permissions:['access'],department_id:10}};
    const app=express();app.use(express.json());
    app.use(createRecurringSchedulesRouter({
      pool:appPool,
      requireUser:(req,res,next)=>{req.user=admins[req.headers['x-test-user']];return req.user?next():res.sendStatus(401);},
      requireAnyPermission:key=>(req,res,next)=>userHasPermission(req.user,key)?next():res.sendStatus(403),
      canAccessEmployee:async(user,id,_permissions,db=appPool)=>{const r=await db.query('SELECT department_id FROM employees WHERE id=$1',[id]);return r.rows.length>0&&canManageTeamStructureScope(user,r.rows[0].department_id);}
    }));
    server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
    const base='http://127.0.0.1:'+server.address().port+'/admin/recurring-schedules';
    const call=async(suffix='',user='global',body)=>{const r=await fetch(base+suffix,{headers:{'x-test-user':user,'content-type':'application/json'},...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});return {status:r.status,data:await r.json().catch(()=>null)};};
    assert.equal((await call('','regular')).status,403);
    assert.equal((await call('','unknown')).status,401);
    assert.deepEqual((await call('','scoped')).data.employees.map(x=>x.id).sort(),[1,2]);
    assert.equal((await call('/3/history','scoped')).status,403);
    assert.equal((await call('/3/preview?start=2026-12-01&end=2026-12-01','scoped')).status,403);
    const emptyQueue=await call('/2/review?start=2026-11-02&end=2026-11-02');
    assert.equal(emptyQueue.status,200);
    assert(emptyQueue.data.some(r=>r.reason==='missing_or_unverified_coverage'&&r.first_attempt_at===null),'Disabled generation must still surface recent missing coverage');
    const listed=await call();
    assert.equal(listed.status,200);
    const future=new Date(listed.data.today+'T00:00:00Z');future.setUTCDate(future.getUTCDate()+1);
    const payload={expected_revision_id:null,state:'active',effective_date:future.toISOString().slice(0,10),end_date:null,days:[1,2,3,4,5],clock_in:'08:00',clock_out:'17:00',lunch_minutes:60};
    assert.equal((await call('/3','scoped',payload)).status,403);
    assert.equal((await call('/4','global',payload)).status,409);
    const created=await call('/3','global',payload);assert.equal(created.status,201);
    const changed={...payload,expected_revision_id:created.data.id,state:'suspended'};
    const concurrent=await Promise.all([call('/3','global',changed),call('/3','global',changed)]);
    assert.deepEqual(concurrent.map(x=>x.status).sort(),[201,409]);
    const history=await call('/3/history');assert.equal(history.data.length,2);
    const removed=await call('/3','global',{...payload,expected_revision_id:history.data[0].id,state:'removed'});assert.equal(removed.status,201);
    assert.equal((await call('/3/history')).data.length,3);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM timeclock_audit_log WHERE target_id='3'")).rows[0].n,3);
    await assert.rejects(appPool.query("DELETE FROM recurring_schedule_revisions WHERE employee_id=3"),e=>e.code==='42501');
    await assert.rejects(appPool.query("UPDATE recurring_schedule_revisions SET state='active' WHERE employee_id=3"),e=>e.code==='42501');
    // Audit failure must roll back the schedule revision.
    await owner.query('REVOKE INSERT ON timeclock_audit_log FROM timeclock_app');
    const auditFailure=await call('/3','global',{...payload,expected_revision_id:removed.data.id});
    assert.equal(auditFailure.status,500);
    assert.equal((await call('/3/history')).data.length,3);
    await owner.query('GRANT INSERT ON timeclock_audit_log TO timeclock_app');

    // Completed dates from the known 2026 county holiday calendar.
    await owner.query(`INSERT INTO leave_entries(employee_id,leave_date,status,quarter_hours) VALUES(2,'2026-11-24','approved',32),(2,'2026-11-25','approved',16);
      INSERT INTO time_entries(employee_id,clock_in,clock_out,deleted_at) VALUES(2,'2026-11-30 08:00-05','2026-11-30 17:00-05',now());
      INSERT INTO pay_period_approvals(employee_id,pay_period_start,pay_period_end,status,employee_signed_at,supervisor_approved_at,payroll_finalized_at) VALUES(2,'2026-12-01','2026-12-01','payroll_finalized',now(),now(),now());`);
    const preview=await call('/2/preview?start=2026-11-23&end=2026-12-01');
    assert.equal(preview.status,200);
    assert.equal(preview.data.read_only,true);
    const byDate=Object.fromEntries(preview.data.days.map(d=>[d.work_date,d]));
    assert.equal(byDate['2026-11-23'].calculated_work_minutes,480);
    assert.equal(byDate['2026-11-24'].reason,'full_day_approved_leave');
    assert.equal(byDate['2026-11-25'].reason,'partial_day_approved_leave');
    assert.equal(byDate['2026-11-26'].reason,'holiday_credit_needs_review');
    assert.equal(byDate['2026-11-30'].reason,'existing_or_voided_entry');
    assert.equal(byDate['2026-12-01'].reason,'timecard_locked');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM time_entries')).rows[0].n,1);
    // Isolated persistence test. No HTTP endpoint or scheduler calls this
    // helper. The production mutation-lock protocol is not complete yet.
    const generate=async(plan)=>{
      const c=await appPool.connect();
      try{
        await c.query('BEGIN');
        await c.query('SELECT id FROM employees WHERE id=2 FOR NO KEY UPDATE');
        const result=await persistCandidate(c,{employeeId:2,plan});
        await c.query('COMMIT');
        return result;
      }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
    };
    const candidate=byDate['2026-11-23'];
    const duplicate=await Promise.all([generate(candidate),generate(candidate)]);
    assert.deepEqual(duplicate.map(x=>x.state).sort(),['generated','skipped']);
    const recorded=await findGeneration(appPool,2,'2026-11-23');
    assert.equal(recorded.entry_ids.length,2);
    const generated=await owner.query('SELECT notes,status FROM time_entries WHERE id=ANY($1::int[])',[recorded.entry_ids]);
    assert(generated.rows.every(r=>r.status==='closed'&&r.notes.startsWith('SYSTEM-GENERATED SCHEDULED TIME')));
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM timeclock_audit_log WHERE action='recurring_time_generated'")).rows[0].n,1);
    // Physical deletion here is a stronger simulation than soft deletion:
    // the durable mapping must remain and prevent recreation either way.
    await owner.query('DELETE FROM time_entries WHERE id=ANY($1::int[])',[recorded.entry_ids]);
    assert.equal((await generate(candidate)).reason,'already_processed');
    const after=await call('/2/preview?start=2026-11-23&end=2026-11-23');
    assert.equal(after.data.days[0].reason,'already_processed');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM time_entries')).rows[0].n,1);
    // Verify provenance itself cannot be removed through the app role.
    await assert.rejects(appPool.query('DELETE FROM recurring_generation_days'),e=>e.code==='42501');
    await assert.rejects(appPool.query('DELETE FROM recurring_generation_entries'),e=>e.code==='42501');
    // A failure anywhere after reservation must roll back both the day and its entries.
    const rollbackPreview=await call('/2/preview?start=2026-11-20&end=2026-11-20');
    const rollbackPlan=rollbackPreview.data.days[0];assert.equal(rollbackPlan.state,'candidate');
    await owner.query('REVOKE INSERT ON timeclock_audit_log FROM timeclock_app');
    await assert.rejects(generate(rollbackPlan),e=>e.code==='42501');
    assert.equal(await findGeneration(appPool,2,'2026-11-20'),null);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM time_entries')).rows[0].n,1);
    await owner.query('GRANT INSERT ON timeclock_audit_log TO timeclock_app');
    // Exercise the actual job's final revalidation and transaction locks.
    const blocker=await owner.connect();
    try{
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM employees WHERE id=2 FOR NO KEY UPDATE');
      await blocker.query("SELECT * FROM leave_entries WHERE employee_id=2 FOR UPDATE");
      assert.equal((await processDay(appPool,2,'2026-11-19',{enforceRecoveryWindow:false})).reason,'concurrent_change_or_timeout');
      assert.equal(await findGeneration(appPool,2,'2026-11-19'),null);
    }finally{await blocker.query('ROLLBACK');blocker.release();}
    assert.equal((await processDay(appPool,2,'2026-11-19',{enforceRecoveryWindow:false})).state,'generated');
    const jobRecord=await findGeneration(appPool,2,'2026-11-19');
    assert.equal(jobRecord.entry_ids.length,2);
    assert.equal((await processDay(appPool,2,'2026-11-19',{enforceRecoveryWindow:false})).reason,'already_processed');
    const period={pay_period_start:'2026-11-16',pay_period_end:'2026-11-29'};
    assert.deepEqual(await recurringConflictDays(appPool,2,period),[]);
    await owner.query("INSERT INTO leave_entries(employee_id,leave_date,status,quarter_hours) VALUES(2,'2026-11-19','approved',32)");
    assert.deepEqual(await recurringConflictDays(appPool,2,period),['2026-11-19']);
    const correction=await appPool.connect();
    try {
      await correction.query('BEGIN');
      const edited=await replaceDayPunchSequence({client:correction,employeeId:2,workDate:'2026-11-19',punches:[],actorEmployeeId:1,reason:'Remove scheduled day after approved leave'});
      assert.equal(edited.punch_count,0);
      await correction.query('COMMIT');
    }catch(e){await correction.query('ROLLBACK');throw e;}finally{correction.release();}
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM time_entry_audit WHERE reason='Remove scheduled day after approved leave'")).rows[0].n,2);
    assert.deepEqual(await recurringConflictDays(appPool,2,period),[]);
    assert.equal((await processDay(appPool,2,'2026-11-19',{enforceRecoveryWindow:false})).reason,'already_processed');
    assert.equal((await processDay(appPool,2,'2026-11-24',{enforceRecoveryWindow:false})).reason,'full_day_approved_leave');
    assert.equal((await processDay(appPool,2,'2026-12-01',{enforceRecoveryWindow:false})).reason,'timecard_locked');
    // The normal cap-history calculation is a mandatory final check.
    assert.equal((await processDay(appPool,2,'2026-11-13',{enforceRecoveryWindow:false})).reason,'payroll_calculation_needs_review');
    assert.equal(await findGeneration(appPool,2,'2026-11-13'),null);
    // Date suppression is explicit, permanent, scoped, and cannot touch generated rows.
    assert.equal((await call('/3/suppress','scoped',{work_date:'2026-11-18',reason:'Not working'})).status,403);
    assert.equal((await call('/2/suppress','global',{work_date:'2026-11-18',reason:''})).status,400);
    assert.equal((await call('/2/suppress','global',{work_date:'2026-11-21',reason:'Weekend'})).status,409);
    assert.equal((await call('/2/suppress','global',{work_date:'2026-12-01',reason:'Locked'})).status,409);
    assert.equal((await call('/2/suppress','global',{work_date:'2026-11-19',reason:'Already generated'})).status,409);
    const suppression=await call('/2/suppress','global',{work_date:'2026-11-18',reason:'Authorized one-day exception'});
    assert.equal(suppression.status,201);
    assert.equal((await processDay(appPool,2,'2026-11-18',{enforceRecoveryWindow:false})).reason,'intentionally_suppressed');
    assert.equal((await call('/2/suppress','global',{work_date:'2026-11-18',reason:'Repeat'})).status,409);
    assert.equal((await findGeneration(appPool,2,'2026-11-18')).entry_ids.length,0);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM timeclock_audit_log WHERE action='recurring_generation_suppressed'")).rows[0].n,1);
    assert.equal((await call('/2/preview?start=2026-11-18&end=2026-11-18')).data.days[0].reason,'intentionally_suppressed');
    await recordReview(appPool,2,'2026-11-17','blocked','pending_leave');
    await recordReview(appPool,2,'2026-11-17','review','outside_automatic_recovery_window');
    const queue=await call('/2/review');
    assert.equal(queue.status,200);
    assert(queue.data.some(r=>r.work_date==='2026-11-17'&&r.reason==='outside_automatic_recovery_window'));
    assert(queue.data.some(r=>r.work_date==='2026-11-23'&&r.reason==='coverage_changed'),'Voided generated day is unresolved');
    assert.equal((await call('/2/review','regular')).status,403);
    await recordReview(appPool,2,'2026-11-18','review','outside_automatic_recovery_window');
    assert(!(await call('/2/review')).data.some(r=>r.work_date==='2026-11-18'),'Suppressed dates must not remain unresolved');
    // Exercise the real discovery SQL, not just a mocked job runner.
    // The fixture's effective dates predate the 31-day window on current CI.
    const discovered=[];
    const batch=await runRecurringGeneration(appPool,{
      enabled:true,log:{warn(){},info(){},error(){}},
      process:async(_db,id,day)=>{discovered.push([id,day]);return {state:'review',reason:'synthetic_discovery_only'};}
    });
    assert.equal(batch.errors,0);
    assert(batch.processed>0);
    assert(!(await call('/2/review')).data.some(r=>r.work_date==='2026-11-18'));
    const queued=await call('/2/review');
    assert(queued.data.some(r=>r.reason==='outside_automatic_recovery_window'));
    // A removed generated day stays on the queue until corrected or
    // explicitly acknowledged against the exact current facts. A new partial
    // leave record invalidates the acknowledgement without permitting regen.
    const coverage=await call('/2/coverage?work_date=2026-11-23');
    assert.equal(coverage.status,200);
    assert.equal(coverage.data.worked_minutes,0);
    assert.equal(coverage.data.needs_review,true);
    const accepted=await call('/2/acknowledge','global',{work_date:'2026-11-23',reason:'Authorized unpaid day',facts_token:coverage.data.facts_token});
    assert.equal(accepted.status,201,JSON.stringify(accepted.data));
    assert(!(await call('/2/review')).data.some(r=>r.work_date==='2026-11-23'));
    await owner.query("INSERT INTO leave_entries(employee_id,leave_date,status,quarter_hours) VALUES(2,'2026-11-23','approved',8)");
    assert((await call('/2/review')).data.some(r=>r.work_date==='2026-11-23'));
    assert.equal((await processDay(appPool,2,'2026-11-23',{enforceRecoveryWindow:false})).reason,'already_processed');
    // Save future changes out of effective-date order and ensure both appear.
    const laterDate=new Date(future);laterDate.setUTCDate(laterDate.getUTCDate()+3);
    const later=await call('/3','global',{...payload,expected_revision_id:removed.data.id,effective_date:laterDate.toISOString().slice(0,10)});
    assert.equal(later.status,201);
    const earlier=await call('/3','global',{...payload,expected_revision_id:later.data.id,state:'suspended'});
    assert.equal(earlier.status,201);
    const timeline=await call();
    assert.equal(timeline.data.latest_revision_ids[3],earlier.data.id);
    const pending=timeline.data.revisions.filter(r=>r.employee_id===3&&r.timeline==='pending');
    assert.deepEqual(pending.map(r=>r.id),[earlier.data.id,later.data.id]);
    // Discover an inactive employee's old, never-attempted scheduled dates
    // through bounded read-only pages; no worker or preexisting queue rows.
    await owner.query(`INSERT INTO employees(id,department_id,first_name,last_name,active,is_active,access_removed_at)
      VALUES(90,20,'Historical','Employee',false,false,'2026-02-10T12:00:00-05:00');
      INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,end_date,days,clock_in,clock_out,lunch_minutes)
      VALUES(90,1,'active','2026-01-01','2026-02-10',ARRAY[1,2,3,4,5]::smallint[],'08:00','16:00',0);`);
    assert((await call()).data.employees.some(e=>e.id===90&&!e.active),'Inactive scheduled employee must remain selectable');
    assert.equal((await call('/90/review?history=1','scoped')).status,403);
    assert.equal((await call('/90/review?history=1&before=2026-02-30')).status,400);
    const historyPage=await call('/90/review?history=1');
    assert.equal(historyPage.status,200,JSON.stringify(historyPage.data));
    assert.deepEqual(historyPage.data.range,{start:'2026-01-11',end:'2026-02-10'});
    assert.equal(historyPage.data.next_before,'2026-01-11');
    assert(historyPage.data.rows.some(r=>r.work_date==='2026-02-09'&&r.first_attempt_at===null));
    const olderPage=await call('/90/review?history=1&before='+historyPage.data.next_before);
    assert.equal(olderPage.status,200,JSON.stringify(olderPage.data));
    assert.deepEqual(olderPage.data.range,{start:'2026-01-01',end:'2026-01-10'});
    assert.equal(olderPage.data.next_before,null);
    assert(olderPage.data.rows.some(r=>r.work_date==='2026-01-02'&&r.first_attempt_at===null));
    assert(!(new Set(historyPage.data.rows.map(r=>r.work_date))).has(olderPage.data.rows[0].work_date));
    const exactHistory=await call('/90/review?start=2026-01-02&end=2026-01-02');
    assert.deepEqual(exactHistory.data.map(r=>r.work_date),['2026-01-02']);
    assert.equal((await owner.query('SELECT count(*)::int n FROM recurring_generation_reviews WHERE employee_id=90')).rows[0].n,0);
    assert.equal((await owner.query('SELECT count(*)::int n FROM time_entries WHERE employee_id=90')).rows[0].n,0);
    console.log('Recurring schedules PostgreSQL integration tests: PASS');
  }finally{if(server)await new Promise(resolve=>server.close(resolve));if(appPool)await appPool.end();await owner.end();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
