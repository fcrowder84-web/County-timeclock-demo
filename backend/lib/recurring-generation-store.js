'use strict';
// Internal persistence helper. Only call in a transaction after revalidation
// under the generation job's mutation locks. Never use a client-supplied plan.
async function findGeneration(client,employeeId,day){
  const r=await client.query(`SELECT id::text AS id,revision_id::text AS revision_id,
    disposition,ARRAY(SELECT m.time_entry_id::text FROM recurring_generation_entries m WHERE m.generation_id=g.id ORDER BY m.time_entry_id) AS entry_ids FROM recurring_generation_days g WHERE employee_id=$1 AND work_date=$2::date`,[employeeId,day]);
  return r.rows[0]||null;
}
async function persistCandidate(client,{employeeId,plan}){
  if(plan?.state!=='candidate'||!plan.revision_id||!Array.isArray(plan.intervals)||!plan.intervals.length)
    throw new Error('Only a freshly verified generation candidate may be persisted');
  // Reserve the employee/date first. Never regenerate if a prior record was
  // moved, corrected, voided or deleted by existing timecard controls.
  const reserved=await client.query(`INSERT INTO recurring_generation_days
    (employee_id,work_date,revision_id,disposition)
    VALUES ($1,$2::date,$3,'generated')
    ON CONFLICT (employee_id,work_date) DO NOTHING RETURNING id::text AS id`,
    [employeeId,plan.work_date,plan.revision_id]);
  if(!reserved.rows.length)return {state:'skipped',reason:'already_processed'};
  const id=reserved.rows[0].id,entryIds=[];
  for(const interval of plan.intervals){
    const inserted=await client.query(`INSERT INTO time_entries(employee_id,clock_in,clock_out,notes,status,clock_in_instant,clock_out_instant)
      VALUES ($1,$2::timestamptz AT TIME ZONE 'America/New_York',$3::timestamptz AT TIME ZONE 'America/New_York',$4,'closed',$2::timestamptz,$3::timestamptz) RETURNING id::text AS id`,
      [employeeId,interval.clock_in,interval.clock_out,'SYSTEM-GENERATED SCHEDULED TIME; revision '+plan.revision_id+'; work date '+plan.work_date]);
    entryIds.push(inserted.rows[0].id);
    await client.query('INSERT INTO recurring_generation_entries(generation_id,time_entry_id) VALUES($1,$2)',[id,inserted.rows[0].id]);
  }
  await client.query(`INSERT INTO timeclock_audit_log(actor_employee_id,action,target_type,target_id,details)
    VALUES(NULL,'recurring_time_generated','employee',$1,$2)`,
    [String(employeeId),{work_date:plan.work_date,revision_id:plan.revision_id,entry_ids:entryIds,scheduled_minutes:plan.planned_work_minutes,system_generated:true}]);
  return {state:'generated',ledger_id:id,entry_ids:entryIds};
}
module.exports={findGeneration,persistCandidate};
