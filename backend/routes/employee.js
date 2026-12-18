'use strict';

const express = require('express');
const {writePunchAudit}=require('../lib/punch-audit');
const {writeAudit}=require('../lib/audit-log');
const {lockEmployeeMutation}=require('../lib/employee-mutation-lock');
const {visibleRecurringConflictDays,assertRecurringReadyForSignoff}=require('../lib/recurring-generation-conflicts');
const { canEditPunch, hasPayrollOverride } = require('../lib/punch-edit-authority');
const { summarizeTimecard } = require('../lib/timecard-summary');
const { fetchWeeklyCapHistory } = require('../lib/weekly-cap-history');
const { fetchWeeklyExtraHours } = require('../lib/weekly-cap-extra-hours');
const { insertPunchIntoSequence, replaceDayPunchSequence } = require('../lib/punch-sequence');
const { parsePunchEvent, resolveCorrection, WALL_COLUMNS, findPunchOverlap } = require('../lib/punch-timestamps');
const { createApproveSinglePunchHandler } = require('../lib/approve-single-punch');
const { userHasPermission } = require('../lib/permissions');
const {
  requireReopenForFinalized,
  assertNoPendingPunchCorrections,
  invalidateApprovals,
} = require('../lib/payroll-approval-lock');

function validDate(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

async function canDirectEditEmployee(pool, user, employeeId) {
  return canEditPunch(pool, user, employeeId, 'add');
}

async function approvalForTimestamp(db, employeeId, timestamp, lock = false) {
  return db.query(
    `SELECT *
       FROM pay_period_approvals
      WHERE employee_id=$1
        AND $2::timestamp >= pay_period_start
        AND $2::timestamp < (pay_period_end + INTERVAL '1 day')
      ORDER BY id DESC
      LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [employeeId, timestamp],
  );
}

function createEmployeeRouter({ requireUser, requireAnyPermission, pool, audit, canAccessEmployee, getRequestedPayPeriod, recurringReviewCheck=null,lockedActor=null }) {
  const router = express.Router();

  router.post('/submit-timecard', requireUser, requireAnyPermission('submit_timecard'), async (req, res) => {
    let client;
    try {
      const period = await getRequestedPayPeriod(req);
      client = await pool.connect();
      await client.query('BEGIN');
      // Serialize signing with a normal clock-in for the same employee.
      await client.query('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE', [req.user.id]);
      if(lockedActor){req.user=await lockedActor(client,req.user);if(!userHasPermission(req.user,'submit_timecard'))throw Object.assign(new Error('Submit permission removed'),{statusCode:403});}

      const openPunches = await client.query(
        `SELECT id
           FROM time_entries
          WHERE employee_id=$1
            AND deleted_at IS NULL
            AND clock_in >= $2::date
            AND clock_in < ($3::date + INTERVAL '1 day')
            AND clock_out IS NULL`,
        [req.user.id, period.pay_period_start, period.pay_period_end],
      );
      if (openPunches.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Clock out before submitting your timecard' });
      }

      const existingApproval = await client.query(
        `SELECT *
           FROM pay_period_approvals
          WHERE employee_id=$1
            AND pay_period_start=$2::date
            AND pay_period_end=$3::date
          ORDER BY id DESC
          LIMIT 1
          FOR UPDATE`,
        [req.user.id, period.pay_period_start, period.pay_period_end],
      );

      const existing = existingApproval.rows[0] || null;
      if (existing && (existing.supervisor_approved_at || existing.payroll_finalized_at ||
          !['open', 'returned_to_employee', 'employee_submitted'].includes(existing.status))) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'This timecard must be returned before it can be signed.' });
      }
      if (existing?.employee_signed_at && existing.status !== 'returned_to_employee') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'This timecard is already signed. It must be returned to you before it can be submitted again.',
        });
      }

      await assertNoPendingPunchCorrections(client,req.user.id,period);
      await assertRecurringReadyForSignoff(recurringReviewCheck,client,req.user.id,period);
      if (existing) {
        await client.query(
          `UPDATE pay_period_approvals
              SET employee_signed_at=NOW(),
                  supervisor_approved_at=NULL,
                  supervisor_employee_id=NULL,
                  supervisor_override_reason=NULL,
                  payroll_finalized_at=NULL,
                  payroll_finalized_by=NULL,
                  status='employee_submitted'
            WHERE id=$1`,
          [existing.id],
        );
      } else {
        await client.query(
          `INSERT INTO pay_period_approvals(
             employee_id,pay_period_start,pay_period_end,employee_signed_at,status
           ) VALUES($1,$2,$3,NOW(),'employee_submitted')`,
          [req.user.id, period.pay_period_start, period.pay_period_end],
        );
      }

      await writeAudit(client,req.user.id,'submit_timecard','employee',req.user.id,{...period,previous_approval:existing});
      await client.query('COMMIT');
      return res.json({ message: 'Timecard submitted successfully' });
    } catch (err) {
      if(client)await client.query('ROLLBACK').catch(() => {});
      if(err.statusCode)return res.status(err.statusCode).json({error:err.message});
      console.error(err);
      return res.status(500).json({ error: 'Submit timecard error' });
    } finally {
      if(client)client.release();
    }
  });

  // Employees may retract their own sign-off only before supervisor approval.
  router.post('/employee/unlock-timecard', requireUser, requireAnyPermission('submit_timecard'), async (req, res) => {
    let client;
    try {
      const period = await getRequestedPayPeriod(req);
      client = await pool.connect();
      await client.query('BEGIN');
      await client.query('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE', [req.user.id]);
      if(lockedActor){req.user=await lockedActor(client,req.user);if(!userHasPermission(req.user,'submit_timecard'))throw Object.assign(new Error('Submit permission removed'),{statusCode:403});}
      const existingResult = await client.query(
        `SELECT *
           FROM pay_period_approvals
          WHERE employee_id=$1 AND pay_period_start=$2::date AND pay_period_end=$3::date
          ORDER BY id DESC LIMIT 1 FOR UPDATE`,
        [req.user.id, period.pay_period_start, period.pay_period_end],
      );
      const approval = existingResult.rows[0];
      if (!approval || approval.status !== 'employee_submitted' || !approval.employee_signed_at ||
          approval.supervisor_approved_at || approval.payroll_finalized_at) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Only a signed timecard awaiting supervisor approval can be unlocked by the employee.' });
      }
      await client.query(
        `UPDATE pay_period_approvals
            SET status='returned_to_employee',employee_signed_at=NULL
          WHERE id=$1`,
        [approval.id],
      );
      await writeAudit(client,req.user.id,'employee_unlock_timecard','employee',req.user.id,{...period,previous_approval:approval});
      await client.query('COMMIT');
      return res.json({ message: 'Timecard unlocked; please sign again when finished.' });
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      if(err.statusCode)return res.status(err.statusCode).json({error:err.message});
      console.error(err);
      return res.status(500).json({ error: 'Unlock timecard error' });
    } finally {
      if (client) client.release();
    }
  });

  router.get('/employee/my-timecard', requireUser, requireAnyPermission('view_own_time'), async (req, res) => {
    try {
      const period = await getRequestedPayPeriod(req);

      const approvalResult = await pool.query(
        `SELECT *
           FROM pay_period_approvals
          WHERE employee_id=$1
            AND pay_period_start=$2::date
            AND pay_period_end=$3::date`,
        [req.user.id, period.pay_period_start, period.pay_period_end],
      );

      const entriesResult = await pool.query(
        `SELECT
           id,
           EXISTS (SELECT 1 FROM time_entry_audit tea WHERE tea.time_entry_id=time_entries.id) AS was_edited,
           EXISTS (SELECT 1 FROM recurring_generation_entries rge WHERE rge.time_entry_id=time_entries.id) AS system_generated,
           recurring_resolved_instant(clock_in,clock_in_instant) AS clock_in,
           recurring_resolved_instant(clock_out,clock_out_instant) AS clock_out,(recurring_resolved_instant(clock_in,clock_in_instant) IS NULL OR (clock_out IS NOT NULL AND recurring_resolved_instant(clock_out,clock_out_instant) IS NULL)) AS dst_unresolved,
           pending_clock_in,
           pending_clock_out,
           to_char(clock_in, 'YYYY-MM-DD') AS entry_date_iso,
           to_char(clock_in, 'MM/DD/YYYY') AS entry_date,
           to_char(clock_in, 'HH12:MI AM') AS clock_in_display,
           to_char(clock_in, 'HH24:MI') AS clock_in_24,
           to_char(clock_in,'HH24:MI:SS.MS') AS clock_in_edit_time,
           CASE WHEN clock_out IS NULL THEN NULL ELSE to_char(clock_out, 'HH12:MI AM') END AS clock_out_display,
           CASE WHEN clock_out IS NULL THEN NULL ELSE to_char(clock_out, 'HH24:MI') END AS clock_out_24,
           to_char(clock_out,'HH24:MI:SS.MS') AS clock_out_edit_time,
           to_char(clock_out,'YYYY-MM-DD') AS clock_out_date_iso,
           CASE WHEN pending_clock_in IS NULL THEN NULL ELSE to_char(pending_clock_in, 'HH12:MI AM') END AS pending_clock_in_display,
           CASE WHEN pending_clock_out IS NULL THEN NULL ELSE to_char(pending_clock_out, 'HH12:MI AM') END AS pending_clock_out_display,
           CASE WHEN clock_out IS NOT NULL THEN ROUND((EXTRACT(EPOCH FROM (recurring_resolved_instant(clock_out,clock_out_instant)-recurring_resolved_instant(clock_in,clock_in_instant))) / 3600)::numeric, 2)
                WHEN clock_in::date=(NOW() AT TIME ZONE 'America/New_York')::date
                  THEN ROUND((EXTRACT(EPOCH FROM (NOW()-recurring_resolved_instant(clock_in,clock_in_instant))) / 3600)::numeric, 2)
                ELSE NULL END AS hours_worked
         FROM time_entries
        WHERE employee_id=$1
          AND deleted_at IS NULL
          AND clock_in >= $2::date
          AND clock_in < ($3::date + INTERVAL '1 day')
        ORDER BY clock_in`,
        [req.user.id, period.pay_period_start, period.pay_period_end],
      );

      const leaveResult = await pool.query(
        `SELECT
           id,
           to_char(leave_date, 'YYYY-MM-DD') AS leave_date_iso,
           to_char(leave_date, 'MM/DD/YYYY') AS leave_date_display,
           leave_type,
           ROUND(quarter_hours / 4.0, 2) AS hours,
           status,
           note,
           review_note
         FROM leave_entries
        WHERE employee_id=$1
          AND leave_date BETWEEN $2::date AND $3::date
        ORDER BY leave_date,id`,
        [req.user.id, period.pay_period_start, period.pay_period_end],
      );

      const requestsResult = await pool.query(
        `SELECT
           tcr.*,
           to_char(tcr.requested_clock_in, 'MM/DD/YYYY HH12:MI AM') AS requested_clock_in_display,
           to_char(tcr.requested_clock_out, 'MM/DD/YYYY HH12:MI AM') AS requested_clock_out_display,
           to_char(tcr.created_at, 'MM/DD/YYYY HH12:MI AM') AS created_at_display,
           to_char(tcr.reviewed_at, 'MM/DD/YYYY HH12:MI AM') AS reviewed_at_display,
           reviewer.first_name AS supervisor_first_name,
           reviewer.last_name AS supervisor_last_name
         FROM time_change_requests tcr
         LEFT JOIN employees reviewer ON reviewer.id=tcr.supervisor_id
        WHERE tcr.employee_id=$1
        ORDER BY tcr.created_at DESC`,
        [req.user.id],
      );

      const lunchSettingsResult = await pool.query(
        `SELECT to_char(effective_date,'YYYY-MM-DD') AS effective_date_iso, enabled, minutes
           FROM forced_lunch_setting_history
          WHERE employee_id=$1
            AND effective_date <= $2::date
          ORDER BY effective_date`,
        [req.user.id, period.pay_period_end],
      );

      const lunchWaiverResult = await pool.query(
        `SELECT id,to_char(work_date,'YYYY-MM-DD') AS work_date_iso,reason,source,
                waived_by_employee_id,created_at,active
           FROM forced_lunch_waivers
          WHERE employee_id=$1
            AND work_date BETWEEN $2::date AND $3::date
            AND active=TRUE
          ORDER BY work_date`,
        [req.user.id, period.pay_period_start, period.pay_period_end],
      );

      const lunchRequestResult = await pool.query(
        `SELECT id,to_char(work_date,'YYYY-MM-DD') AS work_date_iso,reason,status,
                review_note,created_at,reviewed_at
           FROM forced_lunch_waiver_requests
          WHERE employee_id=$1
            AND work_date BETWEEN $2::date AND $3::date
          ORDER BY work_date,created_at`,
        [req.user.id, period.pay_period_start, period.pay_period_end],
      );

      const weeklyCapHistory = await fetchWeeklyCapHistory(pool, [req.user.id], period.pay_period_end);
      const extrasByEmployee = await fetchWeeklyExtraHours(pool,[req.user.id],period.pay_period_start);

      const approval = approvalResult.rows[0] || null;
      const canEditEntries = (!approval?.employee_signed_at || approval?.status === 'returned_to_employee') && !approval?.supervisor_approved_at && !approval?.payroll_finalized_at;

      return res.json({
        employee: req.user,
        pay_period_start: period.pay_period_start,
        pay_period_end: period.pay_period_end,
        approval,
        can_edit_entries: canEditEntries,
        entries: entriesResult.rows,
        recurring_conflict_dates: [...new Set([...await visibleRecurringConflictDays(pool,req.user.id,period,entriesResult.rows,leaveResult.rows),...(recurringReviewCheck?await recurringReviewCheck(pool,req.user.id,period,{includeFuture:false}):[])])].sort(),
        leave_entries: leaveResult.rows,
        lunch_waivers: lunchWaiverResult.rows,
        lunch_requests: lunchRequestResult.rows,
        timecard_summary: summarizeTimecard({
          entries: entriesResult.rows,
          leaveEntries: leaveResult.rows,
          payPeriodStart: period.pay_period_start,
          forcedLunchSettings: lunchSettingsResult.rows,
          lunchWaivers: lunchWaiverResult.rows,
          weeklyHoursCap: req.user.weekly_hours_cap,
          weeklyHoursCapHistory: weeklyCapHistory.get(Number(req.user.id)) || [],
          weeklyCapExtraHours: extrasByEmployee.get(Number(req.user.id)) || [0,0],
        }),
        requests: requestsResult.rows,
      });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ error: 'Employee timecard error' });
    }
  });

  router.get('/employee/denied-change-requests', requireUser, async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT
           tcr.id,tcr.time_entry_id,tcr.requested_clock_in,tcr.requested_clock_out,
           tcr.employee_reason,tcr.supervisor_note,tcr.reviewed_at,tcr.employee_acknowledged_at,
           to_char(tcr.requested_clock_in, 'MM/DD/YYYY HH12:MI AM') AS requested_clock_in_display,
           to_char(tcr.requested_clock_out, 'MM/DD/YYYY HH12:MI AM') AS requested_clock_out_display,
           to_char(tcr.reviewed_at, 'MM/DD/YYYY HH12:MI AM') AS reviewed_at_display,
           reviewer.first_name AS supervisor_first_name,
           reviewer.last_name AS supervisor_last_name
         FROM time_change_requests tcr
         LEFT JOIN employees reviewer ON reviewer.id=tcr.supervisor_id
        WHERE tcr.employee_id=$1
          AND tcr.status='denied'
          AND tcr.employee_acknowledged_at IS NULL
        ORDER BY tcr.reviewed_at DESC NULLS LAST,tcr.id DESC`,
        [req.user.id],
      );
      return res.json(result.rows);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ error: 'Denied punch request lookup failed' });
    }
  });

  router.post('/employee/denied-change-requests/:requestId/acknowledge', requireUser, async (req, res) => {
    try {
      const requestId=Number(req.params.requestId);
      if(!Number.isInteger(requestId)||requestId<=0) return res.status(400).json({error:'Valid punch request is required'});
      const result=await pool.query(
        `UPDATE time_change_requests
            SET employee_acknowledged_at=COALESCE(employee_acknowledged_at,NOW())
          WHERE id=$1 AND employee_id=$2 AND status='denied'
          RETURNING id,employee_acknowledged_at`,
        [requestId,req.user.id],
      );
      if(!result.rows.length) return res.status(404).json({error:'Denied punch request not found'});
      await audit(req.user.id,'acknowledge_denied_punch_request','time_change_request',requestId,{employee_id:req.user.id});
      return res.json({message:'Denied punch request marked reviewed',request:result.rows[0]});
    } catch (err) {
      console.error(err);
      return res.status(500).json({error:'Unable to mark denied punch request reviewed'});
    }
  });

  router.get('/employee/activity-log', requireUser, async (req,res)=>{
    try{
      const requestedEmployeeId=req.query?.employee_id==null||req.query.employee_id===''
        ? Number(req.user.id)
        : Number(req.query.employee_id);
      if(!Number.isInteger(requestedEmployeeId)||requestedEmployeeId<=0) return res.status(400).json({error:'Valid employee is required'});

      if(requestedEmployeeId!==Number(req.user.id)){
        if(typeof canAccessEmployee!=='function'||!(await canAccessEmployee(
          req.user,
          requestedEmployeeId,
          ['view_assigned_employees','view_department_time','view_payroll_records','view_timeclock_audit'],
        ))) return res.status(403).json({error:'Access denied'});
      }

      const targetResult=await pool.query(
        `SELECT e.id,e.employee_number,e.first_name,e.last_name,d.name AS department
           FROM employees e LEFT JOIN departments d ON d.id=e.department_id
          WHERE e.id=$1`,
        [requestedEmployeeId],
      );
      if(!targetResult.rows.length) return res.status(404).json({error:'Employee not found'});
      const requestedLimit=Number(req.query?.limit||200);
      const limit=Number.isInteger(requestedLimit)?Math.min(Math.max(requestedLimit,1),500):200;
      const result=await pool.query(
        `SELECT a.id,a.action,a.target_type,a.target_id,a.details,a.created_at,
                to_char(a.created_at AT TIME ZONE 'America/New_York','MM/DD/YYYY HH12:MI AM') AS created_at_display,
                actor.first_name AS actor_first_name,actor.last_name AS actor_last_name
           FROM timeclock_audit_log a
           LEFT JOIN employees actor ON actor.id=a.actor_employee_id
          WHERE a.action NOT IN ('portal_sso_login','trusted_mobile_session','generate_mobile_pairing_code','redeem_mobile_pairing_code')
            AND (
              (a.target_type='employee' AND a.target_id=$1::text)
              OR a.details->>'employee_id'=$1::text
              OR (a.target_type='time_entry' AND EXISTS (
                SELECT 1 FROM time_entries te WHERE te.id::text=a.target_id AND te.employee_id=$1::int
              ))
              OR (a.target_type='time_change_request' AND EXISTS (
                SELECT 1 FROM time_change_requests tcr WHERE tcr.id::text=a.target_id AND tcr.employee_id=$1::int
              ))
              OR (a.target_type='leave_entry' AND EXISTS (
                SELECT 1 FROM leave_entries le WHERE le.id::text=a.target_id AND le.employee_id=$1::int
              ))
              OR (a.target_type='forced_lunch_waiver_request' AND EXISTS (
                SELECT 1 FROM forced_lunch_waiver_requests flr WHERE flr.id::text=a.target_id AND flr.employee_id=$1::int
              ))
              OR (
                a.target_type='pay_period'
                AND EXISTS (
                  SELECT 1
                    FROM jsonb_array_elements_text(
                      COALESCE(a.details->'finalized_employee_ids','[]'::jsonb)
                    ) AS affected(employee_id)
                   WHERE affected.employee_id=$1::text
                )
              )
            )
          ORDER BY a.created_at DESC,a.id DESC
          LIMIT $2`,
        [requestedEmployeeId,limit],
      );
      return res.json({
        employee:targetResult.rows[0],
        viewing_own_log:requestedEmployeeId===Number(req.user.id),
        logs:result.rows,
      });
    }catch(err){
      console.error(err);
      return res.status(500).json({error:'Activity log lookup failed'});
    }
  });

  router.post(
    '/employee/edit-time-entry',
    requireUser,
    requireAnyPermission('request_punch_correction'),
    (_req, res) => res.status(403).json({
      error: 'Employee time changes must be submitted for supervisor approval',
    }),
  );

  router.post(
    '/employee/request-time-change',
    requireUser,
    requireAnyPermission('request_punch_correction'),
    async (req, res) => {
      const rawEntryId = req.body?.time_entry_id;
      const hasEntryId = rawEntryId !== null && rawEntryId !== undefined && String(rawEntryId).trim() !== '';
      const entryId = hasEntryId ? Number(rawEntryId) : null;
      const requestedPunch = req.body?.requested_punch || null;
      const requestedClockIn = req.body?.requested_clock_in || null;
      const requestedClockOut = req.body?.requested_clock_out || null;
      const reason = String(req.body?.employee_reason || '').trim();

      if (hasEntryId && (!Number.isInteger(entryId) || entryId <= 0)) {
        return res.status(400).json({ error: 'Valid time entry is required' });
      }
      if (!requestedPunch && !requestedClockIn && !requestedClockOut) {
        return res.status(400).json({ error: 'Enter a punch date and time' });
      }
      if (!reason) return res.status(400).json({ error: 'Reason is required' });
      if (reason.length > 1000) return res.status(400).json({ error: 'Reason must be 1000 characters or less' });

      let client,committed=false;
      try {
        client=await pool.connect();
        await client.query('BEGIN');
        await lockEmployeeMutation(client,req.user.id);
        // Add Punch requests are stored as one independent punch event.
        // Approval inserts that timestamp into the day's chronological event
        // stream and rebuilds the in/out pairing.
        if (requestedPunch) {
          const punch = parsePunchEvent(requestedPunch);
          const approvalResult = await approvalForTimestamp(client, req.user.id, punch.timestamp);
          const approval = approvalResult.rows[0] || null;
          if (approval?.employee_signed_at && approval.status !== 'returned_to_employee') {
            return res.status(409).json({
              error: 'This timecard is signed and locked. Your supervisor must return it before you can request another change.',
            });
          }

          const actualDuplicate = await client.query(
            `SELECT id
               FROM time_entries
              WHERE employee_id=$1
                AND deleted_at IS NULL
                AND (recurring_resolved_instant(clock_in,clock_in_instant)=$2::timestamptz OR recurring_resolved_instant(clock_out,clock_out_instant)=$2::timestamptz)
              LIMIT 1`,
            [req.user.id, punch.instant],
          );
          if (actualDuplicate.rows.length) return res.status(409).json({ error: 'That punch already exists' });

          const pendingDuplicate = await client.query(
            `SELECT id
               FROM time_change_requests
              WHERE employee_id=$1
                AND time_entry_id IS NULL
                AND status='pending'
                AND recurring_resolved_instant(requested_clock_in,requested_clock_in_instant)=$2::timestamptz
                AND requested_clock_out IS NULL
              LIMIT 1`,
            [req.user.id, punch.instant],
          );
          if (pendingDuplicate.rows.length) return res.status(409).json({ error: 'That punch request is already pending' });

          const inserted = await client.query(
            `INSERT INTO time_change_requests(
               employee_id,time_entry_id,requested_clock_in,requested_clock_out,employee_reason,status,requested_clock_in_instant
             ) VALUES($1,NULL,$2,NULL,$3,'pending',$4)
             RETURNING id`,
            [req.user.id, punch.timestamp, reason, punch.instant],
          );
          await client.query('COMMIT');committed=true;
          await audit(req.user.id, 'request_single_punch', 'time_change_request', inserted.rows[0].id, {
            requested_punch: requestedPunch,
          },client);
          return res.json({
            message: 'Punch request received and waiting for supervisor approval',
            request_id: inserted.rows[0].id,
          });
        }

        let entry = null;
        if (hasEntryId) {
          const entryResult = await client.query(
            `SELECT ${WALL_COLUMNS} FROM time_entries WHERE id=$1 AND deleted_at IS NULL`,
            [entryId],
          );
          if (!entryResult.rows.length) return res.status(404).json({ error: 'Time entry not found' });
          entry = entryResult.rows[0];
          if (Number(entry.employee_id) !== Number(req.user.id)) return res.status(403).json({ error: 'Cannot modify another employee' });
        } else if (!requestedClockIn || !requestedClockOut) {
          return res.status(400).json({ error: 'Clock in and clock out are both required for the older missing-workday form' });
        }

        const pair = resolveCorrection({entry,clockIn:requestedClockIn,clockOut:requestedClockOut,requireOut:!entry});
        const requestedInWall=requestedClockIn?pair.clock_in:null, requestedOutWall=requestedClockOut?pair.clock_out:null;
        const requestedInInstant=requestedClockIn?pair.clock_in_instant:null, requestedOutInstant=requestedClockOut?pair.clock_out_instant:null;
        const approvalResult = await approvalForTimestamp(client, req.user.id, pair.clock_in);
        const approval = approvalResult.rows[0] || null;
        if (approval?.employee_signed_at && approval.status !== 'returned_to_employee') {
          return res.status(409).json({
            error: 'This timecard is signed and locked. Your supervisor must return it before you can request another change.',
          });
        }

        const duplicate = await client.query(
          `SELECT id
             FROM time_change_requests
            WHERE employee_id=$1
              AND status='pending'
              AND time_entry_id IS NOT DISTINCT FROM $2::int
              AND recurring_resolved_instant(requested_clock_in,requested_clock_in_instant) IS NOT DISTINCT FROM $3::timestamptz
              AND recurring_resolved_instant(requested_clock_out,requested_clock_out_instant) IS NOT DISTINCT FROM $4::timestamptz
            LIMIT 1`,
          [req.user.id, entryId, requestedInInstant, requestedOutInstant],
        );
        if (duplicate.rows.length) return res.status(409).json({ error: 'That punch request is already pending' });

        const inserted = await client.query(
            `INSERT INTO time_change_requests(
               employee_id,time_entry_id,requested_clock_in,requested_clock_out,employee_reason,status,requested_clock_in_instant,requested_clock_out_instant
             ) VALUES($1,$2,$3,$4,$5,'pending',$6,$7)
             RETURNING id`,
            [req.user.id, entryId, requestedInWall, requestedOutWall, reason, requestedInInstant, requestedOutInstant],
          );

          if (entry && entry.clock_out == null && requestedClockOut) {
            await client.query(
              `UPDATE time_entries
                  SET pending_clock_out=$1::timestamp
                WHERE id=$2 AND employee_id=$3 AND deleted_at IS NULL AND clock_out IS NULL`,
              [requestedOutWall, entry.id, req.user.id],
            );
          }
          if (entry && entry.clock_in == null && requestedClockIn) {
            await client.query(
              `UPDATE time_entries
                  SET pending_clock_in=$1::timestamp
                WHERE id=$2 AND employee_id=$3 AND deleted_at IS NULL AND clock_in IS NULL`,
              [requestedInWall, entry.id, req.user.id],
            );
          }
          await client.query('COMMIT');committed=true;
        await audit(req.user.id, hasEntryId ? 'request_time_change' : 'request_missing_time', 'time_change_request', inserted.rows[0].id, {
          time_entry_id: entryId,
          requested_clock_in: requestedClockIn,
          requested_clock_out: requestedClockOut,
        },client);
        return res.json({
          message: hasEntryId ? 'Time change request submitted' : 'Missing time request submitted',
          request_id: inserted.rows[0].id,
        });
      } catch (err) {
        if (err.statusCode) return res.status(err.statusCode).json({error:err.message});
        if (err.code === '23514') {
          return res.status(400).json({ error: 'Clock out must be after clock in. Check AM/PM and the date.' });
        }
        console.error(err);
        return res.status(500).json({ error: 'Time change request error' });
      }finally{if(client){if(!committed)await client.query('ROLLBACK').catch(()=>{});client.release();}}
    },
  );

  router.post(
    '/employee/withdraw-time-change',
    requireUser,
    requireAnyPermission('withdraw_own_pending_request'),
    async (req,res)=>{
      const requestId=Number(req.body?.request_id);
      const reason=String(req.body?.reason||'').trim()||null;
      if(!Number.isInteger(requestId)||requestId<=0){
        return res.status(400).json({error:'Valid change request is required'});
      }

      const client=await pool.connect();
      try{
        await client.query('BEGIN');
        await lockEmployeeMutation(client,req.user.id);
        const found=await client.query(
          `SELECT *
             FROM time_change_requests
            WHERE id=$1 AND employee_id=$2
            FOR UPDATE`,
          [requestId,req.user.id],
        );
        if(!found.rows.length){
          await client.query('ROLLBACK');
          return res.status(404).json({error:'Change request not found'});
        }
        const request=found.rows[0];
        if(request.status!=='pending'){
          await client.query('ROLLBACK');
          return res.status(409).json({error:'Only a pending change request can be withdrawn'});
        }

        if(request.time_entry_id){
          await client.query(
            `UPDATE time_entries
                SET pending_clock_in=CASE
                      WHEN pending_clock_in IS NOT DISTINCT FROM $1::timestamp THEN NULL
                      ELSE pending_clock_in
                    END,
                    pending_clock_out=CASE
                      WHEN pending_clock_out IS NOT DISTINCT FROM $2::timestamp THEN NULL
                      ELSE pending_clock_out
                    END
              WHERE id=$3 AND employee_id=$4 AND deleted_at IS NULL`,
            [request.requested_clock_in,request.requested_clock_out,request.time_entry_id,req.user.id],
          );
        }

        const archived=await client.query(
          `UPDATE time_change_requests
              SET status='withdrawn',
                  archived_at=NOW(),
                  archived_by_employee_id=$1,
                  archive_reason=$2,
                  reviewed_at=NOW()
            WHERE id=$3 AND status='pending'
            RETURNING *`,
          [req.user.id,reason,requestId],
        );
        if(!archived.rows.length){
          await client.query('ROLLBACK');
          return res.status(409).json({error:'Change request is no longer pending'});
        }

        await client.query('COMMIT');
        await audit(req.user.id,'withdraw_time_change_request','time_change_request',requestId,{
          employee_id:req.user.id,
          time_entry_id:request.time_entry_id,
          reason,
        },client);
        return res.json({message:'Change request withdrawn',request:archived.rows[0]});
      }catch(err){
        await client.query('ROLLBACK').catch(()=>{});
        console.error(err);
        return res.status(500).json({error:'Unable to withdraw change request'});
      }finally{
        client.release();
      }
    },
  );

  router.post(
    '/supervisor/replace-day-punches', requireUser,
    requireAnyPermission('add_employee_entry', 'edit_employee_time', 'edit_payroll_time'),
    async (req,res)=>{
      const employeeId=Number(req.body?.employee_id),workDate=String(req.body?.work_date||'').trim(),punches=Array.isArray(req.body?.punches)?req.body.punches:null,reason=String(req.body?.reason||'').trim();
      if(!Number.isInteger(employeeId)||employeeId<=0)return res.status(400).json({error:'Valid employee is required'});
      if(!/^\d{4}-\d{2}-\d{2}$/.test(workDate)||!punches)return res.status(400).json({error:'Valid work date and punch list are required'});
      if(!reason)return res.status(400).json({error:'Reason is required'}); if(reason.length>500)return res.status(400).json({error:'Reason must be 500 characters or less'});
      if(!(await canDirectEditEmployee(pool,req.user,employeeId)))return res.status(403).json({error:'Access denied'});
      const today=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
      if(workDate<today&&punches.length%2)return res.status(409).json({error:'Past dates must have complete in/out punch pairs before saving.'});
      const normalized=[];for(const v of punches){const t=String(v||'').trim();if(!t.startsWith(workDate+' ')||!validDate(t))return res.status(400).json({error:'Every punch must be a valid time on the selected date'});normalized.push(t);}
      const client=await pool.connect();try{await client.query('BEGIN');await lockEmployeeMutation(client,employeeId);if(lockedActor)req.user=await lockedActor(client,req.user);if(!await canDirectEditEmployee(client,req.user,employeeId))throw Object.assign(new Error('Employee scope changed; refresh and retry'),{statusCode:403});const ar=await approvalForTimestamp(client,employeeId,workDate+' 12:00:00',true),approval=ar.rows[0]||null,payrollOverride=hasPayrollOverride(req.user);
        if(payrollOverride&&approval?.payroll_finalized_at&&!userHasPermission(req.user,'reopen_timecard')){await client.query('ROLLBACK');return res.status(403).json({error:'Reopen permission is required for a finalized timecard.'});}
        if(!payrollOverride){const unlocked=!approval?.supervisor_approved_at&&!approval?.payroll_finalized_at&&(!approval||['open','returned_to_employee','employee_submitted'].includes(approval.status));if(!unlocked){await client.query('ROLLBACK');return res.status(409).json({error:'This timecard is locked for supervisor editing. Return it to the correct stage before changing punches.'});}}
        const affected=await requireReopenForFinalized({db:client,user:req.user,employeeId,timestamps:[workDate+' 12:00:00'],canAccessEmployee});
        const result=await replaceDayPunchSequence({client,employeeId,workDate,punches:normalized,actorEmployeeId:req.user.id,reason});const invalidated=await invalidateApprovals(client,affected,req.user.id);await client.query('COMMIT');
        await audit(req.user.id,'replace_day_punches','employee',employeeId,{work_date:workDate,punches:normalized,reason,invalidated_approval_ids:invalidated.map(r=>r.id)},client);return res.json({message:'Day punches updated',entries:result.entries});
      }catch(err){await client.query('ROLLBACK').catch(()=>{});if(err.statusCode)return res.status(err.statusCode).json({error:err.message});if(err.code==='23P01')return res.status(409).json({error:'The final punch sequence overlaps another time entry.'});if(err.code==='23505')return res.status(409).json({error:'The final punch sequence conflicts with another open punch for this employee.'});console.error(err);return res.status(500).json({error:'Unable to update day punches'});}finally{client.release();}
    });

  router.post(
    '/supervisor/add-time-entry',
    requireUser,
    requireAnyPermission('add_employee_entry', 'edit_employee_time', 'edit_payroll_time'),
    async (req, res) => {
      const employeeId = Number(req.body?.employee_id);
      const punchAt = req.body?.punch_at || null;
      const legacyClockIn = req.body?.clock_in || null;
      const legacyClockOut = req.body?.clock_out || null;
      const reason = String(req.body?.reason || '').trim();

      if (!Number.isInteger(employeeId) || employeeId <= 0) return res.status(400).json({ error: 'Valid employee is required' });
      if (!reason) return res.status(400).json({ error: 'Reason is required' });
      if (reason.length > 500) return res.status(400).json({ error: 'Reason must be 500 characters or less' });
      if (!(await canDirectEditEmployee(pool, req.user, employeeId))) return res.status(403).json({ error: 'Access denied' });


      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await lockEmployeeMutation(client,employeeId);
        if(lockedActor)req.user=await lockedActor(client,req.user);
        if(!await canDirectEditEmployee(client,req.user,employeeId))throw Object.assign(new Error('Employee scope changed; refresh and retry'),{statusCode:403});
        const punch=punchAt?parsePunchEvent(punchAt):null;
        const pair=punch?null:resolveCorrection({clockIn:legacyClockIn,clockOut:legacyClockOut});
        const primaryTimestamp=punch?.timestamp||pair.clock_in;
        const payrollOverride=hasPayrollOverride(req.user);
        const approvalResult = await approvalForTimestamp(client, employeeId, primaryTimestamp, true);
        const approval = approvalResult.rows[0] || null;
        if (payrollOverride && approval?.payroll_finalized_at && !userHasPermission(req.user,'reopen_timecard')) {
          await client.query('ROLLBACK');
          return res.status(403).json({ error: 'Reopen permission is required for a finalized timecard.' });
        }
        if (!payrollOverride) {
          const supervisorUnlocked = !approval?.supervisor_approved_at && !approval?.payroll_finalized_at && (!approval || ['open', 'returned_to_employee', 'employee_submitted'].includes(approval.status));
          if (!supervisorUnlocked) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'This timecard is locked for supervisor editing. Return it to the correct stage before adding a punch.' });
          }
        }

        const affectedApprovals=await requireReopenForFinalized({
          db:client,
          user:req.user,
          employeeId,
          timestamps:[primaryTimestamp,pair?.clock_out],
          canAccessEmployee,
        });

        if (!punchAt) {
          const overlapResult = await findPunchOverlap(client,employeeId,null,pair);
          if (overlapResult.rows.length) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'This entry would overlap another time entry for the employee.' });
          }
          const result = await client.query(
            `INSERT INTO time_entries(employee_id,clock_in,clock_out,notes,status,clock_in_instant,clock_out_instant)
             VALUES($1,$2,$3,$4,CASE WHEN $3::timestamp IS NULL THEN 'open' ELSE 'closed' END,$5,$6)
             RETURNING *`,
            [employeeId, pair.clock_in, pair.clock_out, reason,pair.clock_in_instant,pair.clock_out_instant],
          );
          await writePunchAudit(client,result.rows[0].id,req.user.id,null,pair,reason);
          const invalidated=await invalidateApprovals(client,affectedApprovals,req.user.id);
          await client.query('COMMIT');
          await audit(req.user.id, 'add_time_entry_legacy', 'time_entry', result.rows[0].id, {
            employee_id: employeeId,
            reason,
            invalidated_approval_ids:invalidated.map(row=>row.id),
          },client);
          return res.json({ message: 'Time entry added', entry: result.rows[0] });
        }

        const placed = await insertPunchIntoSequence({
          client,
          employeeId,
          punchAt:punch.timestamp,
          punchInstant:punch.instant,
          actorEmployeeId: req.user.id,
          reason,
        });
        const invalidated=await invalidateApprovals(client,affectedApprovals,req.user.id);
        await client.query('COMMIT');
        await audit(req.user.id, 'add_single_punch', 'employee', employeeId, {
          punch_at: punchAt,
          inferred_punch_type: placed.inferred_punch_type,
          reason,
          invalidated_approval_ids: invalidated.map((row) => row.id),
        },client);
        return res.json({
          message: `Punch added as ${placed.inferred_punch_type === 'clock_out' ? 'clock out' : 'clock in'}`,
          inferred_punch_type: placed.inferred_punch_type,
          entries: placed.entries,
        });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
        if (err.code === '23P01') return res.status(409).json({ error: 'This entry would overlap another time entry for the employee.' });
        if (err.code === '23505') return res.status(409).json({ error: 'This punch would create a conflicting open punch' });
        if (err.code === '23514') return res.status(400).json({ error: 'Clock out must be after clock in' });
        console.error(err);
        return res.status(500).json({ error: 'Add punch error' });
      } finally {
        client.release();
      }
    },
  );

  router.post(
    '/supervisor/approve-single-punch',
    requireUser,
    requireAnyPermission('approve_punch_correction'),
    createApproveSinglePunchHandler({ pool, audit, canAccessEmployee }),
  );

  return router;
}

module.exports = { createEmployeeRouter, validDate, canDirectEditEmployee };


