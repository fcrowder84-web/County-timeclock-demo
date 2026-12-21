'use strict';
const {loadHolidayCalendar,lockHolidayYear}=require('./holiday-calendar');
const {planDay} = require('./recurring-generation-plan');
const {findGeneration} = require('./recurring-generation-store');
const {unresolvedPunchSQL,punchTouchesDatesSQL}=require('./punch-timestamps');
const projection="r.id::text AS id,r.employee_id,r.actor_employee_id,r.state,to_char(r.effective_date,'YYYY-MM-DD') AS effective_date,to_char(r.end_date,'YYYY-MM-DD') AS end_date,r.days,substring(r.clock_in::text,1,5) AS clock_in,substring(r.clock_out::text,1,5) AS clock_out,r.lunch_minutes,r.created_at";

// Same database facts for read-only previews and transactional generation.
async function loadDayPlan(client,employee,day,asOf){
  const id=employee.id,args=[id,day];
  const prior=await findGeneration(client,id,day);
  if(prior)return {work_date:day,revision_id:prior.revision_id,state:'blocked',reason:prior.disposition==='suppressed'?'intentionally_suppressed':'already_processed'};
  const employment=(await client.query(`SELECT 1 FROM recurring_employment_gaps
    WHERE employee_id=$1 AND (start_date IS NULL OR start_date<=$2::date)
    AND (end_date IS NULL OR end_date>=$2::date) LIMIT 1`,args)).rows;
  if(employment.length)return {work_date:day,state:'review',reason:'employment_gap_or_boundary'};
  const revisions=(await client.query(`SELECT ${projection} FROM recurring_schedule_revisions r WHERE r.employee_id=$1 AND r.effective_date<=$2::date ORDER BY r.id DESC`,args)).rows;
  const approvals=(await client.query(`SELECT status,employee_signed_at,supervisor_approved_at,payroll_finalized_at FROM pay_period_approvals WHERE employee_id=$1 AND $2::date BETWEEN pay_period_start AND pay_period_end`,args)).rows;
  const entries=(await client.query(`SELECT id FROM time_entries WHERE employee_id=$1 AND ((clock_in<($2::date+INTERVAL '1 day')
    AND (clock_in>=$2::date OR clock_out>$2::date)) OR (${unresolvedPunchSQL()} AND ${punchTouchesDatesSQL('','$2::date','$2::date')})) LIMIT 1`,args)).rows;
  const leaves=(await client.query(`SELECT status,quarter_hours,leave_type FROM leave_entries WHERE employee_id=$1 AND leave_date=$2::date AND status IN ('pending','approved')`,args)).rows;
  const requests=(await client.query(`SELECT EXISTS(SELECT 1 FROM time_change_requests tcr LEFT JOIN time_entries te ON te.id=tcr.time_entry_id
    WHERE tcr.employee_id=$1 AND tcr.status='pending' AND (te.clock_in::date=$2::date OR tcr.requested_clock_in::date=$2::date OR tcr.requested_clock_out::date=$2::date)) AS correction,
    EXISTS(SELECT 1 FROM forced_lunch_waiver_requests WHERE employee_id=$1 AND work_date=$2::date AND status='pending') AS lunch`,args)).rows[0];
  const lunchSettings=(await client.query(`SELECT to_char(effective_date,'YYYY-MM-DD') AS effective_date_iso,enabled,minutes FROM forced_lunch_setting_history WHERE employee_id=$1 AND effective_date<=$2::date ORDER BY effective_date`,args)).rows;
  const waivers=(await client.query(`SELECT to_char(work_date,'YYYY-MM-DD') AS work_date_iso,active FROM forced_lunch_waivers WHERE employee_id=$1 AND work_date=$2::date AND active=TRUE`,args)).rows;
  await lockHolidayYear(client,Number(day.slice(0,4)),true);
  return planDay({day,revisions,employee,approvals,entries,leaves,pendingCorrection:requests.correction,pendingLunch:requests.lunch,lunchSettings,waivers,asOf,holidayCalendar:await loadHolidayCalendar(client,Number(day.slice(0,4)))});
}
module.exports={projection,loadDayPlan};
