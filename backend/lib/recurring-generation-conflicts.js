'use strict';
const {findFixedHoliday}=require('./holiday-calendar');
// If leave or non-scheduled punches are subsequently added on a generated
// workday, do not silently pay both. Preserve the original records and require
// authorized staff to correct the timecard through the existing controls.
async function recurringConflictDays(db,employeeId,period){
  const r=await db.query(`WITH generated AS (
    SELECT te.id,te.clock_in::date AS day
      FROM recurring_generation_entries m
      JOIN time_entries te ON te.id=m.time_entry_id
     WHERE te.employee_id=$1 AND te.deleted_at IS NULL
       AND te.clock_in >= $2::date AND te.clock_in < ($3::date+INTERVAL '1 day')
  )
  SELECT DISTINCT to_char(g.day,'YYYY-MM-DD') AS work_date FROM generated g
   WHERE EXISTS(SELECT 1 FROM leave_entries l WHERE l.employee_id=$1 AND l.leave_date=g.day AND l.status='approved' AND l.quarter_hours>0)
      OR EXISTS(SELECT 1 FROM time_entries other WHERE other.employee_id=$1 AND other.deleted_at IS NULL
          AND other.clock_in < (g.day+INTERVAL '1 day')
          AND (other.clock_in>=g.day OR other.clock_out>g.day)
          AND NOT EXISTS(SELECT 1 FROM recurring_generation_entries m WHERE m.time_entry_id=other.id))
   ORDER BY work_date`,[employeeId,period.pay_period_start,period.pay_period_end]);
  return r.rows.map(row=>row.work_date);
}
// Detect conflicts within the exact displayed data, even if a later database
// read happens to see a newer revision of the timecard.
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
// A generator outage, held date, or premature signoff can otherwise leave a
// scheduled day unpaid with no generated entry to trigger the conflict check.
// The selected effective revision, not insertion order or the retry queue,
// determines which dates must be accounted for. A closed manual punch is
// treated as staff-handled time; a voided-only day requires an audited skip.
async function unresolvedRecurringDays(db,employeeId,period,{includeFuture=true}={}){
  const result=await db.query(`SELECT to_char(d.day,'YYYY-MM-DD') AS work_date
    FROM generate_series($2::date::timestamp,$3::date::timestamp,interval '1 day') d(day)
    JOIN LATERAL (
      SELECT r.* FROM recurring_schedule_revisions r
      WHERE r.employee_id=$1 AND r.effective_date<=d.day::date
      ORDER BY r.effective_date DESC,r.id DESC LIMIT 1
    ) r ON TRUE
    WHERE r.state='active' AND (r.end_date IS NULL OR r.end_date>=d.day::date)
      AND EXTRACT(ISODOW FROM d.day)::smallint=ANY(r.days)
      AND ($4::boolean OR d.day::date<(now() AT TIME ZONE 'America/New_York')::date)
      AND NOT EXISTS(SELECT 1 FROM recurring_generation_days g WHERE g.employee_id=$1 AND g.work_date=d.day::date)
      AND NOT EXISTS(SELECT 1 FROM time_entries te WHERE te.employee_id=$1 AND te.deleted_at IS NULL
        AND te.clock_in>=d.day AND te.clock_in<d.day+interval '1 day' AND te.clock_out>te.clock_in)
      AND COALESCE((SELECT SUM(l.quarter_hours)*15 FROM leave_entries l
        WHERE l.employee_id=$1 AND l.leave_date=d.day::date AND l.status='approved'),0)
        < EXTRACT(EPOCH FROM (r.clock_out-r.clock_in))/60-r.lunch_minutes
    ORDER BY d.day`,[employeeId,period.pay_period_start,period.pay_period_end,includeFuture]);
  return result.rows.map(r=>r.work_date).filter(day=>!findFixedHoliday(day));
}
async function recurringPayrollReviewDays(db,id,period,options){
  const [conflicts,missing]=await Promise.all([
    recurringConflictDays(db,id,period),unresolvedRecurringDays(db,id,period,options)
  ]);
  return [...new Set([...conflicts,...missing])].sort();
}
// Invoke under the existing employee-first mutation lock. Default includes
// future scheduled dates so signoff cannot close a card before the job runs.
async function assertRecurringReadyForSignoff(check,db,id,period){
  if(!check)return;
  const dates=await check(db,id,period);
  if(dates.length)throw Object.assign(new Error('Scheduled time needs review on '+dates.join(', ')+'. Generate, correct, or document a skipped workday before signing or approving.'),{statusCode:409});
}
module.exports={recurringConflictDays,displayedRecurringConflictDays,visibleRecurringConflictDays,unresolvedRecurringDays,recurringPayrollReviewDays,assertRecurringReadyForSignoff};
