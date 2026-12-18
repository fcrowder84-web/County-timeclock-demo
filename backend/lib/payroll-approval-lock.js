'use strict';

const {writeAudit}=require('./audit-log');

function uniqueTimestamps(values) {
  return [...new Set((values || []).filter(Boolean).map(value => {
    if (value instanceof Date) {
      const pad=n=>String(n).padStart(2,'0');
      return `${value.getFullYear()}-${pad(value.getMonth()+1)}-${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
    }
    return String(value);
  }))];
}

async function lockApprovalsForTimestamps(db, employeeId, timestamps) {
  const affected=uniqueTimestamps(timestamps);
  if (!affected.length) return [];
  const result=await db.query(
    `SELECT *
       FROM pay_period_approvals ppa
      WHERE ppa.employee_id=$1
        AND EXISTS (
          SELECT 1
            FROM unnest($2::timestamp[]) AS affected(ts)
           WHERE affected.ts >= ppa.pay_period_start
             AND affected.ts < (ppa.pay_period_end + INTERVAL '1 day')
        )
      ORDER BY ppa.id
      FOR UPDATE`,
    [employeeId,affected],
  );
  return result.rows;
}

async function assertNoPendingPunchCorrections(db, employeeId, period) {
  const result = await db.query(
    'SELECT tcr.id FROM time_change_requests tcr LEFT JOIN time_entries te ON te.id=tcr.time_entry_id ' +
    "WHERE tcr.employee_id=$1 AND tcr.status='pending' AND (tcr.time_entry_id IS NULL OR te.deleted_at IS NULL) " +
    'AND (te.clock_in::date BETWEEN $2::date AND $3::date OR tcr.requested_clock_in::date BETWEEN $2::date AND $3::date OR tcr.requested_clock_out::date BETWEEN $2::date AND $3::date) LIMIT 1',
    [employeeId,period.pay_period_start,period.pay_period_end],
  );
  if (result.rows.length) {
    throw Object.assign(new Error('Resolve pending punch corrections before signing the timecard.'),{statusCode:409});
  }
}

async function requireReopenForFinalized({
  db,
  user,
  employeeId,
  timestamps,
  canAccessEmployee,
}) {
  const approvals=await lockApprovalsForTimestamps(db,employeeId,timestamps);
  const finalized=approvals.filter(row=>row.payroll_finalized_at||row.status==='payroll_finalized');
  if(finalized.length){
    const canReopen=await canAccessEmployee(user,employeeId,['reopen_timecard'],db,{lockActor:true});
    if(!canReopen){
      const error=new Error('Reopen permission is required before changing a payroll-finalized timecard.');
      error.statusCode=403;
      throw error;
    }
  }
  return approvals;
}

async function invalidateApprovals(db, approvals, actorEmployeeId) {
  // Retain the historical signoff/override before any payroll-input mutation
  // invalidates it. The audit participates in the caller's transaction.
  for (const approval of approvals || []) {
    if (approval.employee_signed_at || approval.supervisor_approved_at ||
        approval.payroll_finalized_at || approval.supervisor_override_reason) {
      await writeAudit(db, actorEmployeeId, 'invalidate_timecard_approval',
        'pay_period_approval', approval.id, { previous_approval: approval });
    }
  }
  const ids=[...new Set((approvals||[]).map(row=>Number(row.id)).filter(Number.isInteger))];
  if(!ids.length) return [];
  const result=await db.query(
    `UPDATE pay_period_approvals
        SET employee_signed_at=NULL,
            supervisor_approved_at=NULL,
            supervisor_employee_id=NULL,
            supervisor_override_reason=NULL,
            payroll_finalized_at=NULL,
            payroll_finalized_by=NULL,
            status='open'
      WHERE id=ANY($1::int[])
      RETURNING id`,
    [ids],
  );
  return result.rows;
}

module.exports={
  uniqueTimestamps,
  assertNoPendingPunchCorrections,
  lockApprovalsForTimestamps,
  requireReopenForFinalized,
  invalidateApprovals,
};


