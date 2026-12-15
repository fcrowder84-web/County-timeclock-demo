'use strict';
const {loadDayPlan}=require('./recurring-generation-context');
const {persistCandidate}=require('./recurring-generation-store');
const {resolvePayPeriod,shiftDate}=require('./pay-period');
const {loadExtraHoursSummary}=require('./timecard-extra-approval');

// Kept off unless explicitly enabled after production-schema validation.
// An hourly retry checks completed county-local days, including after restart.
const LOOKBACK_DAYS=31;
const RETRY_MS=60*60*1000;
function generationEnabled(env=process.env){return env.RECURRING_GENERATION_ENABLED==='true';}
async function processDay(pool,employeeId,day){
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("SET LOCAL TIME ZONE 'America/New_York'");
    await client.query("SET LOCAL lock_timeout='500ms'");
    await client.query("SET LOCAL statement_timeout='5s'");
    // Many existing writers take employee locks, but some old paths lock only
    // entries/approvals. During the short final recheck, refuse to proceed if
    // any relevant table is being mutated or row-locked by another transaction.
    // Plain read-only payroll queries are not blocked by EXCLUSIVE mode.
    await client.query(`LOCK TABLE employees, pay_period_approvals, time_entries,
      leave_entries, time_change_requests, forced_lunch_setting_history,
      forced_lunch_waiver_requests, forced_lunch_waivers, weekly_hours_cap_history,
      weekly_cap_extra_hours, settings IN EXCLUSIVE MODE NOWAIT`);
    const employee=(await client.query('SELECT id,active,is_active FROM employees WHERE id=$1 FOR UPDATE NOWAIT',[employeeId])).rows[0];
    if(!employee){await client.query('ROLLBACK');return {state:'skipped',reason:'employee_missing'};}
    const asOf=(await client.query('SELECT clock_timestamp() AS as_of')).rows[0].as_of;
    const plan=await loadDayPlan(client,employee,day,asOf);
    if(plan.state!=='candidate'){await client.query('COMMIT');return plan;}
    const cfg=(await client.query(`SELECT to_char(MAX(CASE WHEN key='pay_period_start_date' THEN value END)::date,'YYYY-MM-DD') AS anchor,
      MAX(CASE WHEN key='pay_period_length_days' THEN value END)::int AS days FROM settings`)).rows[0];
    const period=resolvePayPeriod({anchorDate:cfg.anchor,periodDays:cfg.days,targetDate:day});
    if(period.period_days!==14){await client.query('ROLLBACK');return {...plan,state:'review',reason:'unsupported_pay_period'};}
    const result=await persistCandidate(client,{employeeId,plan});
    if(result.state==='generated'){
      // Verify the full existing payroll summary including historical caps
      // before the transaction can commit. Missing history, invalid extras
      // or unexpected calculation errors must not produce payroll records.
      const {summary}=await loadExtraHoursSummary(client,employeeId,period);
      if(summary.period.cap_extra_invalid){
        await client.query('ROLLBACK');return {...plan,state:'review',reason:'invalid_cap_extra'};
      }
    }
    await client.query('COMMIT');
    return {...result,work_date:day};
  }catch(err){
    await client.query('ROLLBACK').catch(()=>{});
    if(['55P03','40P01','40001','57014'].includes(err.code))return {state:'retry',reason:'concurrent_change_or_timeout',work_date:day};
    if(err.statusCode===409)return {state:'review',reason:'payroll_calculation_needs_review',work_date:day};
    throw err;
  }finally{client.release();}
}
async function runRecurringGeneration(pool,{enabled=generationEnabled(),process=processDay,log=console}={}){
  if(!enabled)return {enabled:false,processed:0};
  const {rows}=await pool.query(`WITH bounds AS (
    SELECT (now() AT TIME ZONE 'America/New_York')::date AS today
  )
  SELECT DISTINCT e.id AS employee_id,to_char(d.day,'YYYY-MM-DD') AS work_date
  FROM employees e
  JOIN recurring_schedule_revisions r ON r.employee_id=e.id
  CROSS JOIN bounds b
  CROSS JOIN LATERAL generate_series(
    GREATEST(r.effective_date,b.today-$1::int)::timestamp,
    (b.today-1)::timestamp,interval '1 day') d(day)
  WHERE e.active=TRUE AND e.is_active IS NOT FALSE AND r.state='active'
    AND (r.end_date IS NULL OR r.end_date>=d.day::date)
    AND EXTRACT(ISODOW FROM d.day)::smallint=ANY(r.days)
    AND NOT EXISTS (SELECT 1 FROM recurring_generation_days g WHERE g.employee_id=e.id AND g.work_date=d.day::date)
  ORDER BY work_date,employee_id`,[LOOKBACK_DAYS]);
  const counts={enabled:true,processed:0,generated:0,review:0,blocked:0,skipped:0,retry:0,errors:0};
  for(const row of rows){
    try{
      const result=await process(pool,row.employee_id,row.work_date);
      counts.processed++;
      if(Object.hasOwn(counts,result.state))counts[result.state]++;
      if(['review','blocked','retry'].includes(result.state))log.warn('Recurring generation held',row.employee_id,row.work_date,result.reason);
    }catch(err){counts.errors++;log.error('Recurring generation failed',row.employee_id,row.work_date,err);}
  }
  log.info('Recurring generation run complete',counts);
  return counts;
}
function startRecurringGeneration(pool,{enabled=generationEnabled(),log=console}={}){
  if(!enabled)return ()=>{};
  let running=false,stopped=false;
  const tick=async()=>{
    if(stopped||running)return;
    running=true;
    try{await runRecurringGeneration(pool,{enabled:true,log});}
    catch(err){log.error('Recurring generation job failed',err);}
    finally{running=false;}
  };
  // Retry hourly, so failed or interrupted nightly processing can catch up.
  const startup=setTimeout(tick,30000);startup.unref();
  const timer=setInterval(tick,RETRY_MS);timer.unref();
  return ()=>{stopped=true;clearTimeout(startup);clearInterval(timer);};
}
module.exports={generationEnabled,processDay,runRecurringGeneration,startRecurringGeneration,LOOKBACK_DAYS};
