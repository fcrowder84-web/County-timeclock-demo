'use strict';
const {findFixedHoliday}=require('./holiday-calendar');
const {summarizeTimecard}=require('./timecard-summary');

// Use the same eligibility filter in bulk payroll and date coverage. A
// deactivated employee's earned/uncertain days remain visible. If no removal
// date was recorded, hold completed days for explicit staff review.
const COUNTY_TODAY="(clock_timestamp() AT TIME ZONE 'America/New_York')::date";
function employedOn(e,day){
  return `((${e}.active=TRUE AND ${e}.is_active IS NOT FALSE) OR
    ${day}<=COALESCE((${e}.access_removed_at AT TIME ZONE 'America/New_York')::date,${COUNTY_TODAY}))`;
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
function coverageNeedsReview(row){
  // Only explicit day suppression is an audited coverage exception. A void
  // preserves the generation ledger but does not establish replacement pay.
  if(row.disposition==='suppressed')return false;
  const net=Number(row.expected_minutes);
  if(!Number.isFinite(net)||net<=0)return true;
  const day=row.work_date;
  const leave=Number(row.approved_leave_minutes||0);
  // A calendar date alone is never proof of holiday entitlement/payment.
  // Staff must enter approved holiday credit or document the exception.
  if(findFixedHoliday(day)&&row.disposition!=='generated')return Number(row.approved_holiday_minutes||0)<net;
  const summary=summarizeTimecard({payPeriodStart:day,entries:row.entries||[],
    forcedLunchSettings:[{effective_date_iso:day,enabled:row.lunch_enabled===true,minutes:Number(row.lunch_minutes||0)}],
    lunchWaivers:row.lunch_waived?[{work_date_iso:day,active:true}]:[]});
  const work=Math.round((summary.days[0]?.total_worked_hours||0)*60);
  // Generated pay must still agree with the original revision, regardless of
  // later forced-lunch settings. A full audited day replacement is the way to
  // intentionally override remaining generated hours.
  if(row.disposition==='generated'&&row.live_generated)return work!==net||leave>0;
  return work+leave<net||(work>0&&leave>0&&work+leave>net);
}
async function coverageByEmployee(db,ids,period,{includeFuture=true,dates=null}={}){
  if(!ids.length)return new Map();
  const result=await db.query(`WITH candidate AS (
    SELECT e.id employee_id,d.day, r.id revision_id
    FROM employees e CROSS JOIN LATERAL
      (SELECT v::date AS day FROM generate_series($2::date::timestamp,$3::date::timestamp,interval '1 day') v
       WHERE $5::date[] IS NULL OR v::date=ANY($5::date[])) d
    JOIN LATERAL (SELECT r.* FROM recurring_schedule_revisions r WHERE r.employee_id=e.id AND r.effective_date<=d.day
      ORDER BY r.effective_date DESC,r.id DESC LIMIT 1) r ON TRUE
    WHERE e.id=ANY($1::int[]) AND r.state='active' AND (r.end_date IS NULL OR r.end_date>=d.day)
      AND EXTRACT(ISODOW FROM d.day)::smallint=ANY(r.days) AND ${employedOn('e','d.day')}
      AND ($4::boolean OR d.day<${COUNTY_TODAY})
    UNION
    SELECT g.employee_id,g.work_date,g.revision_id FROM recurring_generation_days g
    WHERE g.employee_id=ANY($1::int[]) AND g.disposition='generated' AND g.work_date BETWEEN $2::date AND $3::date
      AND ($5::date[] IS NULL OR g.work_date=ANY($5::date[]))
  )
  SELECT c.employee_id,to_char(c.day,'YYYY-MM-DD') AS work_date,g.disposition,
    EXTRACT(EPOCH FROM (COALESCE(gr.clock_out,r.clock_out)-COALESCE(gr.clock_in,r.clock_in)))/60
      -COALESCE(gr.lunch_minutes,r.lunch_minutes) AS expected_minutes,
    EXISTS(SELECT 1 FROM recurring_generation_entries m JOIN time_entries te ON te.id=m.time_entry_id
      WHERE m.generation_id=g.id AND te.deleted_at IS NULL) live_generated,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('clock_in',te.clock_in AT TIME ZONE 'America/New_York',
      'clock_out',te.clock_out AT TIME ZONE 'America/New_York','entry_date_iso',to_char(te.clock_in,'YYYY-MM-DD')))
      FROM time_entries te WHERE te.employee_id=c.employee_id AND te.deleted_at IS NULL
      AND te.clock_in>=c.day AND te.clock_in<c.day+interval '1 day' AND te.clock_out>te.clock_in),'[]'::jsonb) entries,
    COALESCE((SELECT SUM(l.quarter_hours)*15 FROM leave_entries l WHERE l.employee_id=c.employee_id
      AND l.leave_date=c.day AND l.status='approved'),0) approved_leave_minutes,
    COALESCE((SELECT SUM(l.quarter_hours)*15 FROM leave_entries l WHERE l.employee_id=c.employee_id
      AND l.leave_date=c.day AND l.status='approved' AND l.leave_type IN ('holiday','holiday_leave','regular_holiday','regular_holiday_leave')),0) approved_holiday_minutes,
    COALESCE(ls.enabled,FALSE) lunch_enabled,COALESCE(ls.minutes,0) lunch_minutes,
    EXISTS(SELECT 1 FROM forced_lunch_waivers w WHERE w.employee_id=c.employee_id AND w.work_date=c.day AND w.active=TRUE) lunch_waived
  FROM candidate c JOIN recurring_schedule_revisions r ON r.id=c.revision_id
  LEFT JOIN recurring_generation_days g ON g.employee_id=c.employee_id AND g.work_date=c.day
  LEFT JOIN recurring_schedule_revisions gr ON gr.id=g.revision_id
  LEFT JOIN LATERAL (SELECT enabled,minutes FROM forced_lunch_setting_history s WHERE s.employee_id=c.employee_id
    AND s.effective_date<=c.day ORDER BY effective_date DESC LIMIT 1) ls ON TRUE
  ORDER BY c.employee_id,c.day`,[ids,period.pay_period_start,period.pay_period_end,includeFuture,dates]);
  return groupDates(result.rows.filter(coverageNeedsReview));
}
async function unresolvedRecurringDays(db,id,period,options){return (await coverageByEmployee(db,[id],period,options)).get(Number(id))||[];}
async function recurringReviewDaysByEmployee(db,ids,period,options){
  const [conflicts,coverage]=await Promise.all([conflictsByEmployee(db,ids,period),coverageByEmployee(db,ids,period,options)]);
  return new Map(ids.map(id=>[Number(id),[...new Set([...(conflicts.get(Number(id))||[]),...(coverage.get(Number(id))||[])])].sort()]));
}
async function recurringPayrollReviewDays(db,id,period,options){return (await recurringReviewDaysByEmployee(db,[id],period,options)).get(Number(id))||[];}
recurringPayrollReviewDays.batch=recurringReviewDaysByEmployee;
async function assertRecurringReadyForSignoff(check,db,id,period){
  if(!check)return;
  const dates=await check(db,id,period);
  if(dates.length)throw Object.assign(new Error('Scheduled time needs review on '+dates.join(', ')+'. Generate, correct, or document a skipped or short workday before signing or approving.'),{statusCode:409});
}
module.exports={recurringConflictDays,displayedRecurringConflictDays,visibleRecurringConflictDays,unresolvedRecurringDays,recurringPayrollReviewDays,recurringReviewDaysByEmployee,assertRecurringReadyForSignoff,recurringRosterPredicate,coverageNeedsReview};
