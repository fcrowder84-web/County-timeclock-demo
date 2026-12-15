'use strict';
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
module.exports={recurringConflictDays};
