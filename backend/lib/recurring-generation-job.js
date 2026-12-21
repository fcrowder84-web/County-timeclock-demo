'use strict';
const {loadDayPlan}=require('./recurring-generation-context');
const {persistCandidate}=require('./recurring-generation-store');
const {resolvePayPeriod,shiftDate}=require('./pay-period');
const {loadExtraHoursSummary}=require('./timecard-extra-approval');

// Kept off unless explicitly enabled after production-schema validation.
// An hourly retry checks completed county-local days, including after restart.
const LOOKBACK_DAYS=31;
const RETRY_MS=60*60*1000;
const MAX_DAYS_PER_RUN=200;
const MAX_HISTORICAL_RECHECKS=50;
function generationEnabled(env=process.env){return env.RECURRING_GENERATION_ENABLED==='true';}
async function processDay(pool,employeeId,day,{enforceRecoveryWindow=true}={}){
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("SET LOCAL TIME ZONE 'America/New_York'");
    await client.query("SET LOCAL lock_timeout='500ms'");
    await client.query("SET LOCAL statement_timeout='5s'");
    // All payroll mutation routes lock the employee first. Never take
    // countywide table locks. Skip immediately when this employee is busy.
    const employee=(await client.query('SELECT id,active,is_active FROM employees WHERE id=$1 FOR NO KEY UPDATE NOWAIT',[employeeId])).rows[0];
    if(!employee){await client.query('ROLLBACK');return {state:'skipped',reason:'employee_missing'};}
    const asOf=(await client.query('SELECT clock_timestamp() AS as_of')).rows[0].as_of;
    const today=(await client.query("SELECT to_char($1::timestamptz AT TIME ZONE 'America/New_York','YYYY-MM-DD') AS today",[asOf])).rows[0].today;
    if(enforceRecoveryWindow && day<shiftDate(today,-LOOKBACK_DAYS)){
      await client.query('ROLLBACK');return {state:'review',reason:'outside_automatic_recovery_window',work_date:day};
    }
    const plan=await loadDayPlan(client,employee,day,asOf);
    if(plan.state!=='candidate'){await client.query('COMMIT');return plan;}
    const cfg=(await client.query(`SELECT to_char(MAX(CASE WHEN key='pay_period_start_date' THEN value END)::date,'YYYY-MM-DD') AS anchor,
      MAX(CASE WHEN key='pay_period_length_days' THEN value END)::int AS days FROM settings`)).rows[0];
    const period=resolvePayPeriod({anchorDate:cfg.anchor,periodDays:cfg.days,targetDate:day});
    if(period.period_days!==14){await client.query('ROLLBACK');return {...plan,state:'review',reason:'unsupported_pay_period'};}
    const writeToday=(await client.query("SELECT to_char(clock_timestamp() AT TIME ZONE 'America/New_York','YYYY-MM-DD') AS today")).rows[0].today;
    if(enforceRecoveryWindow && day<shiftDate(writeToday,-LOOKBACK_DAYS)){
      await client.query('ROLLBACK');return {...plan,state:'review',reason:'outside_automatic_recovery_window'};
    }
    const result=await persistCandidate(client,{employeeId,plan});
    if(result.state==='generated'){
      // Verify the full existing payroll summary including historical caps
      // before commit. Missing history or calculation errors still roll back.
      const {summary}=await loadExtraHoursSummary(client,employeeId,period);
      // Approved extras may only become valid after several missing shifts
      // are recovered. Persist independently valid hours; supervisor approval,
      // finalization and print/export continue to block invalid extras.
      if(summary.period.cap_extra_invalid)result.reason='generated_pending_cap_extra_review';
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
async function recordReview(pool,id,day,state,reason,{lastAttempt=null}={}){
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='500ms'");
    await client.query("SET LOCAL statement_timeout='5s'");
    await client.query('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE NOWAIT',[id]);
    const disposition=(await client.query('SELECT disposition FROM recurring_generation_days WHERE employee_id=$1 AND work_date=$2::date',[id,day])).rows[0]?.disposition;
    if(disposition){state=disposition==='generated'?'generated':'skipped';reason=disposition==='generated'?'already_processed':'intentionally_suppressed';}
    await client.query(`INSERT INTO recurring_generation_reviews(employee_id,work_date,state,reason)
    VALUES($1,$2::date,$3,$4)
    ON CONFLICT(employee_id,work_date) DO UPDATE SET state=EXCLUDED.state,reason=EXCLUDED.reason,last_attempt_at=now()
    WHERE $5::timestamptz IS NULL OR recurring_generation_reviews.last_attempt_at=$5::timestamptz`,
    [id,day,state,reason,lastAttempt]);
    await client.query('COMMIT');
  }catch(err){await client.query('ROLLBACK').catch(()=>{});throw err;}finally{client.release();}
}
async function boundedRead(pool,sql,args){
  const client=await pool.connect();
  try{
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL lock_timeout='500ms'");
    await client.query("SET LOCAL statement_timeout='5s'");
    const result=await client.query(sql,args);
    await client.query('COMMIT');
    return result;
  }catch(err){await client.query('ROLLBACK').catch(()=>{});throw err;}
  finally{client.release();}
}
async function runRecurringGeneration(pool,{enabled=generationEnabled(),process=processDay,log=console,record=recordReview}={}){
  if(!enabled)return {enabled:false,processed:0};
  // Bound historical discovery per employee, even after years of schedules.
  // A new revision invalidates the cursor; completed chunks advance only when
  // all eligible dates have durable review or ledger records.
  const boundsSql=`WITH bounds AS (
    SELECT (now() AT TIME ZONE 'America/New_York')::date AS today
  ), first_dates AS (
    SELECT employee_id,min(effective_date) AS first_date,max(id) AS revision_id
    FROM recurring_schedule_revisions GROUP BY employee_id
  ), chunks AS (
    SELECT f.*,b.today,GREATEST(f.first_date,COALESCE(c.next_date,f.first_date)) AS chunk_start,
      LEAST(b.today-$1::int-1,GREATEST(f.first_date,COALESCE(c.next_date,f.first_date))+30) AS chunk_end
    FROM first_dates f CROSS JOIN bounds b
    LEFT JOIN recurring_generation_scan_cursor c ON c.employee_id=f.employee_id AND c.revision_id=f.revision_id
    JOIN employees e ON e.id=f.employee_id AND e.active AND e.is_active IS NOT FALSE
  ), old_dates AS (
    SELECT c.employee_id,d.day::date AS day FROM chunks c
    CROSS JOIN LATERAL generate_series(c.chunk_start::timestamp,c.chunk_end::timestamp,interval '1 day') d(day)
  ), eligible_old AS (
    SELECT d.* FROM old_dates d JOIN LATERAL (
      SELECT * FROM recurring_schedule_revisions r WHERE r.employee_id=d.employee_id AND r.effective_date<=d.day
      ORDER BY r.effective_date DESC,r.id DESC LIMIT 1
    ) r ON TRUE WHERE r.state='active' AND (r.end_date IS NULL OR r.end_date>=d.day)
      AND EXTRACT(ISODOW FROM d.day)::smallint=ANY(r.days)
      AND NOT EXISTS(SELECT 1 FROM recurring_employment_gaps gap WHERE gap.employee_id=d.employee_id
        AND gap.start_date<d.day AND (gap.end_date IS NULL OR gap.end_date>d.day))
  )`;
  const {rows}=await boundedRead(pool,boundsSql+`, dates AS (
    SELECT c.employee_id,d.day::date AS day FROM chunks c
    CROSS JOIN LATERAL generate_series(GREATEST(c.first_date,c.today-$1::int)::timestamp,(c.today-1)::timestamp,interval '1 day') d(day)
    UNION SELECT employee_id,day FROM eligible_old
  )
  SELECT d.employee_id,to_char(d.day,'YYYY-MM-DD') AS work_date,(d.day<b.today-$1::int) AS outside_window
  FROM dates d CROSS JOIN bounds b
  JOIN LATERAL (
    SELECT r.* FROM recurring_schedule_revisions r WHERE r.employee_id=d.employee_id AND r.effective_date<=d.day
    ORDER BY r.effective_date DESC,r.id DESC LIMIT 1
  ) r ON TRUE
  LEFT JOIN recurring_generation_reviews q ON q.employee_id=d.employee_id AND q.work_date=d.day
  WHERE r.state='active' AND (r.end_date IS NULL OR r.end_date>=d.day)
    AND EXTRACT(ISODOW FROM d.day)::smallint=ANY(r.days)
    AND NOT EXISTS(SELECT 1 FROM recurring_employment_gaps gap WHERE gap.employee_id=d.employee_id
      AND gap.start_date<d.day AND (gap.end_date IS NULL OR gap.end_date>d.day))
    AND NOT EXISTS (SELECT 1 FROM recurring_generation_days g WHERE g.employee_id=d.employee_id AND g.work_date=d.day)
    AND (d.day>=b.today-$1::int OR q.employee_id IS NULL)
  ORDER BY q.last_attempt_at NULLS FIRST,outside_window,d.day,d.employee_id
  LIMIT $2`,[LOOKBACK_DAYS,MAX_DAYS_PER_RUN]);
  const counts={enabled:true,processed:0,generated:0,review:0,blocked:0,skipped:0,retry:0,errors:0};
  // Revisit old leave/holiday skips using a separate bounded, indexed queue.
  // Touch even unchanged records so no oldest skip can starve later ones.
  // Payroll coverage checks are independent and immediately catch rescissions.
  const old=await boundedRead(pool,`WITH due AS MATERIALIZED (
    SELECT q.* FROM recurring_generation_reviews q
    WHERE q.state='skipped' AND q.reason IN ('full_day_approved_leave','county_holiday')
      AND q.work_date<(now() AT TIME ZONE 'America/New_York')::date-$1::int
      AND q.last_attempt_at<now()-interval '1 hour'
    ORDER BY q.last_attempt_at,q.employee_id,q.work_date LIMIT $2
  )
  SELECT q.employee_id,to_char(q.work_date,'YYYY-MM-DD') work_date,q.reason,q.last_attempt_at::text AS last_attempt,
    (r.id IS NOT NULL AND r.state='active' AND (r.end_date IS NULL OR r.end_date>=q.work_date)
      AND EXTRACT(ISODOW FROM q.work_date)::smallint=ANY(r.days)
      AND COALESCE((SELECT SUM(l.quarter_hours)*15 FROM leave_entries l
        WHERE l.employee_id=q.employee_id AND l.leave_date=q.work_date AND l.status='approved'
        AND (q.reason<>'county_holiday' OR l.leave_type IN ('holiday','holiday_leave','regular_holiday','regular_holiday_leave'))),0)
        <EXTRACT(EPOCH FROM (r.clock_out-r.clock_in))/60-r.lunch_minutes) AS reopened
    FROM due q LEFT JOIN LATERAL (SELECT * FROM recurring_schedule_revisions r WHERE r.employee_id=q.employee_id
      AND r.effective_date<=q.work_date ORDER BY r.effective_date DESC,r.id DESC LIMIT 1) r ON TRUE
`,
    [LOOKBACK_DAYS,MAX_HISTORICAL_RECHECKS]);
  for(const row of old.rows){
    try{await record(pool,row.employee_id,row.work_date,row.reopened?'review':'skipped',
      row.reopened?'outside_automatic_recovery_window':row.reason,{lastAttempt:row.last_attempt});}
    catch(err){counts.errors++;log.error('Historical recurring review not advanced',err);}
  }
  for(const row of rows){
    try{
      const result=row.outside_window?{state:'review',reason:'outside_automatic_recovery_window'}:await process(pool,row.employee_id,row.work_date);
      await record(pool,row.employee_id,row.work_date,result.state,result.reason||result.state);
      counts.processed++;
      if(Object.hasOwn(counts,result.state))counts[result.state]++;
      if(['review','blocked','retry'].includes(result.state))log.warn('Recurring generation held',row.employee_id,row.work_date,result.reason);
    }catch(err){counts.errors++;log.error('Recurring generation failed',row.employee_id,row.work_date,err);
      try{await record(pool,row.employee_id,row.work_date,'error','generation_failed');}catch(recordErr){log.error('Could not persist recurring review',recordErr);}}
  }
  // Bound cursor writes and never advance across a failed/missing review.
  const cursorClient=await pool.connect();
  try{
    await cursorClient.query('BEGIN');
    await cursorClient.query("SET LOCAL lock_timeout='500ms'");
    await cursorClient.query("SET LOCAL statement_timeout='5s'");
    await cursorClient.query(boundsSql+`
      INSERT INTO recurring_generation_scan_cursor(employee_id,revision_id,next_date)
      SELECT c.employee_id,c.revision_id,c.chunk_end+1 FROM chunks c
      WHERE c.chunk_start<=c.chunk_end AND NOT EXISTS (
        SELECT 1 FROM eligible_old d WHERE d.employee_id=c.employee_id
        AND NOT EXISTS (SELECT 1 FROM recurring_generation_days g WHERE g.employee_id=d.employee_id AND g.work_date=d.day)
        AND NOT EXISTS (SELECT 1 FROM recurring_generation_reviews q WHERE q.employee_id=d.employee_id AND q.work_date=d.day)
      )
      ORDER BY c.employee_id
      ON CONFLICT(employee_id) DO UPDATE SET revision_id=EXCLUDED.revision_id,
        next_date=CASE WHEN recurring_generation_scan_cursor.revision_id=EXCLUDED.revision_id
        THEN GREATEST(recurring_generation_scan_cursor.next_date,EXCLUDED.next_date) ELSE EXCLUDED.next_date END
      WHERE recurring_generation_scan_cursor.revision_id<=EXCLUDED.revision_id
    `,[LOOKBACK_DAYS]);
    await cursorClient.query('COMMIT');
  }catch(err){await cursorClient.query('ROLLBACK').catch(()=>{});counts.errors++;log.error('Recurring scan cursor not advanced',err);}
  finally{cursorClient.release();}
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
module.exports={generationEnabled,processDay,runRecurringGeneration,startRecurringGeneration,LOOKBACK_DAYS,MAX_DAYS_PER_RUN,recordReview};
