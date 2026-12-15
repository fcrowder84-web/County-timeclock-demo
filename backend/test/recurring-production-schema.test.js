'use strict';
// Uses the repository's structure-only schema plus relevant subsequent
// migrations, not production records. The CI service is disposable.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {Pool}=require('pg');
const {processDay}=require('../lib/recurring-generation-job');
const {findGeneration}=require('../lib/recurring-generation-store');
const {recurringConflictDays}=require('../lib/recurring-generation-conflicts');
const {replaceDayPunchSequence}=require('../lib/punch-sequence');

async function main(){
  const url=new URL(process.env.RECURRING_TEST_DATABASE_URL||'');
  if(url.hostname!=='127.0.0.1'||url.pathname!=='/recurring_test')throw Error('Disposable recurring_test database required');
  const owner=new Pool({connectionString:url.toString(),options:'-c timezone=America/New_York'});
  let app;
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
      INSERT INTO employees(id,first_name,last_name,department_id) VALUES(1,'Test','Admin',10),(2,'Test','Official',10);
      INSERT INTO settings(key,value) VALUES('pay_period_start_date','2026-11-16'),('pay_period_length_days','14');`);
    for(const file of ['012_pending_punch_placeholders.sql','013_forced_lunch.sql','014_forced_lunch_setting_history.sql','018_weekly_hours_cap.sql','019_payroll_entry_invariants.sql','020_weekly_hours_cap_history.sql','021_calendar_day_punch_state.sql','20261103_weekly_cap_extra_hours_supervisor_override.sql']){
      await owner.query(read('migrations/'+file));
    }
    await owner.query(`GRANT USAGE ON SCHEMA public TO timeclock_app;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO timeclock_app;
      GRANT INSERT,UPDATE ON employees,pay_period_approvals,time_entries,leave_entries,time_change_requests,forced_lunch_setting_history,forced_lunch_waiver_requests,forced_lunch_waivers,weekly_hours_cap_history,weekly_cap_extra_hours,settings TO timeclock_app;
      GRANT INSERT ON timeclock_audit_log,time_entry_audit TO timeclock_app;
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
    await owner.query(`INSERT INTO leave_entries(employee_id,leave_date,leave_type,quarter_hours,status,created_by_employee_id) VALUES(2,'2026-11-18','vacation',32,'approved',1)`);
    assert.deepEqual(await recurringConflictDays(app,2,period),['2026-11-18']);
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
    await owner.query("INSERT INTO pay_period_approvals(employee_id,pay_period_start,pay_period_end,status,payroll_finalized_at) VALUES(2,'2026-11-16','2026-11-29','payroll_finalized',now())");
    assert.equal((await processDay(app,2,'2026-11-19')).reason,'timecard_locked');
    console.log('Recurring generation repository-schema integration tests: PASS');
  }finally{if(app)await app.end();await owner.end();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
