'use strict';

const express = require('express');
const {lockEmployeeMutation,lockEmployeeForRecord}=require('../lib/employee-mutation-lock');
const {visibleRecurringConflictDays,assertRecurringReadyForSignoff}=require('../lib/recurring-generation-conflicts');
const { canEditPunch } = require('../lib/punch-edit-authority');
const { summarizeTimecard } = require('../lib/timecard-summary');
const { fetchWeeklyCapHistory } = require('../lib/weekly-cap-history');
const { fetchWeeklyExtraHours } = require('../lib/weekly-cap-extra-hours');
const { loadExtraHoursSummary } = require('../lib/timecard-extra-approval');
const { hasEmployeeSignoffOrOverride } = require('../lib/timecard-signoff');
const { resolvePayPeriod } = require('../lib/pay-period');
const {
  requireReopenForFinalized,
  invalidateApprovals,
} = require('../lib/payroll-approval-lock');

function parsePositiveInt(value, label) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    const error = new Error(`Valid ${label} is required`);
    error.statusCode = 400;
    throw error;
  }
  return parsed;
}

function parseTimestamp(value, label) {
  const parsed = new Date(value);
  if (!value || Number.isNaN(parsed.getTime())) {
    const error = new Error(`Valid ${label} is required`);
    error.statusCode = 400;
    throw error;
  }
  return parsed;
}

function createSupervisorRouter({
  requireUser,
  requireAnyPermission,
  pool,
  audit,
  canAccessEmployee,
  getRequestedPayPeriod,
  userHasPermission,
  recurringReviewCheck=null,
  lockedActor=null,
}) {
  const router = express.Router();

  router.get(
    '/supervisor/pay-period-status',
    requireUser,
    requireAnyPermission(
      'view_assigned_employees',
      'view_department_time',
      'view_live_status',
      'view_payroll_records',
    ),
    async (req, res) => {
      try {
        const period = await getRequestedPayPeriod(req);
        const result = await pool.query(
          `SELECT
             e.id,
             e.first_name,
             e.last_name,
             d.name AS department,
             e.role,
             e.weekly_hours_cap,
             ppa.status,
             ppa.employee_signed_at,
             ppa.supervisor_approved_at,
             COALESCE((
               SELECT COUNT(*)
               FROM leave_entries pending_leave
               WHERE pending_leave.employee_id=e.id
                 AND pending_leave.leave_date BETWEEN $1::date AND $2::date
                 AND pending_leave.status='pending'
             ),0)::int AS pending_leave_count,
             COALESCE((
               SELECT json_agg(
                 json_build_object(
                   'id', pending_leave.id,
                   'leave_date', pending_leave.leave_date,
                   'leave_type', pending_leave.leave_type,
                   'hours', ROUND(pending_leave.quarter_hours / 4.0, 2),
                   'note', pending_leave.note
                 )
                 ORDER BY pending_leave.leave_date, pending_leave.id
               )
               FROM leave_entries pending_leave
               WHERE pending_leave.employee_id=e.id
                 AND pending_leave.leave_date BETWEEN $1::date AND $2::date
                 AND pending_leave.status='pending'
             ), '[]'::json) AS pending_leave_entries,
             COALESCE((
               SELECT COUNT(*)
               FROM time_change_requests pending_change
               LEFT JOIN time_entries change_entry ON change_entry.id=pending_change.time_entry_id
               WHERE pending_change.employee_id=e.id
                 AND pending_change.status='pending'
                 AND (pending_change.time_entry_id IS NULL OR change_entry.deleted_at IS NULL)
                 AND (
                   (change_entry.clock_in >= $1::date AND change_entry.clock_in < ($2::date + INTERVAL '1 day'))
                   OR
                   (pending_change.requested_clock_in >= $1::date AND pending_change.requested_clock_in < ($2::date + INTERVAL '1 day'))
                 )
             ),0)::int AS pending_change_count
           FROM employees e
           LEFT JOIN departments d ON d.id=e.department_id
           LEFT JOIN pay_period_approvals ppa
             ON ppa.employee_id=e.id
            AND ppa.pay_period_start=$1::date
            AND ppa.pay_period_end=$2::date
           WHERE (
             e.active=TRUE
             OR ppa.id IS NOT NULL
             OR EXISTS (
               SELECT 1
               FROM time_entries period_te
               WHERE period_te.employee_id=e.id
                 AND period_te.deleted_at IS NULL
                 AND period_te.clock_in >= $1::date
                 AND period_te.clock_in < ($2::date + INTERVAL '1 day')
             )
           )
           GROUP BY e.id,e.first_name,e.last_name,d.name,e.role,
                    ppa.status,ppa.employee_signed_at,ppa.supervisor_approved_at
           ORDER BY d.name,e.last_name`,
          [period.pay_period_start, period.pay_period_end],
        );

        const visible=[];
        const viewPermissions=['view_assigned_employees','view_department_time','view_live_status','view_payroll_records'];
        for(const row of result.rows){
          if(await canAccessEmployee(req.user,row.id,viewPermissions)) visible.push(row);
        }

        // Use the same authoritative timecard summary that powers Cap Adj on
        // the detailed timecard. The dashboard must not maintain a second
        // punch-only calculation for payroll/payable hours.
        const visibleIds = visible.map(row => Number(row.id));
        if (visibleIds.length) {
          const weeklyCapHistory = await fetchWeeklyCapHistory(pool, visibleIds, period.pay_period_end);
          const extrasByEmployee = await fetchWeeklyExtraHours(pool, visibleIds, period.pay_period_start);
          const [entriesResult, leaveResult, lunchSettingsResult, lunchWaiverResult] = await Promise.all([
            pool.query(
              `SELECT employee_id,
                      to_char(clock_in::date,'YYYY-MM-DD') AS entry_date_iso,
                      recurring_resolved_instant(clock_in,clock_in_instant) AS clock_in,recurring_resolved_instant(clock_out,clock_out_instant) AS clock_out,(recurring_resolved_instant(clock_in,clock_in_instant) IS NULL OR (clock_out IS NOT NULL AND recurring_resolved_instant(clock_out,clock_out_instant) IS NULL)) AS dst_unresolved,pending_clock_in,pending_clock_out
                 FROM time_entries
                WHERE employee_id=ANY($1::int[])
                  AND deleted_at IS NULL
                  AND clock_in >= $2::date
                  AND clock_in < ($3::date + INTERVAL '1 day')
                ORDER BY employee_id,clock_in`,
              [visibleIds, period.pay_period_start, period.pay_period_end],
            ),
            pool.query(
              `SELECT employee_id,to_char(leave_date,'YYYY-MM-DD') AS leave_date_iso,
                      leave_type,ROUND(quarter_hours/4.0,2) AS hours,status
                 FROM leave_entries
                WHERE employee_id=ANY($1::int[])
                  AND leave_date BETWEEN $2::date AND $3::date
                ORDER BY employee_id,leave_date,id`,
              [visibleIds, period.pay_period_start, period.pay_period_end],
            ),
            pool.query(
              `SELECT employee_id,to_char(effective_date,'YYYY-MM-DD') AS effective_date_iso,enabled,minutes
                 FROM forced_lunch_setting_history
                WHERE employee_id=ANY($1::int[])
                  AND effective_date <= $2::date
                ORDER BY employee_id,effective_date,id`,
              [visibleIds, period.pay_period_end],
            ),
            pool.query(
              `SELECT employee_id,to_char(work_date,'YYYY-MM-DD') AS work_date_iso,active
                 FROM forced_lunch_waivers
                WHERE employee_id=ANY($1::int[])
                  AND work_date BETWEEN $2::date AND $3::date
                  AND active=TRUE
                ORDER BY employee_id,work_date,id`,
              [visibleIds, period.pay_period_start, period.pay_period_end],
            ),
          ]);

          const groupByEmployee = rows => {
            const grouped = new Map();
            for (const item of rows) {
              const id = Number(item.employee_id);
              if (!grouped.has(id)) grouped.set(id, []);
              grouped.get(id).push(item);
            }
            return grouped;
          };
          const entriesByEmployee = groupByEmployee(entriesResult.rows);
          const leaveByEmployee = groupByEmployee(leaveResult.rows);
          const lunchSettingsByEmployee = groupByEmployee(lunchSettingsResult.rows);
          const lunchWaiversByEmployee = groupByEmployee(lunchWaiverResult.rows);

          for (const row of visible) {
            const id = Number(row.id);
            const summary = summarizeTimecard({
              entries: entriesByEmployee.get(id) || [],
              leaveEntries: leaveByEmployee.get(id) || [],
              payPeriodStart: period.pay_period_start,
              forcedLunchSettings: lunchSettingsByEmployee.get(id) || [],
              lunchWaivers: lunchWaiversByEmployee.get(id) || [],
              weeklyHoursCap: row.weekly_hours_cap,
              weeklyHoursCapHistory: weeklyCapHistory.get(id) || [],
              weeklyCapExtraHours: extrasByEmployee.get(id) || [0,0],
            });
            row.total_hours = summary.period.gross_worked_hours;
            row.payable_hours = summary.period.total_paid_hours;
          }
        }

        return res.json({
          pay_period_start: period.pay_period_start,
          pay_period_end: period.pay_period_end,
          employees: visible,
        });
      } catch (err) {
        console.error(err);
        return res.status(err.statusCode || 500).json({ error: err.message || 'Supervisor status error' });
      }
    },
  );

  router.get(
    '/supervisor/change-requests',
    requireUser,
    requireAnyPermission('approve_punch_correction'),
    async (req, res) => {
      try {
        const result = await pool.query(
          `SELECT
             tcr.*,
             e.first_name,
             e.last_name,
             d.name AS department,
             to_char(tcr.requested_clock_in,'MM/DD/YYYY HH12:MI AM') AS requested_clock_in_display,
             to_char(tcr.requested_clock_out,'MM/DD/YYYY HH12:MI AM') AS requested_clock_out_display,
             to_char(tcr.created_at,'MM/DD/YYYY HH12:MI AM') AS created_at_display
           FROM time_change_requests tcr
           LEFT JOIN time_entries te ON te.id=tcr.time_entry_id
           JOIN employees e ON e.id=tcr.employee_id
           LEFT JOIN departments d ON d.id=e.department_id
           WHERE tcr.status='pending'
             AND (tcr.time_entry_id IS NULL OR te.deleted_at IS NULL)
           ORDER BY tcr.created_at`,
        );
        const visible=[];
        for(const row of result.rows){
          if(await canAccessEmployee(req.user,row.employee_id,['approve_punch_correction'])) visible.push(row);
        }
        return res.json(visible);
      } catch (err) {
        console.error(err);
        return res.status(500).json({ error: 'Change request lookup failed' });
      }
    },
  );

  router.post(
    '/supervisor/approve-change-request',
    requireUser,
    requireAnyPermission('approve_punch_correction'),
    async (req, res) => {
      let client = null;
      try {
        const requestId = parsePositiveInt(req.body?.request_id, 'change request');
        const supervisorNote = String(req.body?.supervisor_note || '').trim();
        if (supervisorNote.length > 1000) {
          return res.status(400).json({ error: 'Supervisor note must be 1000 characters or less' });
        }

        const target = await pool.query(
          `SELECT employee_id,status FROM time_change_requests WHERE id=$1`,
          [requestId],
        );
        if (!target.rows.length) return res.status(404).json({ error: 'Request not found' });
        if (target.rows[0].status !== 'pending') {
          return res.status(409).json({ error: 'This change request has already been reviewed' });
        }
        if (!(await canAccessEmployee(req.user, target.rows[0].employee_id, ['approve_punch_correction']))) {
          return res.status(403).json({ error: 'Access denied' });
        }

        client = await pool.connect();
        await client.query('BEGIN');
        await lockEmployeeMutation(client,target.rows[0].employee_id);
        if(!await canAccessEmployee(req.user,target.rows[0].employee_id,['approve_punch_correction'],client,{lockActor:true}))throw Object.assign(new Error('Employee scope changed; refresh and retry'),{statusCode:403});
        const requestResult = await client.query(
          `SELECT * FROM time_change_requests WHERE id=$1 FOR UPDATE`,
          [requestId],
        );
        const request = requestResult.rows[0] || null;
        if (!request) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Request not found' });
        }
        if (request.status !== 'pending') {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'This change request has already been reviewed' });
        }

        let existing = null;
        if (request.time_entry_id != null) {
          const existingResult = await client.query(
            `SELECT *
               FROM time_entries
              WHERE id=$1
                AND employee_id=$2
                AND deleted_at IS NULL
              FOR UPDATE`,
            [request.time_entry_id, request.employee_id],
          );
          existing = existingResult.rows[0] || null;
          if (!existing) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Original time entry not found' });
          }
        }

        const newClockIn = request.requested_clock_in ?? existing?.clock_in ?? null;
        const newClockOut = request.requested_clock_out ?? existing?.clock_out ?? null;
        if (!newClockIn) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'Clock in is required' });
        }
        if (!existing && !newClockOut) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'Clock out is required for a missing workday request' });
        }

        const parsedIn = parseTimestamp(newClockIn, 'clock in');
        if (newClockOut != null) {
          const parsedOut = parseTimestamp(newClockOut, 'clock out');
          if (parsedOut <= parsedIn) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Clock out must be after clock in' });
          }
        }

        const affectedApprovals=await requireReopenForFinalized({
          db:client,
          user:req.user,
          employeeId:request.employee_id,
          timestamps:[
            existing?.clock_in,
            existing?.clock_out,
            newClockIn,
            newClockOut,
          ],
          canAccessEmployee,
        });

        let updatedEntry;
        if (existing) {
          await client.query(
            `INSERT INTO time_entry_audit(
               time_entry_id,changed_by_employee_id,old_clock_in,old_clock_out,
               new_clock_in,new_clock_out,reason
             ) VALUES($1,$2,$3,$4,$5,$6,$7)`,
            [
              existing.id,
              req.user.id,
              existing.clock_in,
              existing.clock_out,
              newClockIn,
              newClockOut,
              request.employee_reason,
            ],
          );

          updatedEntry = await client.query(
            `UPDATE time_entries
                SET clock_in=$1,
                    clock_out=$2,
                    pending_clock_in=NULL,
                    pending_clock_out=NULL,
                    status=CASE WHEN $2::timestamp IS NULL THEN 'open' ELSE 'closed' END
              WHERE id=$3
                AND deleted_at IS NULL
              RETURNING *`,
            [newClockIn, newClockOut, existing.id],
          );
          if (!updatedEntry.rows.length) throw new Error('Time entry changed while request was being approved');
        } else {
          const overlap = await client.query(
            `SELECT id
               FROM time_entries
              WHERE employee_id=$1
                AND deleted_at IS NULL
                AND clock_in < $3::timestamp
                AND COALESCE(clock_out,clock_in::date + INTERVAL '1 day') > $2::timestamp
              LIMIT 1
              FOR UPDATE`,
            [request.employee_id, newClockIn, newClockOut],
          );
          if (overlap.rows.length) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              error: 'The requested missing time overlaps an existing punch. Edit the existing punch instead.',
            });
          }

          updatedEntry = await client.query(
            `INSERT INTO time_entries(employee_id,clock_in,clock_out,notes,status)
             VALUES($1,$2,$3,$4,'closed')
             RETURNING *`,
            [
              request.employee_id,
              newClockIn,
              newClockOut,
              `Created from approved missing time request #${request.id}`,
            ],
          );

          await client.query(
            `INSERT INTO time_entry_audit(
               time_entry_id,changed_by_employee_id,old_clock_in,old_clock_out,
               new_clock_in,new_clock_out,reason
             ) VALUES($1,$2,NULL,NULL,$3,$4,$5)`,
            [
              updatedEntry.rows[0].id,
              req.user.id,
              newClockIn,
              newClockOut,
              request.employee_reason,
            ],
          );
        }

        const invalidated=await invalidateApprovals(client,affectedApprovals);

        const reviewed = await client.query(
          `UPDATE time_change_requests
              SET status='approved',supervisor_id=$1,supervisor_note=$2,reviewed_at=NOW()
            WHERE id=$3 AND status='pending'
            RETURNING id`,
          [req.user.id, supervisorNote, requestId],
        );
        if (!reviewed.rows.length) throw new Error('Change request was reviewed by another request');

        await client.query('COMMIT');
        await audit(req.user.id, existing ? 'approve_time_change_request' : 'approve_missing_time_request', 'time_change_request', requestId, {
          employee_id: request.employee_id,
          time_entry_id: updatedEntry.rows[0].id,
          created_new_entry: !existing,
          invalidated_approval_ids: invalidated.map((row) => row.id),
        },client);
        return res.json({
          message: existing ? 'Request approved' : 'Missing time request approved and punch created',
          entry: updatedEntry.rows[0],
        });
      } catch (err) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
        if (err.code === '23P01') {
          return res.status(409).json({ error: 'This change would overlap another time entry for the employee.' });
        }
        if (err.code === '23505') {
          return res.status(409).json({ error: 'This change would create a second open punch for the employee' });
        }
        if (err.code === '23514') {
          return res.status(400).json({ error: 'Clock out must be after clock in' });
        }
        console.error(err);
        return res.status(500).json({ error: 'Approve request error' });
      } finally {
        if (client) client.release();
      }
    },
  );

  router.post(
    '/supervisor/deny-change-request',
    requireUser,
    requireAnyPermission('approve_punch_correction'),
    async (req, res) => {
      let client = null;
      try {
        const requestId = parsePositiveInt(req.body?.request_id, 'change request');
        const supervisorNote = String(req.body?.supervisor_note || '').trim();
        if (!supervisorNote) {
          return res.status(400).json({ error: 'A reason is required when denying a punch request' });
        }
        if (supervisorNote.length > 1000) {
          return res.status(400).json({ error: 'Denial reason must be 1000 characters or less' });
        }
        const requestResult = await pool.query(
          `SELECT employee_id,status FROM time_change_requests WHERE id=$1`,
          [requestId],
        );
        if (!requestResult.rows.length) return res.status(404).json({ error: 'Request not found' });
        if (requestResult.rows[0].status !== 'pending') {
          return res.status(409).json({ error: 'This change request has already been reviewed' });
        }
        if (!(await canAccessEmployee(req.user, requestResult.rows[0].employee_id, ['approve_punch_correction']))) {
          return res.status(403).json({ error: 'Access denied' });
        }

        client = await pool.connect();
        await client.query('BEGIN');
        await lockEmployeeMutation(client,requestResult.rows[0].employee_id);
        if(!await canAccessEmployee(req.user,requestResult.rows[0].employee_id,['approve_punch_correction'],client,{lockActor:true}))throw Object.assign(new Error('Employee scope changed; refresh and retry'),{statusCode:403});
        const locked = await client.query(
          `SELECT * FROM time_change_requests WHERE id=$1 FOR UPDATE`,
          [requestId],
        );
        const request = locked.rows[0];
        if (!request || request.status !== 'pending') {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'This change request has already been reviewed' });
        }
        if (request.time_entry_id) {
          await client.query(
            `UPDATE time_entries
                SET pending_clock_in=CASE
                      WHEN pending_clock_in IS NOT DISTINCT FROM $1::timestamp THEN NULL
                      ELSE pending_clock_in END,
                    pending_clock_out=CASE
                      WHEN pending_clock_out IS NOT DISTINCT FROM $2::timestamp THEN NULL
                      ELSE pending_clock_out END
              WHERE id=$3 AND employee_id=$4 AND deleted_at IS NULL`,
            [request.requested_clock_in,request.requested_clock_out,
              request.time_entry_id,request.employee_id],
          );
        }
        const denied = await client.query(
          `UPDATE time_change_requests
              SET status='denied',supervisor_id=$1,supervisor_note=$2,reviewed_at=NOW()
            WHERE id=$3 AND status='pending'
            RETURNING id`,
          [req.user.id, supervisorNote, requestId],
        );
        if (!denied.rows.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'This change request has already been reviewed' });
        }
        await client.query('COMMIT');
        await audit(req.user.id, 'deny_time_change_request', 'time_change_request', requestId, {
          employee_id: requestResult.rows[0].employee_id,
          supervisor_note: supervisorNote,
        },client);
        return res.json({ message: 'Request denied' });
      } catch (err) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
        console.error(err);
        return res.status(500).json({ error: 'Deny request error' });
      } finally {
        if (client) client.release();
      }
    },
  );

  router.get(
    '/supervisor/employee-timecard/:employeeId',
    requireUser,
    requireAnyPermission(
      'view_assigned_employees',
      'view_department_time',
      'view_payroll_records',
    ),
    async (req, res) => {
      try {
        const employeeId = parsePositiveInt(req.params.employeeId, 'employee');
        if (!(await canAccessEmployee(req.user, employeeId, ['view_assigned_employees','view_department_time','view_payroll_records']))) {
          return res.status(403).json({ error: 'Access denied' });
        }
        const period = await getRequestedPayPeriod(req);

        const employeeResult = await pool.query(
          `SELECT e.id,e.employee_number,e.first_name,e.last_name,d.name AS department,e.role,
                  e.forced_lunch_enabled,e.forced_lunch_minutes,e.weekly_hours_cap
             FROM employees e
             LEFT JOIN departments d ON d.id=e.department_id
            WHERE e.id=$1`,
          [employeeId],
        );
        if (!employeeResult.rows.length) return res.status(404).json({ error: 'Employee not found' });

        const [approvalResult, correctionResult, entriesResult, leaveResult, requestsResult] = await Promise.all([
          pool.query(
            `SELECT * FROM pay_period_approvals
              WHERE employee_id=$1 AND pay_period_start=$2::date AND pay_period_end=$3::date
              ORDER BY id DESC LIMIT 1`,
            [employeeId, period.pay_period_start, period.pay_period_end],
          ),
          pool.query(
            `SELECT cr.*,to_char(cr.created_at,'MM/DD/YYYY HH12:MI AM') AS created_at_display
               FROM correction_requests cr
              WHERE cr.employee_id=$1
              ORDER BY cr.created_at DESC LIMIT 10`,
            [employeeId],
          ),
          pool.query(
            `SELECT
               id,EXISTS (SELECT 1 FROM time_entry_audit tea WHERE tea.time_entry_id=time_entries.id) AS was_edited,
               EXISTS (SELECT 1 FROM recurring_generation_entries rge WHERE rge.time_entry_id=time_entries.id) AS system_generated,recurring_resolved_instant(clock_in,clock_in_instant) AS clock_in,recurring_resolved_instant(clock_out,clock_out_instant) AS clock_out,(recurring_resolved_instant(clock_in,clock_in_instant) IS NULL OR (clock_out IS NOT NULL AND recurring_resolved_instant(clock_out,clock_out_instant) IS NULL)) AS dst_unresolved,pending_clock_in,pending_clock_out,
               to_char(clock_in,'YYYY-MM-DD') AS entry_date_iso,
               to_char(clock_in,'MM/DD/YYYY') AS entry_date,
               to_char(clock_in,'HH12:MI AM') AS clock_in_time,
               to_char(clock_in,'HH24:MI') AS clock_in_time_24,
               CASE WHEN clock_out IS NULL THEN NULL ELSE to_char(clock_out,'HH12:MI AM') END AS clock_out_time,
               CASE WHEN clock_out IS NULL THEN NULL ELSE to_char(clock_out,'HH24:MI') END AS clock_out_time_24,
               CASE WHEN clock_out IS NULL THEN NULL ELSE to_char(clock_out,'YYYY-MM-DD') END AS clock_out_date_iso,
               CASE WHEN pending_clock_in IS NULL THEN NULL ELSE to_char(pending_clock_in,'HH12:MI AM') END AS pending_clock_in_time,
               CASE WHEN pending_clock_out IS NULL THEN NULL ELSE to_char(pending_clock_out,'HH12:MI AM') END AS pending_clock_out_time,
               CASE WHEN clock_out IS NOT NULL THEN ROUND((EXTRACT(EPOCH FROM (recurring_resolved_instant(clock_out,clock_out_instant)-recurring_resolved_instant(clock_in,clock_in_instant)))/3600)::numeric,2)
                    WHEN clock_in::date=(NOW() AT TIME ZONE 'America/New_York')::date
                      THEN ROUND((EXTRACT(EPOCH FROM (NOW()-recurring_resolved_instant(clock_in,clock_in_instant)))/3600)::numeric,2)
                    ELSE NULL END AS hours_worked
             FROM time_entries
             WHERE employee_id=$1
               AND deleted_at IS NULL
               AND clock_in >= $2::date
               AND clock_in < ($3::date + INTERVAL '1 day')
             ORDER BY clock_in`,
            [employeeId, period.pay_period_start, period.pay_period_end],
          ),
          pool.query(
            `SELECT id,to_char(leave_date,'YYYY-MM-DD') AS leave_date_iso,
                    to_char(leave_date,'MM/DD/YYYY') AS leave_date_display,
                    leave_type,ROUND(quarter_hours/4.0,2) AS hours,status,note,review_note
               FROM leave_entries
              WHERE employee_id=$1 AND leave_date BETWEEN $2::date AND $3::date
              ORDER BY leave_date,id`,
            [employeeId, period.pay_period_start, period.pay_period_end],
          ),
          pool.query(
            `SELECT tcr.*,
                    to_char(tcr.requested_clock_in,'MM/DD/YYYY HH12:MI AM') AS requested_clock_in_display,
                    to_char(tcr.requested_clock_out,'MM/DD/YYYY HH12:MI AM') AS requested_clock_out_display,
                    to_char(tcr.created_at,'MM/DD/YYYY HH12:MI AM') AS created_at_display,
                    to_char(tcr.reviewed_at,'MM/DD/YYYY HH12:MI AM') AS reviewed_at_display
               FROM time_change_requests tcr
              WHERE tcr.employee_id=$1
              ORDER BY tcr.created_at DESC`,
            [employeeId],
          ),
        ]);

        const lunchSettingsResult = await pool.query(
          `SELECT to_char(effective_date,'YYYY-MM-DD') AS effective_date_iso, enabled, minutes
             FROM forced_lunch_setting_history
            WHERE employee_id=$1
              AND effective_date <= $2::date
            ORDER BY effective_date`,
          [employeeId, period.pay_period_end],
        );

        const lunchWaiverResult = await pool.query(
          `SELECT id,to_char(work_date,'YYYY-MM-DD') AS work_date_iso,reason,source,
                  waived_by_employee_id,created_at,active
             FROM forced_lunch_waivers
            WHERE employee_id=$1
              AND work_date BETWEEN $2::date AND $3::date
              AND active=TRUE
            ORDER BY work_date`,
          [employeeId, period.pay_period_start, period.pay_period_end],
        );

        const lunchRequestResult = await pool.query(
          `SELECT id,to_char(work_date,'YYYY-MM-DD') AS work_date_iso,reason,status,
                  review_note,created_at,reviewed_at
             FROM forced_lunch_waiver_requests
            WHERE employee_id=$1
              AND work_date BETWEEN $2::date AND $3::date
            ORDER BY work_date,created_at`,
          [employeeId, period.pay_period_start, period.pay_period_end],
        );

        const weeklyCapHistory = await fetchWeeklyCapHistory(pool, [employeeId], period.pay_period_end);
        const extrasByEmployee = await fetchWeeklyExtraHours(pool, [employeeId], period.pay_period_start);

        const approval = approvalResult.rows[0] || null;
        const payrollCanEdit =
          userHasPermission(req.user, 'edit_payroll_time');
        const supervisorCanEdit =
          userHasPermission(req.user, 'edit_employee_time') &&
          !approval?.supervisor_approved_at &&
          !approval?.payroll_finalized_at &&
          (!approval || ['open', 'returned_to_employee', 'employee_submitted'].includes(approval.status));

        return res.json({
          employee: employeeResult.rows[0],
          approval,
          can_edit_entries: payrollCanEdit || supervisorCanEdit,
          can_edit_weekly_extra: (userHasPermission(req.user,'approve_timecard') || userHasPermission(req.user,'approve_own_timecard')) && await canAccessEmployee(req.user,employeeId,['approve_timecard']) && !approval?.supervisor_approved_at && !approval?.payroll_finalized_at && (!approval || ['open','employee_submitted','returned_to_employee'].includes(approval.status)),
          edit_mode: payrollCanEdit ? 'payroll' : (supervisorCanEdit ? 'supervisor' : 'locked'),
          correction_requests: correctionResult.rows,
          change_requests: requestsResult.rows,
          leave_entries: leaveResult.rows,
          lunch_waivers: lunchWaiverResult.rows,
          lunch_requests: lunchRequestResult.rows,
          pay_period_start: period.pay_period_start,
          pay_period_end: period.pay_period_end,
          entries: entriesResult.rows,
          recurring_conflict_dates: [...new Set([...await visibleRecurringConflictDays(pool,employeeId,period,entriesResult.rows,leaveResult.rows),...(recurringReviewCheck?await recurringReviewCheck(pool,employeeId,period,{includeFuture:false}):[])])].sort(),
          timecard_summary: summarizeTimecard({
            entries: entriesResult.rows,
            leaveEntries: leaveResult.rows,
            payPeriodStart: period.pay_period_start,
            forcedLunchSettings: lunchSettingsResult.rows,
            lunchWaivers: lunchWaiverResult.rows,
            weeklyHoursCap: employeeResult.rows[0].weekly_hours_cap,
            weeklyHoursCapHistory: weeklyCapHistory.get(employeeId) || [],
            weeklyCapExtraHours: extrasByEmployee.get(employeeId) || [0,0],
          }),
        });
      } catch (err) {
        if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
        console.error(err);
        return res.status(500).json({ error: 'Employee timecard error' });
      }
    },
  );

  router.post(
    '/supervisor/approve-timecard',
    requireUser,
    requireAnyPermission('approve_timecard'),
    async (req, res) => {
      let client = null;
      try {
        const employeeId = parsePositiveInt(req.body?.employee_id, 'employee');
        if (!(await canAccessEmployee(req.user, employeeId, ['approve_timecard']))) {
          return res.status(403).json({ error: 'Access denied' });
        }
        const period = await getRequestedPayPeriod(req);
        client = await pool.connect();
        await client.query('BEGIN');

        await client.query('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE', [employeeId]);
        if(!await canAccessEmployee(req.user,employeeId,['approve_timecard'],client,{lockActor:true}))throw Object.assign(new Error('Employee scope changed; refresh and retry'),{statusCode:403});

        const approvalResult = await client.query(
          `SELECT * FROM pay_period_approvals
            WHERE employee_id=$1 AND pay_period_start=$2::date AND pay_period_end=$3::date
            ORDER BY id DESC LIMIT 1 FOR UPDATE`,
          [employeeId, period.pay_period_start, period.pay_period_end],
        );
        const approval = approvalResult.rows[0] || null;
        if (!approval) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'No submitted timecard found' });
        }
        if (!approval.employee_signed_at || approval.status !== 'employee_submitted') {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'Timecard is not currently awaiting supervisor approval' });
        }
        if (approval.payroll_finalized_at) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'Timecard is already payroll-finalized' });
        }

        const [openPunches, pendingLeave, pendingChanges, pendingLunch] = await Promise.all([
          client.query(
            `SELECT id FROM time_entries
              WHERE employee_id=$1 AND deleted_at IS NULL
                AND clock_in >= $2::date AND clock_in < ($3::date + INTERVAL '1 day')
                AND clock_out IS NULL`,
            [employeeId, period.pay_period_start, period.pay_period_end],
          ),
          client.query(
            `SELECT id FROM leave_entries
              WHERE employee_id=$1 AND leave_date BETWEEN $2::date AND $3::date AND status='pending'`,
            [employeeId, period.pay_period_start, period.pay_period_end],
          ),
          client.query(
            `SELECT tcr.id
               FROM time_change_requests tcr
               LEFT JOIN time_entries te ON te.id=tcr.time_entry_id
              WHERE tcr.employee_id=$1 AND tcr.status='pending'
                AND (tcr.time_entry_id IS NULL OR te.deleted_at IS NULL)
                AND (
                  (te.clock_in >= $2::date AND te.clock_in < ($3::date + INTERVAL '1 day'))
                  OR
                  (tcr.requested_clock_in >= $2::date AND tcr.requested_clock_in < ($3::date + INTERVAL '1 day'))
                  OR
                  (tcr.requested_clock_out >= $2::date AND tcr.requested_clock_out < ($3::date + INTERVAL '1 day'))
                )`,
            [employeeId, period.pay_period_start, period.pay_period_end],
          ),
          client.query(`SELECT id FROM forced_lunch_waiver_requests WHERE employee_id=$1 AND work_date BETWEEN $2::date AND $3::date AND status='pending'`, [employeeId, period.pay_period_start, period.pay_period_end]),
        ]);

        if (openPunches.rows.length || pendingLeave.rows.length || pendingChanges.rows.length || pendingLunch.rows.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            error: 'Resolve open punches and pending leave/change requests before approving the timecard',
            open_punch_count: openPunches.rows.length,
            pending_leave_count: pendingLeave.rows.length,
            pending_change_count: pendingChanges.rows.length,
          });
        }

        await assertRecurringReadyForSignoff(recurringReviewCheck,client,employeeId,period);
        const { summary } = await loadExtraHoursSummary(client, employeeId, period);
        if (summary.period.cap_extra_invalid) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'Approved extra hours exceed worked hours removed by the weekly cap.' });
        }

        const updated = await client.query(
          `UPDATE pay_period_approvals
              SET supervisor_approved_at=NOW(),supervisor_employee_id=$2,supervisor_override_reason=NULL,status='supervisor_approved'
            WHERE id=$1 AND status='employee_submitted' AND employee_signed_at IS NOT NULL
            RETURNING *`,
          [approval.id, req.user.id],
        );
        if (!updated.rows.length) throw new Error('Timecard changed while it was being approved');
        await client.query('COMMIT');

        await audit(req.user.id, 'approve_timecard', 'employee', employeeId, period,client);
        return res.json({ message: 'Timecard approved' });
      } catch (err) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
        console.error(err);
        return res.status(500).json({ error: 'Approve timecard error' });
      } finally {
        if (client) client.release();
      }
    },
  );

  router.post(
    '/supervisor/return-timecard',
    requireUser,
    requireAnyPermission('return_timecard', 'return_to_supervisor', 'edit_payroll_time'),
    async (req, res) => {
      let client = null;
      try {
        const employeeId = parsePositiveInt(req.body?.employee_id, 'employee');
        const supervisorNote = String(req.body?.supervisor_note || '').trim();
        const targetStage = String(req.body?.target_stage || 'employee');
        if (!['employee','supervisor'].includes(targetStage)) {
          return res.status(400).json({ error: 'Return target must be employee or supervisor' });
        }
        if (!(await canAccessEmployee(req.user, employeeId, ['return_timecard','return_to_supervisor','edit_payroll_time']))) {
          return res.status(403).json({ error: 'Access denied' });
        }

        const canReturnFromPayroll =
          userHasPermission(req.user, 'return_to_supervisor');
        if (targetStage === 'supervisor' && !canReturnFromPayroll) {
          return res.status(403).json({ error: 'Only payroll can return a timecard to supervisor review' });
        }

        const period = await getRequestedPayPeriod(req);
        client = await pool.connect();
        await client.query('BEGIN');
        await client.query('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE', [employeeId]);
        if(!await canAccessEmployee(req.user,employeeId,['return_timecard','return_to_supervisor','edit_payroll_time'],client,{lockActor:true}))throw Object.assign(new Error('Employee scope changed; refresh and retry'),{statusCode:403});
        const approvalResult = await client.query(
          `SELECT * FROM pay_period_approvals
            WHERE employee_id=$1 AND pay_period_start=$2::date AND pay_period_end=$3::date
            ORDER BY id DESC LIMIT 1 FOR UPDATE`,
          [employeeId, period.pay_period_start, period.pay_period_end],
        );
        const approval = approvalResult.rows[0] || null;
        if (!approval) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'No timecard found for this pay period' });
        }
        if (approval.payroll_finalized_at) {
          const canReopen =
            userHasPermission(req.user,'reopen_timecard')
            && await canAccessEmployee(req.user,employeeId,['reopen_timecard'],client,{lockActor:true});
          if(!canReopen){
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Reopen permission is required for a payroll-finalized timecard.' });
          }
        }

        const returningToEmployee = targetStage === 'employee';
        const updated = await client.query(
          `UPDATE pay_period_approvals
              SET status=$2,
                  employee_signed_at=CASE WHEN $3::boolean THEN NULL ELSE employee_signed_at END,
                  supervisor_approved_at=NULL,
                  supervisor_employee_id=NULL,
                  supervisor_override_reason=NULL,
                  payroll_finalized_at=NULL,
                  payroll_finalized_by=NULL
            WHERE id=$1
            RETURNING *`,
          [approval.id, returningToEmployee ? 'returned_to_employee' : 'employee_submitted', returningToEmployee],
        );
        if (!updated.rows.length) throw new Error('Timecard changed while it was being returned');

        const returnText = returningToEmployee
          ? 'Timecard returned to employee for correction'
          : 'Timecard returned to supervisor review';
        await client.query(
          `INSERT INTO correction_requests(employee_id,request_text,status,supervisor_response)
           VALUES($1,$2,'returned',$3)`,
          [employeeId, returnText, supervisorNote],
        );
        await client.query('COMMIT');

        await audit(req.user.id, 'return_timecard', 'employee', employeeId, {
          target_stage: targetStage,
          note: supervisorNote,
          pay_period_start: period.pay_period_start,
          pay_period_end: period.pay_period_end,
        },client);
        return res.json({ message: returnText });
      } catch (err) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
        console.error(err);
        return res.status(500).json({ error: 'Return timecard error' });
      } finally {
        if (client) client.release();
      }
    },
  );

  router.post(
    '/supervisor/edit-time-entry',
    requireUser,
    requireAnyPermission('edit_employee_time', 'edit_payroll_time'),
    async (req, res) => {
      let client = null;
      try {
        const timeEntryId = parsePositiveInt(req.body?.time_entry_id, 'time entry');
        const reason = String(req.body?.reason || '').trim();
        if (!reason) return res.status(400).json({ error: 'Reason is required' });
        if (reason.length > 500) return res.status(400).json({ error: 'Reason must be 500 characters or less' });

        const newClockIn = req.body?.new_clock_in;
        const parsedIn = parseTimestamp(newClockIn, 'clock in');
        const finalClockOut = req.body?.new_clock_out && String(req.body.new_clock_out).trim() !== ''
          ? req.body.new_clock_out
          : null;
        if (finalClockOut != null) {
          const parsedOut = parseTimestamp(finalClockOut, 'clock out');
          if (parsedOut <= parsedIn) return res.status(400).json({ error: 'Clock out must be after clock in' });
        }

        client = await pool.connect();
        await client.query('BEGIN');
        await lockEmployeeForRecord(client,'time_entries',timeEntryId);
        if(lockedActor)req.user=await lockedActor(client,req.user);
        const existingResult = await client.query(
          `SELECT *, to_char(clock_in::date, 'YYYY-MM-DD') AS source_date_iso
             FROM time_entries WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
          [timeEntryId],
        );
        const existing = existingResult.rows[0] || null;
        if (!existing) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Time entry not found' });
        }

        if (!(await canEditPunch(client, req.user, existing.employee_id))) {
          await client.query('ROLLBACK');
          return res.status(403).json({ error: 'Access denied' });
        }

        const overlapResult = await client.query(
          `SELECT id
             FROM time_entries
            WHERE employee_id=$1
              AND id<>$2
              AND deleted_at IS NULL
              AND clock_in < COALESCE($4::timestamp, $3::timestamp::date + INTERVAL '1 day')
              AND COALESCE(clock_out, clock_in::date + INTERVAL '1 day') > $3::timestamp
            LIMIT 1
            FOR UPDATE`,
          [existing.employee_id, timeEntryId, newClockIn, finalClockOut],
        );
        if (overlapResult.rows.length) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'This edit would overlap another time entry for the employee.' });
        }

        // App Admin inherits broad capabilities, including edit_payroll_time.
        // A supervisor-side admin edit must not be forced into payroll approval.
        const payrollOverride =
          userHasPermission(req.user, 'edit_payroll_time')
          && !userHasPermission(req.user, 'app_admin');
        // Lock both source and destination cards before any audit or mutation.
        const approvalResult = await client.query(
          `SELECT *,
                  ($2::timestamp >= pay_period_start AND $2::timestamp < (pay_period_end + INTERVAL '1 day')) AS source_period,
                  ($3::timestamp >= pay_period_start AND $3::timestamp < (pay_period_end + INTERVAL '1 day')) AS destination_period
             FROM pay_period_approvals
            WHERE employee_id=$1 AND (
              ($2::timestamp >= pay_period_start AND $2::timestamp < (pay_period_end + INTERVAL '1 day'))
              OR ($3::timestamp >= pay_period_start AND $3::timestamp < (pay_period_end + INTERVAL '1 day')))
            ORDER BY id FOR UPDATE`,
          [existing.employee_id, existing.clock_in, newClockIn],
        );
        const cards = approvalResult.rows;
        const approval = cards.find(card => card.source_period) || null;
        const finalized = cards.filter(card => card.payroll_finalized_at || card.status === 'payroll_finalized');
        if (finalized.length && (!payrollOverride || !userHasPermission(req.user, 'reopen_timecard'))) {
          await client.query('ROLLBACK');
          return res.status(403).json({ error: 'Payroll edit and reopen permissions are required for a finalized timecard.' });
        }
        if (payrollOverride && (
          !approval || !cards.some(card => card.destination_period)
          || cards.some(card => !hasEmployeeSignoffOrOverride(card) || !card.supervisor_approved_at
            || !['supervisor_approved', 'payroll_finalized'].includes(card.status))
        )) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'Payroll editing requires the authorized supervisory approval on every affected timecard.' });
        }

        if (!payrollOverride) {
          const supervisorUnlocked =
            !approval?.supervisor_approved_at &&
            !approval?.payroll_finalized_at &&
            (!approval || ['open', 'returned_to_employee', 'employee_submitted'].includes(approval.status));
          if (!supervisorUnlocked) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              error: 'This timecard is locked for supervisor editing. Return it to the correct stage before making changes.',
            });
          }
          const configResult = await client.query(
            `SELECT MAX(CASE WHEN key='pay_period_start_date' THEN value END)::date AS anchor_date,
                    MAX(CASE WHEN key='pay_period_length_days' THEN value END)::int AS period_days
               FROM settings`,
          );
          const config = configResult.rows[0];
          const sourcePeriod = resolvePayPeriod({
            anchorDate: config?.anchor_date,
            periodDays: config?.period_days,
            targetDate: existing.source_date_iso,
          });
          const periodBoundary = await client.query(
            `SELECT ($1::timestamp >= $2::date
                     AND $1::timestamp < ($3::date + INTERVAL '1 day')) AS within_source_period`,
            [newClockIn, sourcePeriod.pay_period_start, sourcePeriod.pay_period_end],
          );
          if (!periodBoundary.rows[0]?.within_source_period) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Supervisor edits cannot move an entry to a different pay period; payroll must make that correction.' });
          }
        }

        await client.query(
          `INSERT INTO time_entry_audit(
             time_entry_id,changed_by_employee_id,old_clock_in,old_clock_out,new_clock_in,new_clock_out,reason
           ) VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [timeEntryId, req.user.id, existing.clock_in, existing.clock_out, newClockIn, finalClockOut, reason],
        );

        const result = await client.query(
          `UPDATE time_entries
              SET clock_in=$1,
                  clock_out=$2,
                  status=CASE WHEN $2::timestamp IS NULL THEN 'open' ELSE 'closed' END
            WHERE id=$3 AND deleted_at IS NULL
            RETURNING *`,
          [newClockIn, finalClockOut, timeEntryId],
        );
        if (!result.rows.length) throw new Error('Time entry changed while it was being edited');

        const invalidated = await client.query(
          `UPDATE pay_period_approvals
              SET supervisor_approved_at=NULL,
                  supervisor_employee_id=NULL,
                  supervisor_override_reason=NULL,
                  payroll_finalized_at=NULL,
                  payroll_finalized_by=NULL,
                  status=CASE WHEN employee_signed_at IS NULL THEN 'open' ELSE 'employee_submitted' END
            WHERE employee_id=$1
              AND (
                ($2::timestamp >= pay_period_start AND $2::timestamp < (pay_period_end + INTERVAL '1 day'))
                OR
                ($3::timestamp >= pay_period_start AND $3::timestamp < (pay_period_end + INTERVAL '1 day'))
              )
            RETURNING id`,
          [existing.employee_id, existing.clock_in, newClockIn],
        );
        await client.query('COMMIT');

        await audit(
          req.user.id,
          payrollOverride ? 'payroll_edit_time_entry' : 'supervisor_edit_time_entry',
          'time_entry',
          timeEntryId,
          { reason, invalidated_approval_ids: invalidated.rows.map((row) => row.id), reopened_finalized_card_ids: finalized.map(card => card.id) },
          client,
        );
        return res.json({ message: 'Time entry updated', entry: result.rows[0] });
      } catch (err) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
        if (err.code === '23P01') {
          return res.status(409).json({ error: 'This edit would overlap another time entry for the employee.' });
        }
        if (err.code === '23505') {
          return res.status(409).json({ error: 'This edit would create a second open punch for the employee' });
        }
        if (err.code === '23514') {
          return res.status(400).json({ error: 'Clock out must be after clock in' });
        }
        console.error(err);
        return res.status(500).json({ error: 'Edit time entry error' });
      } finally {
        if (client) client.release();
      }
    },
  );

  router.get(
    '/supervisor/time-entry-audit/:timeEntryId',
    requireUser,
    requireAnyPermission('view_timeclock_audit'),
    async (req, res) => {
      try {
        const timeEntryId = parsePositiveInt(req.params.timeEntryId, 'time entry');
        const entryResult = await pool.query(`SELECT employee_id FROM time_entries WHERE id=$1`, [timeEntryId]);
        if (!entryResult.rows.length) return res.status(404).json({ error: 'Time entry not found' });
        if (!(await canAccessEmployee(req.user, entryResult.rows[0].employee_id, ['view_timeclock_audit']))) {
          return res.status(403).json({ error: 'Access denied' });
        }

        const result = await pool.query(
          `SELECT tea.*,
                  changer.first_name AS changed_by_first_name,
                  changer.last_name AS changed_by_last_name,
                  to_char(tea.old_clock_in,'MM/DD/YYYY HH12:MI AM') AS old_clock_in_display,
                  CASE WHEN tea.old_clock_out IS NULL THEN NULL ELSE to_char(tea.old_clock_out,'MM/DD/YYYY HH12:MI AM') END AS old_clock_out_display,
                  to_char(tea.new_clock_in,'MM/DD/YYYY HH12:MI AM') AS new_clock_in_display,
                  CASE WHEN tea.new_clock_out IS NULL THEN NULL ELSE to_char(tea.new_clock_out,'MM/DD/YYYY HH12:MI AM') END AS new_clock_out_display,
                  to_char(tea.created_at,'MM/DD/YYYY HH12:MI AM') AS changed_at_display
             FROM time_entry_audit tea
             LEFT JOIN employees changer ON changer.id=tea.changed_by_employee_id
            WHERE tea.time_entry_id=$1
            ORDER BY tea.created_at DESC`,
          [timeEntryId],
        );
        return res.json({ time_entry_id: timeEntryId, audit: result.rows });
      } catch (err) {
        if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
        console.error(err);
        return res.status(500).json({ error: 'Audit history error' });
      }
    },
  );

  return router;
}

module.exports = { createSupervisorRouter, parsePositiveInt, parseTimestamp };


