'use strict';

const {shiftDate}=require('./pay-period');
const {enumerateDays}=require('./recurring-generation-plan');
const {recurringReviewDaysByEmployee}=require('./recurring-generation-conflicts');

// The worker queue is operational metadata, not the source of truth about
// whether a date needs review. Read live coverage for every requested date.
async function reviewMetadata(db,id,start=null,end=null){
  const result=await db.query(`SELECT to_char(q.work_date,'YYYY-MM-DD') AS work_date,q.state,q.reason,q.first_attempt_at,q.last_attempt_at
    FROM recurring_generation_reviews q
    WHERE q.employee_id=$1 AND ($2::date IS NULL OR q.work_date BETWEEN $2::date AND $3::date)
      AND q.state IN ('review','blocked','retry','error')
      AND NOT EXISTS(SELECT 1 FROM recurring_generation_days g WHERE g.employee_id=q.employee_id AND g.work_date=q.work_date)
    UNION ALL SELECT to_char(g.work_date,'YYYY-MM-DD'),'review','coverage_changed',g.created_at,g.created_at
    FROM recurring_generation_days g WHERE g.employee_id=$1 AND ($2::date IS NULL OR g.work_date BETWEEN $2::date AND $3::date)
    ORDER BY work_date DESC`,[id,start,end]);
  return result.rows;
}
async function reviewRowsInRange(db,id,start,end){
  enumerateDays(start,end,31);
  const metadata=new Map((await reviewMetadata(db,id,start,end)).map(r=>[r.work_date,r]));
  const needsReview=await recurringReviewDaysByEmployee(db,[id],{pay_period_start:start,pay_period_end:end},{includeFuture:false});
  return (needsReview.get(Number(id))||[]).map(day=>metadata.get(day)||{
    work_date:day,state:'review',reason:'missing_or_unverified_coverage',first_attempt_at:null,last_attempt_at:null,
  }).sort((a,b)=>b.work_date.localeCompare(a.work_date));
}

// Keep the previous unpaginated response for older clients. Historical
// coverage is still evaluated in windows of at most 31 calendar days.
async function legacyReviewRows(db,id){
  const recent=(await db.query(`SELECT to_char((now() AT TIME ZONE 'America/New_York')::date-31,'YYYY-MM-DD') AS start,
    to_char((now() AT TIME ZONE 'America/New_York')::date-1,'YYYY-MM-DD') AS end`)).rows[0];
  const rows=await reviewRowsInRange(db,id,recent.start,recent.end);
  const older=(await reviewMetadata(db,id)).filter(r=>r.work_date<recent.start);
  for(let i=0;i<older.length;){
    const end=older[i].work_date,start=shiftDate(end,-30),dates=new Set();
    while(i<older.length&&older[i].work_date>=start){dates.add(older[i].work_date);i++;}
    rows.push(...(await reviewRowsInRange(db,id,start,end)).filter(r=>dates.has(r.work_date)));
  }
  return rows.sort((a,b)=>b.work_date.localeCompare(a.work_date));
}

async function reviewHistoryPage(db,id,before=null){
  if(before!==null)enumerateDays(before,before,1);
  // Establish a finite range without generating a table of every historical
  // day. Include previously attempted/generated days and unscheduled unresolved
  // timestamps even where they predate an active schedule.
  const bounds=(await db.query(`WITH clock AS (
    SELECT (now() AT TIME ZONE 'America/New_York')::date-1 AS last_complete
  ), ranges AS (
    SELECT r.effective_date AS first_day,LEAST(c.last_complete,
      COALESCE(r.end_date,c.last_complete),
      COALESCE(CASE WHEN NOT(e.active AND e.is_active IS NOT FALSE)
        THEN (e.access_removed_at AT TIME ZONE 'America/New_York')::date END,c.last_complete)) AS last_day
    FROM recurring_schedule_revisions r JOIN employees e ON e.id=r.employee_id CROSS JOIN clock c
      WHERE r.employee_id=$1 AND r.state='active'
    UNION ALL
    SELECT q.work_date,q.work_date FROM recurring_generation_reviews q CROSS JOIN clock c
      WHERE q.employee_id=$1 AND q.work_date<=c.last_complete
    UNION ALL
    SELECT g.work_date,g.work_date FROM recurring_generation_days g CROSS JOIN clock c
      WHERE g.employee_id=$1 AND g.work_date<=c.last_complete
    UNION ALL
    SELECT te.clock_in::date,te.clock_in::date FROM time_entries te CROSS JOIN clock c
      WHERE te.employee_id=$1 AND te.deleted_at IS NULL AND te.clock_in::date<=c.last_complete
        AND (recurring_resolved_instant(te.clock_in,te.clock_in_instant) IS NULL OR
          (te.clock_out IS NOT NULL AND recurring_resolved_instant(te.clock_out,te.clock_out_instant) IS NULL))
  ) SELECT to_char(min(first_day),'YYYY-MM-DD') AS earliest,to_char(max(last_day),'YYYY-MM-DD') AS latest
    FROM ranges WHERE first_day<=last_day`,[id])).rows[0];
  const {earliest,latest}=bounds;
  if(!earliest||!latest)return {rows:[],range:null,earliest:null,next_before:null};
  const end=before&&before<=latest?shiftDate(before,-1):latest;
  if(end<earliest)return {rows:[],range:null,earliest,next_before:null};
  const prior=shiftDate(end,-30),start=prior<earliest?earliest:prior;
  return {rows:await reviewRowsInRange(db,id,start,end),range:{start,end},earliest,next_before:start>earliest?start:null};
}

module.exports={reviewRowsInRange,reviewHistoryPage,legacyReviewRows};
