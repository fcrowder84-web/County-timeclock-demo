'use strict';
// Run only against a disposable PostgreSQL instance with an empty database.
// The fixture models the columns consumed by the management and preview routes.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const express=require('express');
const {Pool}=require('pg');
const {createRecurringSchedulesRouter}=require('../routes/recurring-schedules');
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
      CREATE TABLE employees(id integer PRIMARY KEY,department_id integer,first_name text,last_name text,active boolean,is_active boolean);
      CREATE TABLE timeclock_audit_log(id serial PRIMARY KEY,actor_employee_id integer,action text,target_type text,target_id text,details jsonb);
      CREATE TABLE pay_period_approvals(employee_id integer,pay_period_start date,pay_period_end date,status text,employee_signed_at timestamptz,supervisor_approved_at timestamptz,payroll_finalized_at timestamptz);
      CREATE TABLE time_entries(id serial PRIMARY KEY,employee_id integer,clock_in timestamptz,clock_out timestamptz,deleted_at timestamptz);
      CREATE TABLE leave_entries(employee_id integer,leave_date date,status text,quarter_hours integer);
      CREATE TABLE time_change_requests(employee_id integer,time_entry_id integer,status text,requested_clock_in timestamptz,requested_clock_out timestamptz);
      CREATE TABLE forced_lunch_waiver_requests(employee_id integer,work_date date,status text);
      CREATE TABLE forced_lunch_setting_history(employee_id integer,effective_date date,enabled boolean,minutes integer);
      CREATE TABLE forced_lunch_waivers(employee_id integer,work_date date,active boolean);
      INSERT INTO employees VALUES (1,10,'Admin','All',true,true),(2,10,'Employee','One',true,true),(3,20,'Employee','Two',true,true),(4,10,'Employee','Inactive',false,false);
      GRANT USAGE ON SCHEMA public TO timeclock_app;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO timeclock_app;
      GRANT SELECT,UPDATE ON employees TO timeclock_app;
      GRANT INSERT ON timeclock_audit_log TO timeclock_app;
      GRANT USAGE,SELECT ON SEQUENCE timeclock_audit_log_id_seq TO timeclock_app;
    `);
    await owner.query(fs.readFileSync(path.join(__dirname,'../scripts/recurring-schedules-migration.sql'),'utf8'));
    // Fixed historical revision for the dry-run; the UI/API intentionally cannot backdate.
    await owner.query(`INSERT INTO recurring_schedule_revisions(employee_id,actor_employee_id,state,effective_date,days,clock_in,clock_out,lunch_minutes)
      VALUES (2,1,'active','2026-12-01',ARRAY[1,2,3,4,5]::smallint[],'08:00','17:00',60)`);
    const appUrl=new URL(url);appUrl.username='timeclock_app';appUrl.password='recurring-test-only';
    appPool=new Pool({connectionString:appUrl.toString(),options:'-c timezone=America/New_York'});
    const admins={global:{id:1,role:'admin',permissions:['app_admin'],app_admin_scope:'all',department_id:10},scoped:{id:1,role:'admin',permissions:['app_admin'],app_admin_scope:'own',department_id:10},regular:{id:2,role:'employee',permissions:['access'],department_id:10}};
    const app=express();app.use(express.json());
    app.use(createRecurringSchedulesRouter({
      pool:appPool,
      requireUser:(req,res,next)=>{req.user=admins[req.headers['x-test-user']];return req.user?next():res.sendStatus(401);},
      requireAnyPermission:key=>(req,res,next)=>userHasPermission(req.user,key)?next():res.sendStatus(403),
      canAccessEmployee:async(user,id)=>{const r=await appPool.query('SELECT department_id FROM employees WHERE id=$1',[id]);return r.rows.length>0&&canManageTeamStructureScope(user,r.rows[0].department_id);}
    }));
    server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
    const base='http://127.0.0.1:'+server.address().port+'/admin/recurring-schedules';
    const call=async(suffix='',user='global',body)=>{const r=await fetch(base+suffix,{headers:{'x-test-user':user,'content-type':'application/json'},...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});return {status:r.status,data:await r.json().catch(()=>null)};};
    assert.equal((await call('','regular')).status,403);
    assert.equal((await call('','unknown')).status,401);
    assert.deepEqual((await call('','scoped')).data.employees.map(x=>x.id).sort(),[1,2]);
    assert.equal((await call('/3/history','scoped')).status,403);
    assert.equal((await call('/3/preview?start=2026-12-01&end=2026-12-01','scoped')).status,403);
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
    // The historical preview is meaningful only if the fixture dates have elapsed.
    if(listed.data.today>'2026-12-25'){
      await owner.query(`INSERT INTO leave_entries VALUES(2,'2026-12-17','approved',32),(2,'2026-12-18','approved',16);
        INSERT INTO time_entries(employee_id,clock_in,clock_out,deleted_at) VALUES(2,'2026-12-21 08:00-05','2026-12-21 17:00-05',now());
        INSERT INTO pay_period_approvals VALUES(2,'2026-12-22','2026-12-22','payroll_finalized',now(),now(),now());`);
      const preview=await call('/2/preview?start=2026-12-16&end=2026-12-25');
      assert.equal(preview.status,200);
      assert.equal(preview.data.read_only,true);
      const byDate=Object.fromEntries(preview.data.days.map(d=>[d.work_date,d]));
      assert.equal(byDate['2026-12-16'].calculated_work_minutes,480);
      assert.equal(byDate['2026-12-17'].reason,'full_day_approved_leave');
      assert.equal(byDate['2026-12-18'].reason,'partial_day_approved_leave');
      assert.equal(byDate['2026-12-21'].reason,'existing_or_voided_entry');
      assert.equal(byDate['2026-12-22'].reason,'timecard_locked');
      assert.equal(byDate['2026-12-24'].reason,'county_holiday');
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM time_entries')).rows[0].n,1);
    }else{
      // Exercise the real SQL now, even before the historical dates elapse.
      const preview=await call('/2/preview?start=2026-12-01&end=2026-12-02');
      assert.equal(preview.status,200);assert.equal(preview.data.read_only,true);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM time_entries')).rows[0].n,0);
    }
    console.log('Recurring schedules PostgreSQL integration tests: PASS');
  }finally{if(server)await new Promise(resolve=>server.close(resolve));if(appPool)await appPool.end();await owner.end();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
