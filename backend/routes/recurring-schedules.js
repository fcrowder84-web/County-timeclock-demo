'use strict';
const express = require('express');
const {validateSchedule} = require('../lib/recurring-schedules');
const {enumerateDays,selectedRevision} = require('../lib/recurring-generation-plan');
const {projection,loadDayPlan} = require('../lib/recurring-generation-context');
const {recurringReviewDaysByEmployee,loadCoverageRows,coverageTotals,coverageNeedsReview}=require('../lib/recurring-generation-conflicts');
const {generationEnabled} = require('../lib/recurring-generation-job');

function createRecurringSchedulesRouter({pool,requireUser,requireAnyPermission,canAccessEmployee}) {
  const router=express.Router();
  const gate=[requireUser,requireAnyPermission('app_admin')];
  const scope=async(user,id,db=pool)=>canAccessEmployee(user,id,['app_admin'],db);
  // Authorization and data must come from one consistent snapshot. Do not
  // borrow another pool connection while holding the snapshot.
  async function scopedRead(user,read){
    const db=await pool.connect();
    try{
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await db.query("SET LOCAL statement_timeout='5s'");
      const value=await read(db);
      await db.query('COMMIT');
      return value;
    }catch(err){await db.query('ROLLBACK').catch(()=>{});throw err;}
    finally{db.release();}
  }
  async function requireScope(user,id,db){
    if(!await scope(user,id,db))throw Object.assign(new Error('Access denied'),{statusCode:403});
  }
  function employeeId(value) {
    const n=Number(value);
    if(!Number.isSafeInteger(n)||n<=0||n>2147483647){const e=new Error('Invalid employee');e.statusCode=400;throw e;}
    return n;
  }
  function fail(res,err) {
    if(!err.statusCode)console.error('Recurring schedule request failed',err);
    return res.status(err.statusCode||500).json({error:err.statusCode?err.message:'Recurring schedule request failed'});
  }
  router.get('/admin/recurring-schedules',...gate,async(req,res)=>{
    try {
      const payload=await scopedRead(req.user,async db=>{
      const result=await db.query(`SELECT e.id,e.first_name,e.last_name,e.active,e.is_active
        FROM employees e WHERE e.active=TRUE OR EXISTS
        (SELECT 1 FROM recurring_schedule_revisions r WHERE r.employee_id=e.id) OR EXISTS(SELECT 1 FROM time_entries te WHERE te.employee_id=e.id AND te.deleted_at IS NULL AND (recurring_resolved_instant(te.clock_in,te.clock_in_instant) IS NULL OR (te.clock_out IS NOT NULL AND recurring_resolved_instant(te.clock_out,te.clock_out_instant) IS NULL)))
        ORDER BY e.last_name,e.first_name,e.id`);
      const employees=[];
      for(const e of result.rows)if(await scope(req.user,e.id,db))employees.push(e);
      const ids=employees.map(e=>e.id);
      const revisions=await db.query(`SELECT ${projection}
        FROM recurring_schedule_revisions r WHERE r.employee_id=ANY($1::int[])
        ORDER BY r.employee_id,r.effective_date DESC,r.id DESC`,[ids]);
      const date=await db.query("SELECT to_char((now() AT TIME ZONE 'America/New_York')::date,'YYYY-MM-DD') AS today");
      const today=date.rows[0].today;
      const latest_revision_ids={};
      const visible=[];
      for(const id of ids){
        const rows=revisions.rows.filter(r=>r.employee_id===id);
        if(!rows.length)continue;
        latest_revision_ids[id]=rows.reduce((a,b)=>BigInt(b.id)>BigInt(a.id)?b:a).id;
        const effective=selectedRevision(rows,today);
        if(effective)visible.push({...effective,timeline:'current'});
        const futureDates=[...new Set(rows.filter(r=>r.effective_date>today).map(r=>r.effective_date))].sort();
        for(const day of futureDates)visible.push({...selectedRevision(rows,day),timeline:'pending'});
      }
      return {employees,revisions:visible,latest_revision_ids,today,generation_enabled:generationEnabled()};
      });
      return res.json(payload);
    }catch(err){return fail(res,err);}
  });
  router.get('/admin/recurring-schedules/:employeeId/review',...gate,async(req,res)=>{
    try{
      const id=employeeId(req.params.employeeId);
      const rows=await scopedRead(req.user,async db=>{
      await requireScope(req.user,id,db);
      const result=await db.query(`SELECT to_char(q.work_date,'YYYY-MM-DD') AS work_date,q.state,q.reason,q.first_attempt_at,q.last_attempt_at
        FROM recurring_generation_reviews q
        WHERE q.employee_id=$1 AND q.state IN ('review','blocked','retry','error')
        AND NOT EXISTS(SELECT 1 FROM recurring_generation_days g WHERE g.employee_id=q.employee_id AND g.work_date=q.work_date)
        UNION ALL SELECT to_char(g.work_date,'YYYY-MM-DD'),'review','coverage_changed',g.created_at,g.created_at
        FROM recurring_generation_days g WHERE g.employee_id=$1
        ORDER BY work_date DESC`,[id]);
      const requested=req.query?.start||req.query?.end;
      if(requested)enumerateDays(req.query.start,req.query.end,31);
      const recent=requested?{start:req.query.start,end:req.query.end}:(await db.query(`SELECT to_char((now() AT TIME ZONE 'America/New_York')::date-31,'YYYY-MM-DD') AS start,
        to_char((now() AT TIME ZONE 'America/New_York')::date-1,'YYYY-MM-DD') AS end`)).rows[0];
      const rowsByDay=new Map(result.rows.filter(r=>!requested||(r.work_date>=recent.start&&r.work_date<=recent.end)).map(r=>[r.work_date,r]));
      const recentDates=await recurringReviewDaysByEmployee(db,[id],{pay_period_start:recent.start,pay_period_end:recent.end},{includeFuture:false});
      for(const day of recentDates.get(id)||[])if(!rowsByDay.has(day))rowsByDay.set(day,{work_date:day,state:'review',reason:'missing_or_unverified_coverage',first_attempt_at:null,last_attempt_at:null});
      const older=requested?[]:result.rows.filter(r=>r.work_date<recent.start);
      const olderDates=older.map(r=>r.work_date);
      const oldMissing=new Set();
      // Query only bounded chunks of historical dates, not a multi-year date series.
      for(let i=0;i<olderDates.length;i+=31){
        const dates=olderDates.slice(i,i+31);
        const action=await recurringReviewDaysByEmployee(db,[id],{pay_period_start:dates.at(-1),pay_period_end:dates[0]},{dates,includeFuture:false});
        for(const day of action.get(id)||[])oldMissing.add(day);
      }
      const missing=new Set([...(recentDates.get(id)||[]),...oldMissing]);
      return [...rowsByDay.values()].filter(r=>missing.has(r.work_date)).sort((a,b)=>b.work_date.localeCompare(a.work_date));
      });
      return res.json(rows);
    }catch(err){return fail(res,err);}
  });
  router.get('/admin/recurring-schedules/:employeeId/history',...gate,async(req,res)=>{
    try {
      const id=employeeId(req.params.employeeId);
      const rows=await scopedRead(req.user,async db=>{
        await requireScope(req.user,id,db);
        return (await db.query(`SELECT ${projection} FROM recurring_schedule_revisions r WHERE r.employee_id=$1 ORDER BY r.id DESC`,[id])).rows;
      });
      return res.json(rows);
    }catch(err){return fail(res,err);}
  });
  router.get('/admin/recurring-schedules/:employeeId/preview',...gate,async(req,res)=>{
    let client;
    try {
      const id=employeeId(req.params.employeeId);
      const dates=enumerateDays(req.query.start,req.query.end);
      if(!await scope(req.user,id))return res.status(403).json({error:'Access denied'});
      client=await pool.connect();
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL TIME ZONE 'America/New_York'");
      await requireScope(req.user,id,client);
      const emp=await client.query('SELECT id,department_id,active,is_active FROM employees WHERE id=$1',[id]);
      const employee=emp.rows[0];
      if(!employee)throw Object.assign(new Error('Employee not found'),{statusCode:404});
      if(req.user.app_admin_scope!=='all' && !(Number(req.user.department_id)>0 && Number(req.user.department_id)===Number(employee.department_id)))throw Object.assign(new Error('Access denied'),{statusCode:403});
      const asOf=(await client.query('SELECT clock_timestamp() AS as_of')).rows[0].as_of;
      const plan=[];
      for(const day of dates)plan.push(await loadDayPlan(client,employee,day,asOf));
      await client.query('COMMIT');
      return res.json({employee_id:id,read_only:true,generation_enabled:generationEnabled(),days:plan});
    }catch(err){if(client)await client.query('ROLLBACK').catch(()=>{});return fail(res,err);}
    finally{if(client)client.release();}
  });
  router.get('/admin/recurring-schedules/:employeeId/coverage',...gate,async(req,res)=>{
    try{
      const id=employeeId(req.params.employeeId),day=req.query.work_date;
      enumerateDays(day,day,1);
      const result=await scopedRead(req.user,async db=>{
        await requireScope(req.user,id,db);
        const [r]=await loadCoverageRows(db,[id],{pay_period_start:day,pay_period_end:day});
        if(!r)throw Object.assign(new Error('No scheduled workday on this date'),{statusCode:409});
        return {...coverageTotals(r),facts_token:r.facts_token,needs_review:coverageNeedsReview(r),live_generated:r.live_generated,
          dst_uncertain:r.dst_uncertain,employment_uncertain:r.employment_uncertain};
      });
      return res.json(result);
    }catch(err){return fail(res,err);}
  });
  async function resolveDay(req,res,{acknowledge=false}={}){

    let client;
    try {
      const id=employeeId(req.params.employeeId);
      const day=req.body?.work_date;
      enumerateDays(day,day,1);
      const reason=typeof req.body?.reason==='string'?req.body.reason.trim():'';
      if(!reason||reason.length>500)return res.status(400).json({error:'A reason of 1–500 characters is required'});
      if(!await scope(req.user,id))return res.status(403).json({error:'Access denied'});
      client=await pool.connect();
      await client.query('BEGIN');
      const employee=(await client.query('SELECT id,department_id FROM employees WHERE id=$1 FOR NO KEY UPDATE',[id])).rows[0];
      if(!await canAccessEmployee(req.user,id,['app_admin'],client,{lockActor:true}) || !employee || (req.user.app_admin_scope!=='all' && !(Number(req.user.department_id)>0 && Number(req.user.department_id)===Number(employee.department_id))))throw Object.assign(new Error('Access denied'),{statusCode:403});
      const period={pay_period_start:day,pay_period_end:day};
      const [before]=await loadCoverageRows(client,[id],period);
      if(!before)throw Object.assign(new Error('No scheduled workday on this date'),{statusCode:409});
      if(acknowledge&&(req.body?.facts_token!==before.facts_token||before.live_generated||before.dst_uncertain))
        throw Object.assign(new Error('Day changed or has live generated punches; reload and correct before acknowledging'),{statusCode:409});
      const revision=selectedRevision((await client.query(`SELECT ${projection} FROM recurring_schedule_revisions r WHERE r.employee_id=$1 AND r.effective_date<=$2::date`,[id,day])).rows,day);
      if(!acknowledge&&(!revision||revision.state!=='active'||(revision.end_date&&day>revision.end_date)||!revision.days.includes(new Date(day+'T12:00:00Z').getUTCDay()||7)))throw Object.assign(new Error('No active scheduled workday on this date'),{statusCode:409});
      const approval=await client.query(`SELECT 1 FROM pay_period_approvals WHERE employee_id=$1 AND $2::date BETWEEN pay_period_start AND pay_period_end AND (payroll_finalized_at IS NOT NULL OR supervisor_approved_at IS NOT NULL OR employee_signed_at IS NOT NULL OR status NOT IN ('open','returned_to_employee')) LIMIT 1`,[id,day]);
      if(approval.rows.length)throw Object.assign(new Error('Timecard is locked'),{statusCode:409});
      const reserved=await client.query(`INSERT INTO recurring_generation_days(employee_id,work_date,revision_id,disposition)
        VALUES($1,$2::date,$3,'suppressed') ON CONFLICT(employee_id,work_date) DO NOTHING RETURNING id::text AS id`,[id,day,before.revision_id]);
      if(!reserved.rows.length&&!acknowledge)throw Object.assign(new Error('Date already processed; use existing timecard correction controls if entries were generated'),{statusCode:409});
      // Even a pre-generation skip acknowledges only the current coverage.
      // Later work or leave changes will invalidate the acknowledgement.
      const [after]=await loadCoverageRows(client,[id],period);
      if(!after||after.live_generated||after.dst_uncertain)throw Object.assign(new Error('Correct remaining generated punches first'),{statusCode:409});
      // Simple skip must not approve questionable paid work/leave. Use the
      // explicit reviewed-hours acknowledgement for anything already paid.
      const totals=coverageTotals(after);
      if(!acknowledge&&(totals.worked_minutes||totals.approved_leave_minutes||after.dst_uncertain))
        throw Object.assign(new Error('Existing work or leave requires a reviewed coverage acknowledgement'),{statusCode:409});
      const recorded=await client.query(`INSERT INTO recurring_coverage_acknowledgments(employee_id,work_date,actor_employee_id,facts,reason)
        VALUES($1,$2::date,$3,$4,$5) RETURNING id::text AS id`,[id,day,req.user.id,after.facts,reason]);
      await client.query(`INSERT INTO timeclock_audit_log(actor_employee_id,action,target_type,target_id,details)
        VALUES($1,$2,'employee',$3,$4)`,[req.user.id,acknowledge?'recurring_coverage_acknowledged':'recurring_generation_suppressed',String(id),
        {work_date:day,revision_id:before.revision_id,reason,ledger_id:reserved.rows[0]?.id||null,acknowledgment_id:recorded.rows[0].id,...totals,dst_uncertain:after.dst_uncertain}]);
      await client.query('COMMIT');
      return res.status(201).json({work_date:day,disposition:after.disposition,acknowledged:true});
    }catch(err){if(client)await client.query('ROLLBACK').catch(()=>{});return fail(res,err);}
    finally{if(client)client.release();}
  }
  // Available even for employees without recurring schedules. Correction
  // records explicitly verified ISO instants, without changing civil times.
  router.get('/admin/recurring-schedules/:employeeId/timestamps',...gate,async(req,res)=>{
    try{
      const id=employeeId(req.params.employeeId),dates=enumerateDays(req.query.start,req.query.end);
      const rows=await scopedRead(req.user,async db=>{
        await requireScope(req.user,id,db);
        return (await db.query(`SELECT id,to_char(clock_in,'YYYY-MM-DD"T"HH24:MI:SS.US') clock_in_wall,
          to_char(clock_out,'YYYY-MM-DD"T"HH24:MI:SS.US') clock_out_wall,
          recurring_resolved_instant(clock_in,clock_in_instant) resolved_in,
          recurring_resolved_instant(clock_out,clock_out_instant) resolved_out
          FROM time_entries WHERE employee_id=$1 AND deleted_at IS NULL AND clock_in::date BETWEEN $2::date AND $3::date
          AND (recurring_resolved_instant(clock_in,clock_in_instant) IS NULL OR
            (clock_out IS NOT NULL AND recurring_resolved_instant(clock_out,clock_out_instant) IS NULL)) ORDER BY clock_in,id`,
          [id,dates[0],dates.at(-1)])).rows;
      });
      return res.json(rows);
    }catch(err){return fail(res,err);}
  });
  router.post('/admin/recurring-schedules/:employeeId/resolve-timestamp',...gate,async(req,res)=>{
    let client;
    try{
      const id=employeeId(req.params.employeeId),entryId=employeeId(req.body?.entry_id);
      const reason=String(req.body?.reason||'').trim();
      const valid=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&Number.isFinite(Date.parse(value));
      const ci=req.body?.clock_in_instant,co=req.body?.clock_out_instant;
      if(!valid(ci)||!valid(co)||!reason||reason.length>500)return res.status(400).json({error:'Both verified instants with UTC offsets and a reason are required'});
      if(!await scope(req.user,id))return res.status(403).json({error:'Access denied'});
      client=await pool.connect();await client.query('BEGIN');
      await client.query('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE',[id]);
      if(!await canAccessEmployee(req.user,id,['app_admin'],client,{lockActor:true}))throw Object.assign(new Error('Access denied'),{statusCode:403});
      const row=(await client.query(`SELECT id,clock_in_instant,clock_out_instant,to_char(clock_in,'YYYY-MM-DD') work_date,
          to_char(clock_in,'YYYY-MM-DD"T"HH24:MI:SS.US') clock_in_wall,to_char(clock_out,'YYYY-MM-DD"T"HH24:MI:SS.US') clock_out_wall,
          recurring_resolved_instant(clock_in,clock_in_instant) resolved_in,recurring_resolved_instant(clock_out,clock_out_instant) resolved_out
          FROM time_entries WHERE id=$1 AND employee_id=$2 AND deleted_at IS NULL AND clock_out IS NOT NULL FOR UPDATE`,[entryId,id])).rows[0];
      if(!row||row.resolved_in&&row.resolved_out)throw Object.assign(new Error('No unresolved closed punch found'),{statusCode:409});
      const locked=await client.query(`SELECT 1 FROM pay_period_approvals WHERE employee_id=$1 AND $2::date BETWEEN pay_period_start AND pay_period_end
        AND (employee_signed_at IS NOT NULL OR supervisor_approved_at IS NOT NULL OR payroll_finalized_at IS NOT NULL OR status NOT IN ('open','returned_to_employee'))`,[id,row.work_date]);
      if(locked.rows.length)throw Object.assign(new Error('Return the timecard to an open editing stage first'),{statusCode:409});
      const update=await client.query(`UPDATE time_entries SET clock_in_instant=$3::timestamptz,clock_out_instant=$4::timestamptz
        WHERE id=$1 AND employee_id=$2 AND $3::timestamptz AT TIME ZONE 'America/New_York'=clock_in
        AND $4::timestamptz AT TIME ZONE 'America/New_York'=clock_out AND $4::timestamptz>$3::timestamptz
        AND (recurring_resolved_instant(clock_in,clock_in_instant) IS NULL OR recurring_resolved_instant(clock_in,clock_in_instant)=$3::timestamptz)
        AND (recurring_resolved_instant(clock_out,clock_out_instant) IS NULL OR recurring_resolved_instant(clock_out,clock_out_instant)=$4::timestamptz) RETURNING id`,[entryId,id,ci,co]);
      if(!update.rows.length)throw Object.assign(new Error('Verified instants must match the saved Eastern times and any already-known endpoint, with clock-out later than clock-in'),{statusCode:409});
      await client.query(`INSERT INTO timeclock_audit_log(actor_employee_id,action,target_type,target_id,details)
        VALUES($1,'resolve_ambiguous_punch','time_entry',$2,$3)`,[req.user.id,String(entryId),{employee_id:id,prior:row,clock_in_instant:ci,clock_out_instant:co,reason}]);
      await client.query('COMMIT');return res.json({message:'Verified punch instants saved'});
    }catch(err){if(client)await client.query('ROLLBACK').catch(()=>{});if(['23P01','23514'].includes(err.code))err.statusCode=409;return fail(res,err);}
    finally{if(client)client.release();}
  });
  router.post('/admin/recurring-schedules/:employeeId/suppress',...gate,(req,res)=>resolveDay(req,res));
  router.post('/admin/recurring-schedules/:employeeId/acknowledge',...gate,(req,res)=>resolveDay(req,res,{acknowledge:true}));
  router.post('/admin/recurring-schedules/:employeeId',...gate,async(req,res)=>{
    let client;
    try{
      const id=employeeId(req.params.employeeId);
      if(!await scope(req.user,id))return res.status(403).json({error:'Access denied'});
      client=await pool.connect();
      await client.query('BEGIN');
      const employee=await client.query("SELECT id,department_id,active,is_active FROM employees WHERE id=$1 FOR NO KEY UPDATE",[id]);
      if(!await canAccessEmployee(req.user,id,['app_admin'],client,{lockActor:true}))throw Object.assign(new Error('Access denied'),{statusCode:403});
      const e=employee.rows[0];
      if(!e){await client.query('ROLLBACK');return res.status(404).json({error:'Employee not found'});}
      // Recheck the locked employee's department, without relying on an earlier read.
      if(req.user.app_admin_scope!=='all' && !(Number(req.user.department_id)>0 && Number(req.user.department_id)===Number(e.department_id))){
        await client.query('ROLLBACK');return res.status(403).json({error:'Access denied'});
      }
      const latest=await client.query('SELECT id::text AS id,state FROM recurring_schedule_revisions WHERE employee_id=$1 ORDER BY id DESC LIMIT 1',[id]);
      const previous=latest.rows[0];
      const expected=req.body?.expected_revision_id;
      if((previous ? expected!==previous.id : expected!==null)){
        await client.query('ROLLBACK');return res.status(409).json({error:'Schedule changed; reload before saving'});
      }
      const date=await client.query("SELECT to_char((now() AT TIME ZONE 'America/New_York')::date,'YYYY-MM-DD') AS today");
      const v=validateSchedule(req.body,date.rows[0].today);
      if(v.state==='active' && (!e.active || e.is_active===false)){
        await client.query('ROLLBACK');return res.status(409).json({error:'Cannot activate a schedule for an inactive employee'});
      }
      if(!previous && v.state!=='active'){
        await client.query('ROLLBACK');return res.status(400).json({error:'Create a schedule first'});
      }
      // A revision remains authoritative until the next effective revision,
      // even after its end date. Never change an already signed/approved card.
      const locked=await client.query(`SELECT 1 FROM pay_period_approvals a WHERE a.employee_id=$1
        AND a.pay_period_end >= $2::date
        AND a.pay_period_start < COALESCE((SELECT min(r.effective_date) FROM recurring_schedule_revisions r
          WHERE r.employee_id=$1 AND r.effective_date>$2::date),'infinity'::date)
        AND (a.employee_signed_at IS NOT NULL OR a.supervisor_approved_at IS NOT NULL
          OR a.payroll_finalized_at IS NOT NULL OR a.status NOT IN ('open','returned_to_employee')) LIMIT 1`,[id,v.effective_date]);
      if(locked.rows.length)throw Object.assign(new Error('Schedule would affect a locked timecard. Reopen the card or choose an effective date in an open period.'),{statusCode:409});
      const inserted=await client.query(`INSERT INTO recurring_schedule_revisions
        (employee_id,actor_employee_id,state,effective_date,end_date,days,clock_in,clock_out,lunch_minutes)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id::text AS id`,
        [id,req.user.id,v.state,v.effective_date,v.end_date,v.days,v.clock_in,v.clock_out,v.lunch_minutes]);
      // Audit and revision are committed together. Never silently save unaudited changes.
      await client.query(`INSERT INTO timeclock_audit_log(actor_employee_id,action,target_type,target_id,details)
        VALUES($1,$2,$3,$4,$5)`,[req.user.id,'recurring_schedule_revision','employee',String(id),{previous_revision_id:previous?.id||null,revision_id:inserted.rows[0].id,...v}]);
      await client.query('COMMIT');
      return res.status(201).json({id:inserted.rows[0].id});
    }catch(err){if(client)await client.query('ROLLBACK').catch(()=>{});return fail(res,err);}
    finally{if(client)client.release();}
  });
  return router;
}
module.exports={createRecurringSchedulesRouter};
