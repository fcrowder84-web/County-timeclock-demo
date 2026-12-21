'use strict';

const {invalidateApprovals}=require('../lib/payroll-approval-lock');

const express = require('express');
const {writePunchAudit}=require('../lib/punch-audit');
const {writeAudit}=require('../lib/audit-log');
const {WALL_COLUMNS,easternWall,retained,assertNoPunchOverlap}=require('../lib/punch-timestamps');
const {lockEmployeeMutation,lockEmployeeForRecord}=require('../lib/employee-mutation-lock');
const { canEditPunch, hasPayrollOverride } = require('../lib/punch-edit-authority');
const { recordPunchMetadata, punchLocationGate } = require('../lib/punch-metadata');
const { userHasPermission } = require('../lib/permissions');
const { removePunchFromSequence } = require('../lib/punch-sequence');

const PUNCH_COOLDOWN_SECONDS = 5 * 60;

function createQuickPunchRouter({ requireUser, requireAnyPermission, pool, audit, lockedActor=null }) {
  const router = express.Router();
  const canPunch = requireAnyPermission('clock_in_out');

  async function punchCooldown(employeeId, db = pool, at = null) {
    const result = await db.query(
      `SELECT clock_in,clock_out,
              GREATEST(COALESCE(recurring_resolved_instant(clock_in,clock_in_instant),clock_in AT TIME ZONE 'America/New_York'),COALESCE(recurring_resolved_instant(clock_out,clock_out_instant),clock_out AT TIME ZONE 'America/New_York')) AS last_punch_at,
              CASE WHEN clock_in::date=(COALESCE($3::timestamptz,statement_timestamp()) AT TIME ZONE 'America/New_York')::date
                THEN GREATEST(
                  0,
                  CEIL(EXTRACT(EPOCH FROM (
                    GREATEST(COALESCE(recurring_resolved_instant(clock_in,clock_in_instant),clock_in AT TIME ZONE 'America/New_York'),COALESCE(recurring_resolved_instant(clock_out,clock_out_instant),clock_out AT TIME ZONE 'America/New_York'))
                    + ($2::int * INTERVAL '1 second')
                    - COALESCE($3::timestamptz,statement_timestamp())
                  )))
                )::int
                ELSE 0 END AS remaining_seconds,
              GREATEST(COALESCE(recurring_resolved_instant(clock_in,clock_in_instant),clock_in AT TIME ZONE 'America/New_York'),COALESCE(recurring_resolved_instant(clock_out,clock_out_instant),clock_out AT TIME ZONE 'America/New_York'))
                + ($2::int * INTERVAL '1 second') AS cooldown_until
         FROM time_entries
        WHERE employee_id=$1
          AND deleted_at IS NULL
        ORDER BY GREATEST(COALESCE(recurring_resolved_instant(clock_in,clock_in_instant),clock_in AT TIME ZONE 'America/New_York'),COALESCE(recurring_resolved_instant(clock_out,clock_out_instant),clock_out AT TIME ZONE 'America/New_York')) DESC
        LIMIT 1`,
      [employeeId,PUNCH_COOLDOWN_SECONDS,at],
    );
    const latest=result.rows[0]||null;
    const remaining=Number(latest?.remaining_seconds||0);
    return {
      active:remaining>0,
      remaining_seconds:remaining,
      cooldown_until:latest?.cooldown_until||null,
      last_punch_at:latest?.last_punch_at||null,
      last_punch_type:latest ? (latest.clock_out ? 'clock_out' : 'clock_in') : null,
    };
  }

  function cooldownResponse(res,cooldown) {
    const seconds=Math.max(1,Number(cooldown?.remaining_seconds||0));
    const minutes=Math.floor(seconds/60);
    const remainder=seconds%60;
    const waitText=minutes>0
      ? minutes+' minute'+(minutes===1?'':'s')+(remainder?' '+remainder+' seconds':'')
      : remainder+' seconds';
    return res.status(409).json({
      error:'Please wait '+waitText+' before punching again.',
      code:'PUNCH_COOLDOWN',
      cooldown_seconds_remaining:seconds,
      cooldown_until:cooldown?.cooldown_until||null,
    });
  }

  function isEmployeeTimecardLocked(approval) {
    if (!approval) return false;
    return Boolean(approval.supervisor_approved_at || approval.payroll_finalized_at
      || ['supervisor_approved', 'payroll_finalized', 'finalized', 'employee_submitted'].includes(approval.status)
      || (approval.employee_signed_at && approval.status !== 'returned_to_employee'));
  }

  async function currentTimecardLock(employeeId, db = pool, at = null) {
    const result = await db.query(
      `SELECT id,status,employee_signed_at,supervisor_approved_at,payroll_finalized_at
         FROM pay_period_approvals
        WHERE employee_id=$1
          AND (COALESCE($2::timestamptz,statement_timestamp()) AT TIME ZONE 'America/New_York')::date BETWEEN pay_period_start AND pay_period_end
        ORDER BY id DESC
        LIMIT 1`,
      [employeeId,at],
    );
    const approval = result.rows[0] || null;
    return {
      approval,
      locked: isEmployeeTimecardLocked(approval),
    };
  }

  async function canDeleteEntry(user, entry, db = pool) {
    if (Number(user.id) === Number(entry.employee_id)) {
      return userHasPermission(user,'void_own_unapproved_punch');
    }
    return canEditPunch(db, user, entry.employee_id, 'edit');
  }

  async function canAddEntryForEmployee(user, employeeId, db = pool) {
    return canEditPunch(db, user, employeeId, 'add');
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

  async function captureMetadata(req, timeEntryId, punchType) {
    try {
      return await recordPunchMetadata({
        pool,
        req,
        employeeId: req.user.id,
        timeEntryId,
        punchType,
      });
    } catch (err) {
      console.error('Punch metadata capture error', err);
      return null;
    }
  }

  async function requirePunchLocation(req, res, punchType) {
    const gate = await punchLocationGate(req, pool);
    if (gate.allowed) return gate;
    const details = {
      punch_type: punchType,
      source_ip: gate.source_ip,
      location_status: gate.location_status,
      latitude: gate.latitude,
      longitude: gate.longitude,
      accuracy_meters: gate.accuracy_meters,
      client_source: req.body?.client_source || 'web',
      reason: 'GPS required outside trusted County network',
    };
    const outsideGeofence=gate.reason==='outside_geofence';
    if(outsideGeofence){
      details.reason='GPS location is outside configured geofences';
      details.nearest_geofence_distance_feet=gate.nearest_geofence_distance_feet;
      try{await audit(req.user.id,'punch_rejected_outside_geofence','employee',req.user.id,details);}catch(err){console.error('Rejected punch geofence audit error',err);}
    }else{
      try {
        await audit(req.user.id, 'punch_rejected_gps_required', 'employee', req.user.id, details);
      } catch (err) {
        console.error('Rejected punch GPS audit error', err);
      }
    }
    res.status(403).json({
      error: outsideGeofence
        ? 'Your current location is outside an approved TimeClock location.'
        : 'Location access is required to clock in or out when you are not connected to a County network. Enable location services and allow location access, then try again.',
      code: outsideGeofence ? 'OUTSIDE_GEOFENCE' : 'GPS_REQUIRED',
      location_status: gate.location_status,
      nearest_geofence_distance_feet: gate.nearest_geofence_distance_feet ?? null,
    });
    return null;
  }

  router.get('/quick-status', requireUser, canPunch, async (req, res) => {
    try {
      // All four reads must classify the same Eastern workday at midnight.
      const statusAt = (await pool.query('SELECT clock_timestamp() AS status_at')).rows[0].status_at;
      const [openResult, historicalResult, cooldown, lock] = await Promise.all([
        pool.query(
          `SELECT id,clock_in,pending_clock_out
             FROM time_entries
            WHERE employee_id=$1
              AND deleted_at IS NULL
              AND clock_out IS NULL
              AND clock_in::date=($2::timestamptz AT TIME ZONE 'America/New_York')::date
            ORDER BY clock_in DESC
            LIMIT 1`,
          [req.user.id,statusAt],
        ),
        pool.query(
          `SELECT id,clock_in,pending_clock_out,COUNT(*) OVER()::int AS total_incomplete,
                  recurring_resolved_instant(clock_in,clock_in_instant) AS clock_in_instant
             FROM time_entries
            WHERE employee_id=$1
              AND deleted_at IS NULL
              AND clock_out IS NULL
              AND clock_in::date<($2::timestamptz AT TIME ZONE 'America/New_York')::date
            ORDER BY (pending_clock_out IS NOT NULL),clock_in DESC
            LIMIT 30`,
          [req.user.id,statusAt],
        ),
        punchCooldown(req.user.id,pool,statusAt),
        currentTimecardLock(req.user.id,pool,statusAt),
      ]);

      const openEntry = openResult.rows[0] || null;
      const clockedIn = Boolean(openEntry);
      const historical = historicalResult.rows.map(row => ({
        id: row.id, clock_in: row.clock_in,
        clock_in_instant:row.clock_in_instant||null,
        pending_clock_out: row.pending_clock_out || null,
      }));

      return res.json({
        clocked_in: clockedIn,
        next_action: openEntry?.pending_clock_out ? null : (clockedIn ? 'clock_out' : 'clock_in'),
        current_entry_id: openEntry?.id || null,
        current_clock_in: openEntry?.clock_in || null,
        requires_correction: false,
        today_pending_correction: Boolean(openEntry?.pending_clock_out),
        historical_incomplete_entries: historical,
        historical_incomplete_count: Number(historicalResult.rows[0]?.total_incomplete || 0),
        timecard_locked: lock.locked,
        timecard_status: lock.approval?.status || null,
        employee_signed_at: lock.approval?.employee_signed_at || null,
        last_punch_type: cooldown.last_punch_type,
        last_punch_at: cooldown.last_punch_at,
        punch_cooldown_active: cooldown.active,
        punch_cooldown_seconds: PUNCH_COOLDOWN_SECONDS,
        punch_cooldown_seconds_remaining: cooldown.remaining_seconds,
        punch_cooldown_until: cooldown.cooldown_until,
      });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ error: 'Quick punch status error' });
    }
  });

  router.get('/my-punches', requireUser, requireAnyPermission('view_own_time'), async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT
           id,
           clock_in,
           clock_out,
           status,
           to_char(clock_in,'MM/DD/YYYY HH12:MI AM') AS clock_in_display,
           CASE WHEN clock_out IS NULL THEN NULL ELSE to_char(clock_out,'MM/DD/YYYY HH12:MI AM') END AS clock_out_display,
           CASE WHEN clock_out IS NULL THEN NULL
                ELSE ROUND((EXTRACT(EPOCH FROM (recurring_resolved_instant(clock_out,clock_out_instant)-recurring_resolved_instant(clock_in,clock_in_instant)))/3600)::numeric,2)
           END AS hours_worked
         FROM time_entries
        WHERE employee_id=$1
          AND deleted_at IS NULL
          AND clock_in>=NOW()-INTERVAL '90 days'
        ORDER BY clock_in DESC
        LIMIT 100`,
        [req.user.id],
      );
      return res.json({ entries: result.rows });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ error: 'Unable to load punches' });
    }
  });

  router.post('/delete-punch', requireUser, async (req, res) => {
    const entryId = Number(req.body?.time_entry_id);
    const reason = String(req.body?.reason || '').trim();
    const punchKind = String(req.body?.punch_kind || 'entry').trim().toLowerCase();

    if (!Number.isInteger(entryId) || entryId <= 0) return res.status(400).json({ error: 'Valid time entry is required' });
    if (!['in', 'out', 'entry'].includes(punchKind)) return res.status(400).json({ error: 'Valid punch kind is required' });
    if (reason.length < 3) return res.status(400).json({ error: 'Void reason is required' });
    if (reason.length > 500) return res.status(400).json({ error: 'Void reason must be 500 characters or less' });

    let client = null;
    let auditDetails = null;

    try {
      client = await pool.connect();
      await client.query('BEGIN');
      await lockEmployeeForRecord(client,'time_entries',entryId);
      if(lockedActor)req.user=await lockedActor(client,req.user);
      const entryResult = await client.query(
        `SELECT ${WALL_COLUMNS} FROM time_entries WHERE id=$1 AND deleted_at IS NULL LIMIT 1 FOR UPDATE`,
        [entryId],
      );
      if (!entryResult.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Time entry not found' });
      }

      const entry = entryResult.rows[0];
      if (!(await canDeleteEntry(req.user, entry, client))) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: "You cannot void this employee's punch" });
      }

      const approvalResult = await client.query(
        `SELECT *
           FROM pay_period_approvals
          WHERE employee_id=$1
            AND $2::timestamp>=pay_period_start
            AND $2::timestamp<(pay_period_end+INTERVAL '1 day')
          ORDER BY id DESC LIMIT 1 FOR UPDATE`,
        [entry.employee_id, entry.clock_in],
      );
      const approval = approvalResult.rows[0] || null;

      if (Number(req.user.id) === Number(entry.employee_id) && isEmployeeTimecardLocked(approval)) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'This timecard is signed and locked. It must be returned to you before you can delete a punch.',
        });
      }

      if (Number(req.user.id) !== Number(entry.employee_id)) {
        const payroll = hasPayrollOverride(req.user);
        const supervisorStage = !approval?.supervisor_approved_at
          && !approval?.payroll_finalized_at
          && (!approval || ['open', 'returned_to_employee', 'employee_submitted'].includes(approval.status));
        if ((!payroll && !supervisorStage)
            || (payroll && approval?.payroll_finalized_at && !userHasPermission(req.user,'reopen_timecard'))) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'Return the timecard to the authorized editing stage before voiding a punch.' });
        }
      }

      let punchMutation;
      let softDelete = false;
      const managementSequenceEdit = Number(req.user.id) !== Number(entry.employee_id) && ['in','out'].includes(punchKind);

      if (managementSequenceEdit) {
        const rebuilt = await removePunchFromSequence({
          client, employeeId: entry.employee_id, timeEntryId: entry.id, punchKind,
          actorEmployeeId: req.user.id, reason,
        });
        punchMutation = { rows: [{ id: entry.id }] };
        auditDetails = { sequence_rebuilt: true, rebuilt_entries: rebuilt.entries.map((row) => row.id) };
      } else if (punchKind === 'out') {
        if (!entry.clock_out) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'This entry does not have a clock-out punch to void.' });
        }
        const ci=retained(entry,'clock_in');
        await assertNoPunchOverlap(client,entry.employee_id,entry.id,{
          clock_in:ci.timestamp,clock_out:null,clock_in_instant:ci.instant,clock_out_instant:null,
        });
        punchMutation = await client.query(
          `UPDATE time_entries
              SET clock_out=NULL,clock_out_instant=NULL,status='open'
            WHERE id=$1 AND deleted_at IS NULL AND clock_out IS NOT NULL RETURNING id`,
          [entry.id],
        );
      } else {
        if (punchKind === 'in' && entry.clock_out) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            error: 'Void the clock-out punch first. A clock-in cannot be removed while its clock-out remains.',
          });
        }
        softDelete = true;
        punchMutation = await client.query(
          `UPDATE time_entries
              SET deleted_at=NOW(),deleted_by_employee_id=$2,deletion_reason=$3
            WHERE id=$1 AND deleted_at IS NULL RETURNING id`,
          [entry.id, req.user.id, reason],
        );
      }

      if (!punchMutation.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Punch was already voided or could not be voided' });
      }

      if (!managementSequenceEdit) {
        const next=softDelete?null:{...entry,clock_out:null,clock_out_instant:null};
        await writePunchAudit(client,entry.id,req.user.id,entry,next,reason);
      }

      const cancelledRequests = await client.query(
        `UPDATE time_change_requests
            SET status='voided',
                supervisor_note=CASE WHEN COALESCE(supervisor_note,'')='' THEN $2 ELSE supervisor_note || E'\n' || $2 END,
                reviewed_at=NOW(),
                archived_at=NOW(),
                archived_by_employee_id=$3,
                archive_reason=$2
          WHERE time_entry_id=$1 AND status='pending' RETURNING id`,
        [entry.id, `Punch voided: ${reason}`, req.user.id],
      );

      if (approval) await invalidateApprovals(client,[approval],req.user.id);

      auditDetails = {
        ...(auditDetails || {}),
        employee_id: entry.employee_id,
        original_clock_in: entry.clock_in_audit_instant||entry.clock_in_wall,
        original_clock_out: entry.clock_out_audit_instant||entry.clock_out_wall,
        original_clock_in_wall:entry.clock_in_audit_wall||entry.clock_in_wall,
        original_clock_out_wall:entry.clock_out_audit_wall||entry.clock_out_wall,
        original_clock_in_instant:entry.clock_in_audit_instant,
        original_clock_out_instant:entry.clock_out_audit_instant,
        original_status: entry.status,
        reason,
        punch_kind: punchKind,
        approval_reopened: Boolean(approval),
        previous_approval_status: approval?.status || null,
        cancelled_change_request_ids: cancelledRequests.rows.map((row) => row.id),
        soft_delete: softDelete,
      };

      await writeAudit(client,req.user.id,'void_time_entry','time_entry',entry.id,auditDetails);
      await client.query('COMMIT');
      return res.json({
        message: managementSequenceEdit
          ? 'Punch voided and the remaining punches were safely re-paired. Original values remain in the audit trail.'
          : (punchKind === 'out'
            ? 'Clock-out punch voided. The clock-in remains open and the original clock-out remains in the audit trail.'
            : 'Punch voided. The original record remains in the audit trail.'),
      });
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      if(err.statusCode)return res.status(err.statusCode).json({error:err.message});
      if (err.code === '23P01') return res.status(409).json({ error: 'The remaining punch sequence would overlap another time entry.' });
      if (err.code === '23505') return res.status(409).json({ error: 'The remaining punch sequence would create a second open entry on this date.' });
      console.error(err);
      return res.status(500).json({ error: 'Delete punch error' });
    } finally {
      if (client) client.release();
    }
  });

  router.post('/clock-in', requireUser, canPunch, async (req, res) => {
    let client = null;
    try {
      const lock = await currentTimecardLock(req.user.id);
      if (lock.locked) {
        return res.status(409).json({
          error: 'This timecard has been signed and is locked. Your supervisor must return it before you can punch again.',
          code: 'TIMECARD_LOCKED',
          timecard_status: lock.approval?.status || null,
          employee_signed_at: lock.approval?.employee_signed_at || null,
        });
      }

      const openEntry = await pool.query(
        `SELECT id,clock_in,pending_clock_out
           FROM time_entries
          WHERE employee_id=$1
            AND deleted_at IS NULL
            AND clock_out IS NULL
            AND clock_in::date=(NOW() AT TIME ZONE 'America/New_York')::date
          ORDER BY clock_in DESC LIMIT 1`,
        [req.user.id],
      );
      if (openEntry.rows.length) {
        if (openEntry.rows[0].pending_clock_out) {
          return res.status(409).json({
            error: 'Today has a pending clock-out correction. Wait for review before adding another punch.',
            code: 'PENDING_CORRECTION',time_entry_id: openEntry.rows[0].id,clock_in: openEntry.rows[0].clock_in,
          });
        }
        return res.status(400).json({ error: 'You are already clocked in' });
      }

      const cooldown=await punchCooldown(req.user.id);
      if(cooldown.active) return cooldownResponse(res,cooldown);

      const locationGate = await requirePunchLocation(req, res, 'clock_in');
      if (!locationGate) return;

      client = await pool.connect();
      await client.query('BEGIN');
      // Signing routes take the same employee row lock before checking for
      // open punches. Repeat state checks after GPS while holding that lock.
      await client.query('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE', [req.user.id]);
      if(lockedActor){req.user=await lockedActor(client,req.user);if(!userHasPermission(req.user,'clock_in_out'))throw Object.assign(new Error('Clock permission removed'),{statusCode:403});}
      const punchAt = (await client.query('SELECT clock_timestamp() AS punch_at')).rows[0].punch_at;
      const finalLock = await currentTimecardLock(req.user.id, client, punchAt);
      if (finalLock.locked) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'This timecard has been signed and is locked. Your supervisor must return it before you can punch again.',
          code: 'TIMECARD_LOCKED',
          timecard_status: finalLock.approval?.status || null,
          employee_signed_at: finalLock.approval?.employee_signed_at || null,
        });
      }
      const finalOpen = await client.query(
        `SELECT id,clock_in,pending_clock_out FROM time_entries
          WHERE employee_id=$1 AND deleted_at IS NULL AND clock_out IS NULL
            AND clock_in::date=($2::timestamptz AT TIME ZONE 'America/New_York')::date
          ORDER BY clock_in DESC LIMIT 1`,
        [req.user.id,punchAt],
      );
      if (finalOpen.rows.length) {
        await client.query('ROLLBACK');
        const open = finalOpen.rows[0];
        if (open.pending_clock_out) return res.status(409).json({
          error: 'Today has a pending clock-out correction. Wait for review before adding another punch.',
          code: 'PENDING_CORRECTION',time_entry_id: open.id,clock_in: open.clock_in,
        });
        return res.status(400).json({ error: 'You are already clocked in' });
      }
      const finalCooldown = await punchCooldown(req.user.id, client, punchAt);
      if (finalCooldown.active) {
        await client.query('ROLLBACK');
        return cooldownResponse(res, finalCooldown);
      }

      await assertNoPunchOverlap(client,req.user.id,null,{
        clock_in:easternWall(new Date(punchAt)),clock_out:null,clock_in_instant:punchAt,clock_out_instant:null,
      });
      const result = await client.query(
        `INSERT INTO time_entries(employee_id,clock_in,status,clock_in_instant) VALUES($1,$2::timestamptz AT TIME ZONE 'America/New_York','open',$2::timestamptz) RETURNING *`,
        [req.user.id,punchAt],
      );
      await client.query('COMMIT');
      client.release();
      client = null;
      const metadata = await captureMetadata(req, result.rows[0].id, 'clock_in');
      await audit(req.user.id, 'clock_in', 'time_entry', result.rows[0].id, metadata);
      return res.json({ message: `${req.user.first_name} clocked in successfully`, entry: result.rows[0], metadata_recorded: Boolean(metadata) });
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      if(err.statusCode)return res.status(err.statusCode).json({error:err.message});
      if (err.code === '23P01') return res.status(409).json({ error: 'This punch would overlap another time entry.' });
      if (err.code === '23505') return res.status(400).json({ error: 'You are already clocked in' });
      console.error(err);
      return res.status(500).json({ error: 'Clock-in error' });
    } finally {
      if (client) client.release();
    }
  });

  router.post('/clock-out', requireUser, canPunch, async (req, res) => {
    let client=null;
    try {
      const lock = await currentTimecardLock(req.user.id);
      if (lock.locked) {
        return res.status(409).json({
          error: 'This timecard has been signed and is locked. Your supervisor must return it before you can punch again.',
          code: 'TIMECARD_LOCKED',
          timecard_status: lock.approval?.status || null,
          employee_signed_at: lock.approval?.employee_signed_at || null,
        });
      }

      const openResult = await pool.query(
        `SELECT id,clock_in,pending_clock_out
           FROM time_entries
          WHERE employee_id=$1
            AND deleted_at IS NULL
            AND clock_out IS NULL
            AND clock_in::date=(NOW() AT TIME ZONE 'America/New_York')::date
          ORDER BY clock_in DESC LIMIT 1`,
        [req.user.id],
      );
      if (!openResult.rows.length) return res.status(400).json({ error: 'You are not currently clocked in' });
      const openEntry = openResult.rows[0];
      if (openEntry.pending_clock_out) {
        return res.status(409).json({
          error: 'Today has a pending clock-out correction. Wait for review before punching again.',
          code: 'PENDING_CORRECTION',time_entry_id: openEntry.id,clock_in: openEntry.clock_in,
        });
      }

      const cooldown=await punchCooldown(req.user.id);
      if(cooldown.active) return cooldownResponse(res,cooldown);

      const locationGate = await requirePunchLocation(req, res, 'clock_out');
      if (!locationGate) return;

      client=await pool.connect();
      await client.query('BEGIN');
      await lockEmployeeMutation(client,req.user.id);
      if(lockedActor){req.user=await lockedActor(client,req.user);if(!userHasPermission(req.user,'clock_in_out'))throw Object.assign(new Error('Clock permission removed'),{statusCode:403});}
      const punchAt=(await client.query('SELECT clock_timestamp() AS punch_at')).rows[0].punch_at;
      const finalLock=await currentTimecardLock(req.user.id,client,punchAt);
      if(finalLock.locked){await client.query('ROLLBACK');return res.status(409).json({error:'This timecard has been signed and is locked.',code:'TIMECARD_LOCKED'});}
      const finalCooldown=await punchCooldown(req.user.id,client,punchAt);
      if(finalCooldown.active){await client.query('ROLLBACK');return cooldownResponse(res,finalCooldown);}
      const result = await client.query(
        `UPDATE time_entries SET clock_out=$3::timestamptz AT TIME ZONE 'America/New_York',status='closed',clock_out_instant=$3::timestamptz
          WHERE id=$1 AND employee_id=$2 AND deleted_at IS NULL
            AND clock_out IS NULL AND pending_clock_out IS NULL
            AND clock_in::date=($3::timestamptz AT TIME ZONE 'America/New_York')::date RETURNING *,to_char(clock_in,'YYYY-MM-DD HH24:MI:SS.MS') AS clock_in_wall`,
        [openEntry.id, req.user.id,punchAt],
      );
      if (!result.rows.length){await client.query('ROLLBACK');return res.status(400).json({ error: 'You are not currently clocked in' });}
      const ci=retained(result.rows[0],'clock_in');
      await assertNoPunchOverlap(client,req.user.id,openEntry.id,{
        clock_in:ci.timestamp,clock_out:easternWall(new Date(punchAt)),clock_in_instant:ci.instant,clock_out_instant:punchAt,
      });
      delete result.rows[0].clock_in_wall; // keep existing mobile response fields
      await client.query('COMMIT');
      client.release();client=null;
      const metadata = await captureMetadata(req, result.rows[0].id, 'clock_out');
      await audit(req.user.id, 'clock_out', 'time_entry', result.rows[0].id, metadata);
      return res.json({ message: `${req.user.first_name} clocked out successfully`, entry: result.rows[0], metadata_recorded: Boolean(metadata) });
    } catch (err) {
      if(client)await client.query('ROLLBACK').catch(()=>{});
      if(err.statusCode)return res.status(err.statusCode).json({error:err.message});
      if (err.code === '23P01') return res.status(409).json({ error: 'This punch would overlap another time entry.' });
      console.error(err);
      return res.status(500).json({ error: 'Clock-out error' });
    }finally{if(client)client.release();}
  });

  return router;
}

module.exports = { createQuickPunchRouter, PUNCH_COOLDOWN_SECONDS };
