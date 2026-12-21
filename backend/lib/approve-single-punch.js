'use strict';

const {writePunchAudit}=require('./punch-audit');
const {lockEmployeeMutation}=require('./employee-mutation-lock');
const { insertPunchIntoSequence } = require('./punch-sequence');
const {requestedEvent,REQUEST_COLUMNS,assertNoPunchOverlap}=require('./punch-timestamps');
const {
  requireReopenForFinalized,
  invalidateApprovals,
} = require('./payroll-approval-lock');

function punchEvent(request) {
  return requestedEvent(request,request.requested_clock_in?'clock_in':'clock_out');
}

function createApproveSinglePunchHandler({ pool, audit, canAccessEmployee }) {
  return async (req, res) => {
    const requestId = Number(req.body?.request_id);
    if (!Number.isInteger(requestId) || requestId <= 0) {
      return res.status(400).json({ error: 'Valid punch request is required' });
    }
    const companionId = req.body?.companion_request_id == null ? null : Number(req.body.companion_request_id);
    if (companionId !== null && (!Number.isSafeInteger(companionId) || companionId <= 0 || companionId === requestId)) {
      return res.status(400).json({error:'Valid companion request is required'});
    }
    const supervisorNote = String(req.body?.supervisor_note || '').trim();

    const preview = await pool.query(
      `SELECT employee_id,time_entry_id,requested_clock_in,requested_clock_out,status
         FROM time_change_requests WHERE id=$1`,
      [requestId],
    );
    if (!preview.rows.length) return res.status(404).json({ error: 'Request not found' });
    const target = preview.rows[0];
    const isSinglePunch = target.time_entry_id == null
      && Boolean(target.requested_clock_in) !== Boolean(target.requested_clock_out);
    if (!isSinglePunch) return res.status(409).json({ error: 'This is not a single-punch request', code: 'NOT_SINGLE_PUNCH' });
    if (target.status !== 'pending') return res.status(409).json({ error: 'This punch request has already been reviewed' });
    if (!(await canAccessEmployee(req.user, target.employee_id, ['approve_punch_correction']))) return res.status(403).json({ error: 'Access denied' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await lockEmployeeMutation(client,target.employee_id);
        if(!await canAccessEmployee(req.user,target.employee_id,['approve_punch_correction'],client,{lockActor:true}))throw Object.assign(new Error('Employee scope changed; refresh and retry'),{statusCode:403});
      const lockedResult = await client.query(`SELECT ${REQUEST_COLUMNS} FROM time_change_requests WHERE id=$1 FOR UPDATE`, [requestId]);
      const request = lockedResult.rows[0] || null;
      if (!request) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Request not found' });
      }
      if (request.status !== 'pending') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'This punch request has already been reviewed' });
      }
      if (request.time_entry_id != null || Boolean(request.requested_clock_in) === Boolean(request.requested_clock_out)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'This is not a single-punch request', code: 'NOT_SINGLE_PUNCH' });
      }

      const punch=punchEvent(request),punchAt=punch.timestamp;
      const existingDay = await client.query(
        `SELECT id FROM time_entries
          WHERE employee_id=$1 AND deleted_at IS NULL
            AND clock_in::date=$2::timestamp::date
          LIMIT 1 FOR UPDATE`,
        [request.employee_id, punchAt],
      );

      if (!existingDay.rows.length) {
        const companionResult = await client.query(
          `SELECT ${REQUEST_COLUMNS}
             FROM time_change_requests
            WHERE employee_id=$1
              AND id<>$2
              AND status='pending'
              AND time_entry_id IS NULL
              AND (requested_clock_in IS NULL) <> (requested_clock_out IS NULL)
              AND COALESCE(requested_clock_in,requested_clock_out)::date=$3::timestamp::date
            ORDER BY id
            FOR UPDATE`,
          [request.employee_id, requestId, punchAt],
        );
        const candidates=[];
        const unresolved=[];
        const duplicates=[];
        for (const row of companionResult.rows) {
          let event;
          try { event=punchEvent(row); }
          catch(error) {
            if(![400,409].includes(error.statusCode))throw error;
            unresolved.push(row.id);
            continue;
          }
          if(+event.instant===+punch.instant)duplicates.push(row.id);
          else candidates.push({row,event});
        }
        candidates.sort((a,b)=>Math.abs(a.event.instant-punch.instant)-Math.abs(b.event.instant-punch.instant)||a.row.id-b.row.id);
        if (companionId === null && candidates.length && companionResult.rows.length > 1) {
          await client.query('ROLLBACK');
          return res.status(409).json({code:'COMPANION_SELECTION_REQUIRED',error:'Select the intended companion punch; no requests have been approved.',
            unresolved_request_ids:unresolved,duplicate_request_ids:duplicates,
            candidates:candidates.map(({row,event})=>({request_id:row.id,timestamp:event.timestamp,instant:event.instant.toISOString(),distance_minutes:Math.abs(event.instant-punch.instant)/60000}))});
        }
        const selected = companionId === null ? candidates[0] : candidates.find(({row})=>Number(row.id)===companionId);
        if (companionId !== null && !selected) throw Object.assign(new Error('Companion selection changed or is unresolved; refresh and review the requests again.'),{statusCode:409});
        if (!selected && companionResult.rows.length) throw Object.assign(new Error('Unverified or duplicate punch times require separate review.'),{statusCode:409});
        const companion = selected?.row;
        if (companion) {
          const pair = [punch,selected.event].sort((a,b)=>a.instant-b.instant);
          const firstAt=pair[0].timestamp,secondAt=pair[1].timestamp;
          if (+pair[1].instant <= +pair[0].instant) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'The requested punches are not in a valid order' });
          }

          const affectedApprovals=await requireReopenForFinalized({
            db:client,
            user:req.user,
            employeeId:request.employee_id,
            timestamps:[firstAt,secondAt],
            canAccessEmployee,
          });

          await assertNoPunchOverlap(client,request.employee_id,null,{
            clock_in:firstAt,clock_out:secondAt,clock_in_instant:pair[0].instant,clock_out_instant:pair[1].instant,
          });

          const inserted = await client.query(
            `INSERT INTO time_entries(employee_id,clock_in,clock_out,notes,status,clock_in_instant,clock_out_instant)
             VALUES($1,$2,$3,$4,'closed',$5,$6) RETURNING *`,
            [request.employee_id, firstAt, secondAt, `Created from approved punch requests #${request.id} and #${companion.id}`,pair[0].instant,pair[1].instant],
          );
          await writePunchAudit(client,inserted.rows[0].id,req.user.id,null,{clock_in:firstAt,clock_out:secondAt,clock_in_instant:pair[0].instant,clock_out_instant:pair[1].instant},`${request.employee_reason || ''}${companion.employee_reason ? ` | ${companion.employee_reason}` : ''}`);

          const invalidated=await invalidateApprovals(client,affectedApprovals,req.user.id);

          const reviewed = await client.query(
            `UPDATE time_change_requests
                SET status='approved',supervisor_id=$1,supervisor_note=$2,reviewed_at=NOW()
              WHERE id=ANY($3::int[]) AND status='pending'
              RETURNING id`,
            [req.user.id, supervisorNote, [request.id, companion.id]],
          );
          if (reviewed.rows.length !== 2) throw new Error('Punch requests changed while they were being approved');

          await client.query('COMMIT');
          await audit(req.user.id, 'approve_paired_single_punch_requests', 'time_entry', inserted.rows[0].id, {
            employee_id: request.employee_id,
            request_ids: [request.id, companion.id],
            clock_in: firstAt,
            clock_out: secondAt,
            self_approved: Number(req.user.id) === Number(request.employee_id),
            invalidated_approval_ids: invalidated.map((row) => row.id),
          },client);
          return res.json({
            message: 'Both pending punches for this work period were approved',
            paired_request_ids: [request.id, companion.id],
            entry: inserted.rows[0],
          });
        }
      }

      if (companionId !== null) throw Object.assign(new Error("The workday changed; refresh and review the requests again."),{statusCode:409});
      const affectedApprovals=await requireReopenForFinalized({
        db:client,
        user:req.user,
        employeeId:request.employee_id,
        timestamps:[punchAt],
        canAccessEmployee,
      });

      const placed = await insertPunchIntoSequence({
        client,
        employeeId: request.employee_id,
        punchAt,
        punchInstant:punch.instant,
        actorEmployeeId: req.user.id,
        reason: request.employee_reason,
        ignoreRequestId: requestId,
      });

      const invalidated=await invalidateApprovals(client,affectedApprovals,req.user.id);

      const reviewed = await client.query(
        `UPDATE time_change_requests
            SET status='approved',supervisor_id=$1,supervisor_note=$2,reviewed_at=NOW()
          WHERE id=$3 AND status='pending' RETURNING id`,
        [req.user.id, supervisorNote, requestId],
      );
      if (!reviewed.rows.length) throw new Error('Punch request changed while it was being approved');

      await client.query('COMMIT');
      await audit(req.user.id, 'approve_single_punch_request', 'time_change_request', requestId, {
        employee_id: request.employee_id,
        punch_at: punchAt,
        inferred_punch_type: placed.inferred_punch_type,
        self_approved: Number(req.user.id) === Number(request.employee_id),
        invalidated_approval_ids: invalidated.map((row) => row.id),
      },client);
      return res.json({
        message: `Punch approved and placed as ${placed.inferred_punch_type === 'clock_out' ? 'clock out' : 'clock in'}`,
        inferred_punch_type: placed.inferred_punch_type,
        entries: placed.entries,
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
      if (err.code === '23P01') return res.status(409).json({ error: 'The approved punch would overlap another time entry.' });
      if (err.code === '23505') return res.status(409).json({ error: 'The approved punch would create a conflicting open punch' });
      if (err.code === '23514') return res.status(400).json({ error: 'The approved punch would create an invalid punch order' });
      console.error(err);
      return res.status(500).json({ error: 'Approve punch request error' });
    } finally {
      client.release();
    }
  };
}

module.exports = { createApproveSinglePunchHandler };
