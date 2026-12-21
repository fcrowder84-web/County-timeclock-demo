'use strict';
const {findFixedHoliday,loadHolidayFacts,getHolidayCalendar,holidayYear}=require('./holiday-calendar');
const {summarizeTimecard}=require('./timecard-summary');
const {unresolvedPunchSQL,punchTouchesDatesSQL}=require('./punch-timestamps');

// Use the same eligibility filter in bulk payroll and date coverage. A
// deactivated employee's earned/uncertain days remain visible. If no removal
// date was recorded, hold completed days for explicit staff review.
const COUNTY_TODAY="(clock_timestamp() AT TIME ZONE 'America/New_York')::date";
function employedOn(e,day){
  return `(((${e}.active=TRUE AND ${e}.is_active IS NOT FALSE) OR
    ${day}<=COALESCE((${e}.access_removed_at AT TIME ZONE 'America/New_York')::date,${COUNTY_TODAY}))
    AND NOT EXISTS(SELECT 1 FROM recurring_employment_gaps gap
      WHERE gap.employee_id=${e}.id AND gap.start_date<${day}
      AND (gap.end_date IS NULL OR gap.end_date>${day})))`;
}
function recurringRosterPredicate(e='e'){
  return `EXISTS (SELECT 1 FROM recurring_schedule_revisions sr WHERE sr.employee_id=${e}.id AND sr.effective_date<=$2::date) AND EXISTS (SELECT 1 FROM generate_series($1::date::timestamp,$2::date::timestamp,interval '1 day') rd(day)
    JOIN LATERAL (SELECT r.* FROM recurring_schedule_revisions r WHERE r.employee_id=${e}.id
      AND r.effective_date<=rd.day::date ORDER BY r.effective_date DESC,r.id DESC LIMIT 1) r ON TRUE
    WHERE r.state='active' AND (r.end_date IS NULL OR r.end_date>=rd.day::date)
      AND EXTRACT(ISODOW FROM rd.day)::smallint=ANY(r.days) AND ${employedOn(e,'rd.day::date')})`;
}
async function conflictsByEmployee(db,ids,period){
  if(!ids.length)return new Map();
  const r=await db.query(`WITH generated AS (
    SELECT te.employee_id,te.id,te.clock_in::date AS day
      FROM recurring_generation_entries m JOIN time_entries te ON te.id=m.time_entry_id
     WHERE te.employee_id=ANY($1::int[]) AND te.deleted_at IS NULL
       AND te.clock_in >= $2::date AND te.clock_in < ($3::date+INTERVAL '1 day')
  )
  SELECT DISTINCT g.employee_id,to_char(g.day,'YYYY-MM-DD') AS work_date FROM generated g
   WHERE EXISTS(SELECT 1 FROM leave_entries l WHERE l.employee_id=g.employee_id AND l.leave_date=g.day AND l.status='approved' AND l.quarter_hours>0)
      OR EXISTS(SELECT 1 FROM time_entries other WHERE other.employee_id=g.employee_id AND other.deleted_at IS NULL
          AND other.clock_in < (g.day+INTERVAL '1 day')
          AND (other.clock_in>=g.day OR other.clock_out>g.day)
          AND NOT EXISTS(SELECT 1 FROM recurring_generation_entries m WHERE m.time_entry_id=other.id))
   ORDER BY g.employee_id,work_date`,[ids,period.pay_period_start,period.pay_period_end]);
  return groupDates(r.rows);
}
function groupDates(rows){
  const map=new Map();
  for(const r of rows){const id=Number(r.employee_id);if(!map.has(id))map.set(id,[]);if(!map.get(id).includes(r.work_date))map.get(id).push(r.work_date);}
  return map;
}
async function recurringConflictDays(db,id,period){return (await conflictsByEmployee(db,[id],period)).get(Number(id))||[];}
function displayedRecurringConflictDays(entries,leaves){
  const dateOf=r=>String(r.entry_date_iso||r.work_date_iso||'').slice(0,10);
  const days=new Set(entries.filter(r=>r.system_generated).map(dateOf).filter(Boolean));
  return [...days].filter(day=>entries.some(r=>!r.system_generated&&dateOf(r)===day)
    ||leaves.some(r=>r.status==='approved'&&String(r.leave_date_iso||r.leave_date||'').slice(0,10)===day&&Number(r.hours??Number(r.quarter_hours)/4)>0)).sort();
}
async function visibleRecurringConflictDays(db,id,period,entries,leaves){
  if(!entries.some(r=>r.system_generated))return [];
  return [...new Set([...displayedRecurringConflictDays(entries,leaves),...await recurringConflictDays(db,id,period)])].sort();
}
function coverageTotals(row){
  const summary=summarizeTimecard({payPeriodStart:row.work_date,entries:row.entries||[],
    forcedLunchSettings:[{effective_date_iso:row.work_date,enabled:row.lunch_enabled===true,minutes:Number(row.lunch_minutes||0)}],
    lunchWaivers:row.lunch_waived?[{work_date_iso:row.work_date,active:true}]:[]});
  return {expected_minutes:Number(row.expected_minutes),worked_minutes:Math.round((summary.days[0]?.total_worked_hours||0)*60),
    approved_leave_minutes:Number(row.approved_leave_minutes||0),holiday_minutes:Number(row.approved_holiday_minutes||0)};
}
function coverageNeedsReview(row){
  const {expected_minutes:net,worked_minutes:work,approved_leave_minutes:leave,holiday_minutes:holiday}=coverageTotals(row);
  if(!Number.isFinite(net)||net<=0)return true;
  // Never acknowledge overlapping live generated punches. Correct/void them
  // first. Acknowledgements match exact input facts, never merely a date.
  if(row.live_generated)return row.dst_uncertain||row.employment_uncertain||work!==net||leave>0;
  if(row.dst_uncertain)return true; // Cannot acknowledge an unknown instant.
  if(row.acknowledged)return false;
  if(row.dst_uncertain||row.employment_uncertain||row.disposition==='suppressed')return true;
  if((row.fixed_holiday??Boolean(findFixedHoliday(row.work_date)))&&row.disposition!=='generated'){
    if(holiday<net)return true;
  }
  return work+leave<net||(work>0&&leave>0&&work+leave>net)||leave>net;
}
async function loadCoverageRows(db,ids,period,{includeFuture=true,dates=null}={}){
  if(!ids.length)return [];
  const {holidays,revisions}=await loadHolidayFacts(db,[period.pay_period_start,period.pay_period_end],{lock:true});
  const shipped=[...new Set([holidayYear(period.pay_period_start),holidayYear(period.pay_period_end)])].flatMap(getHolidayCalendar);
  const result=await db.query(`WITH candidate AS (
    SELECT e.id employee_id,d.day
    FROM employees e CROSS JOIN LATERAL
      (SELECT v::date AS day FROM generate_series($2::date::timestamp,$3::date::timestamp,interval '1 day') v
       WHERE $5::date[] IS NULL OR v::date=ANY($5::date[])) d
    JOIN LATERAL (SELECT r.* FROM recurring_schedule_revisions r WHERE r.employee_id=e.id AND r.effective_date<=d.day
      ORDER BY r.effective_date DESC,r.id DESC LIMIT 1) r ON TRUE
    WHERE e.id=ANY($1::int[]) AND r.state='active' AND (r.end_date IS NULL OR r.end_date>=d.day)
      AND EXTRACT(ISODOW FROM d.day)::smallint=ANY(r.days) AND ${employedOn('e','d.day')}
      AND ($4::boolean OR d.day<${COUNTY_TODAY})
    UNION
    SELECT g.employee_id,g.work_date FROM recurring_generation_days g
    WHERE g.employee_id=ANY($1::int[]) AND g.disposition='generated' AND g.work_date BETWEEN $2::date AND $3::date
      AND ($5::date[] IS NULL OR g.work_date=ANY($5::date[]))
  ), facts AS (
  SELECT c.employee_id,c.day,to_char(c.day,'YYYY-MM-DD') AS work_date,g.disposition,(c.day=ANY($6::date[])) AS fixed_holiday,
    COALESCE(gr.id,r.id)::text AS revision_id,r.id::text AS current_revision_id,
    EXISTS(SELECT 1 FROM recurring_employment_gaps gap WHERE gap.employee_id=c.employee_id
      AND (gap.start_date IS NULL OR gap.start_date<=c.day) AND (gap.end_date IS NULL OR gap.end_date>=c.day)) employment_uncertain,
    EXISTS(SELECT 1 FROM time_entries te
      WHERE te.employee_id=c.employee_id AND te.deleted_at IS NULL
      AND ${punchTouchesDatesSQL('te','c.day','c.day')}
      AND ${unresolvedPunchSQL('te')}) dst_uncertain,
    (SELECT count(*) FROM recurring_coverage_changes ch WHERE ch.employee_id=c.employee_id AND ch.starts_on<=c.day AND (ch.ends_on IS NULL OR ch.ends_on>=c.day)) AS input_revision,
    COALESCE((SELECT jsonb_agg(jsonb_build_array(te.id,te.clock_in,te.clock_out,EXTRACT(EPOCH FROM te.clock_in_instant),EXTRACT(EPOCH FROM te.clock_out_instant),EXTRACT(EPOCH FROM te.deleted_at)) ORDER BY te.id)
      FROM time_entries te WHERE te.employee_id=c.employee_id AND te.clock_in>=c.day AND te.clock_in<c.day+interval '1 day'),'[]'::jsonb) punch_facts,
    COALESCE((SELECT jsonb_agg(jsonb_build_array(l.leave_type,l.status,l.quarter_hours) ORDER BY l.leave_type,l.status,l.quarter_hours) FROM leave_entries l WHERE l.employee_id=c.employee_id AND l.leave_date=c.day),'[]'::jsonb) leave_facts,
    EXTRACT(EPOCH FROM (COALESCE(gr.clock_out,r.clock_out)-COALESCE(gr.clock_in,r.clock_in)))/60
      -COALESCE(gr.lunch_minutes,r.lunch_minutes) AS expected_minutes,
    EXISTS(SELECT 1 FROM recurring_generation_entries m JOIN time_entries te ON te.id=m.time_entry_id
      WHERE m.generation_id=g.id AND te.deleted_at IS NULL) live_generated,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('clock_in',recurring_resolved_instant(te.clock_in,te.clock_in_instant),
      'clock_out',recurring_resolved_instant(te.clock_out,te.clock_out_instant),'entry_date_iso',to_char(te.clock_in,'YYYY-MM-DD')) ORDER BY te.id)
      FROM time_entries te WHERE te.employee_id=c.employee_id AND te.deleted_at IS NULL
      AND te.clock_in>=c.day AND te.clock_in<c.day+interval '1 day' AND recurring_resolved_instant(te.clock_out,te.clock_out_instant)>recurring_resolved_instant(te.clock_in,te.clock_in_instant)),'[]'::jsonb) entries,
    COALESCE((SELECT SUM(l.quarter_hours)*15 FROM leave_entries l WHERE l.employee_id=c.employee_id
      AND l.leave_date=c.day AND l.status='approved'),0) approved_leave_minutes,
    COALESCE((SELECT SUM(l.quarter_hours)*15 FROM leave_entries l WHERE l.employee_id=c.employee_id
      AND l.leave_date=c.day AND l.status='approved' AND l.leave_type IN ('holiday','holiday_leave','regular_holiday','regular_holiday_leave')),0) approved_holiday_minutes,
    COALESCE(ls.enabled,FALSE) lunch_enabled,COALESCE(ls.minutes,0) lunch_minutes,
    EXISTS(SELECT 1 FROM forced_lunch_waivers w WHERE w.employee_id=c.employee_id AND w.work_date=c.day AND w.active=TRUE) lunch_waived
  FROM candidate c LEFT JOIN LATERAL (SELECT * FROM recurring_schedule_revisions r WHERE r.employee_id=c.employee_id AND r.effective_date<=c.day
    ORDER BY r.effective_date DESC,r.id DESC LIMIT 1) r ON TRUE
  LEFT JOIN recurring_generation_days g ON g.employee_id=c.employee_id AND g.work_date=c.day
  LEFT JOIN recurring_schedule_revisions gr ON gr.id=g.revision_id
  LEFT JOIN LATERAL (SELECT enabled,minutes FROM forced_lunch_setting_history s WHERE s.employee_id=c.employee_id
    AND s.effective_date<=c.day ORDER BY effective_date DESC LIMIT 1) ls ON TRUE
  ), signed_facts AS (
    SELECT f.*,(to_jsonb(f)-'day'-'entries'-'fixed_holiday') || CASE WHEN f.fixed_holiday IS DISTINCT FROM (f.day=ANY($7::date[])) THEN jsonb_build_object('fixed_holiday',f.fixed_holiday) ELSE '{}'::jsonb END
      || CASE WHEN $8::jsonb ? f.work_date THEN jsonb_build_object('holiday_revision',$8::jsonb->f.work_date) ELSE '{}'::jsonb END AS facts FROM facts f
  )
  SELECT f.*,md5(f.facts::text) AS facts_token,
    EXISTS(SELECT 1 FROM recurring_coverage_acknowledgments a
      WHERE a.employee_id=f.employee_id AND a.work_date=f.day AND a.facts=f.facts) acknowledged
  FROM signed_facts f ORDER BY f.employee_id,f.day`,[ids,period.pay_period_start,period.pay_period_end,includeFuture,dates,holidays.map(h=>h.date),shipped.map(h=>h.date),JSON.stringify(revisions)]);
  return result.rows;
}
async function coverageByEmployee(db,ids,period,options){
  return groupDates((await loadCoverageRows(db,ids,period,options)).filter(coverageNeedsReview));
}
async function unresolvedRecurringDays(db,id,period,options){return (await coverageByEmployee(db,[id],period,options)).get(Number(id))||[];}
async function unresolvedTimestampDays(db,ids,period){
  if(!ids.length)return new Map();
  // Include every affected date in the requested window, not only the
  // entry's original clock-in date. Bound expansion to this pay period.
  const r=await db.query(`SELECT DISTINCT te.employee_id,to_char(d.day,'YYYY-MM-DD') work_date
    FROM time_entries te
    CROSS JOIN LATERAL generate_series(GREATEST(te.clock_in::date,$2::date)::timestamp,
      LEAST(COALESCE(te.clock_out,te.clock_in)::date,$3::date)::timestamp,interval '1 day') d(day)
    WHERE te.employee_id=ANY($1::int[]) AND te.deleted_at IS NULL
      AND ${punchTouchesDatesSQL('te','$2::date','$3::date')} AND ${unresolvedPunchSQL('te')}
    ORDER BY te.employee_id,work_date`,[ids,period.pay_period_start,period.pay_period_end]);
  return groupDates(r.rows);
}
async function recurringReviewDaysByEmployee(db,ids,period,options){
  const [conflicts,coverage,timestamps]=await Promise.all([conflictsByEmployee(db,ids,period),coverageByEmployee(db,ids,period,options),unresolvedTimestampDays(db,ids,period)]);
  return new Map(ids.map(id=>[Number(id),[...new Set([...(conflicts.get(Number(id))||[]),...(coverage.get(Number(id))||[]),...(timestamps.get(Number(id))||[])])].sort()]));
}
async function recurringPayrollReviewDays(db,id,period,options){return (await recurringReviewDaysByEmployee(db,[id],period,options)).get(Number(id))||[];}
recurringPayrollReviewDays.batch=recurringReviewDaysByEmployee;
async function assertRecurringReadyForSignoff(check,db,id,period){
  if(!check)return;
  const dates=await check(db,id,period);
  if(dates.length)throw Object.assign(new Error('Scheduled coverage or punch timestamps need review on '+dates.join(', ')+'. Generate, correct, or document a skipped or short workday before signing or approving.'),{statusCode:409});
}
module.exports={recurringConflictDays,displayedRecurringConflictDays,visibleRecurringConflictDays,unresolvedRecurringDays,recurringPayrollReviewDays,recurringReviewDaysByEmployee,assertRecurringReadyForSignoff,recurringRosterPredicate,coverageNeedsReview,coverageTotals,loadCoverageRows,unresolvedTimestampDays};
