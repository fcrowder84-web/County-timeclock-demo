'use strict';
const express = require('express');
const {validateSchedule} = require('../lib/recurring-schedules');
const {enumerateDays,selectedRevision} = require('../lib/recurring-generation-plan');
const {projection,loadDayPlan} = require('../lib/recurring-generation-context');
const {recurringReviewDaysByEmployee}=require('../lib/recurring-generation-conflicts');
const {generationEnabled} = require('../lib/recurring-generation-job');

function createRecurringSchedulesRouter({pool,requireUser,requireAnyPermission,canAccessEmployee}) {
  const router=express.Router();
  const gate=[requireUser,requireAnyPermission('app_admin')];
  const scope=async(user,id)=>canAccessEmployee(user,id,['app_admin']);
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
      const result=await pool.query(`SELECT e.id,e.first_name,e.last_name,e.active,e.is_active
        FROM employees e WHERE e.active=TRUE OR EXISTS
        (SELECT 1 FROM recurring_schedule_revisions r WHERE r.employee_id=e.id)
        ORDER BY e.last_name,e.first_name,e.id`);
      const employees=[];
      for(const e of result.rows)if(await scope(req.user,e.id))employees.push(e);
      const ids=employees.map(e=>e.id);
      const revisions=await pool.query(`SELECT ${projection}
        FROM recurring_schedule_revisions r WHERE r.employee_id=ANY($1::int[])
        ORDER BY r.employee_id,r.effective_date DESC,r.id DESC`,[ids]);
      const date=await pool.query("SELECT to_char((now() AT TIME ZONE 'America/New_York')::date,'YYYY-MM-DD') AS today");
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
      return res.json({employees,revisions:visible,latest_revision_ids,today,generation_enabled:generationEnabled()});
    }catch(err){return fail(res,err);}
  });
  router.get('/admin/recurring-schedules/:employeeId/review',...gate,async(req,res)=>{
    try{
      const id=employeeId(req.params.employeeId);
      if(!await scope(req.user,id))return res.status(403).json({error:'Access denied'});
      const result=await pool.query(`SELECT to_char(q.work_date,'YYYY-MM-DD') AS work_date,q.state,q.reason,q.first_attempt_at,q.last_attempt_at
        FROM recurring_generation_reviews q
        WHERE q.employee_id=$1 AND q.state IN ('review','blocked','retry','error')
        AND NOT EXISTS(SELECT 1 FROM recurring_generation_days g WHERE g.employee_id=q.employee_id AND g.work_date=q.work_date)
        ORDER BY q.work_date DESC`,[id]);
      if(!result.rows.length)return res.json([]);
      const days=result.rows.map(r=>r.work_date);
      const actionable=await recurringReviewDaysByEmployee(pool,[id],{pay_period_start:days.at(-1),pay_period_end:days[0]},{dates:days,includeFuture:false});
      const missing=new Set(actionable.get(id)||[]);
      return res.json(result.rows.filter(r=>missing.has(r.work_date)));
    }catch(err){return fail(res,err);}
  });
  router.get('/admin/recurring-schedules/:employeeId/history',...gate,async(req,res)=>{
    try {
      const id=employeeId(req.params.employeeId);
      if(!await scope(req.user,id))return res.status(403).json({error:'Access denied'});
      const result=await pool.query(`SELECT ${projection} FROM recurring_schedule_revisions r WHERE r.employee_id=$1 ORDER BY r.id DESC`,[id]);
      return res.json(result.rows);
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
  router.post('/admin/recurring-schedules/:employeeId/suppress',...gate,async(req,res)=>{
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
      if(!employee || (req.user.app_admin_scope!=='all' && !(Number(req.user.department_id)>0 && Number(req.user.department_id)===Number(employee.department_id))))throw Object.assign(new Error('Access denied'),{statusCode:403});
      const revision=selectedRevision((await client.query(`SELECT ${projection} FROM recurring_schedule_revisions r WHERE r.employee_id=$1 AND r.effective_date<=$2::date`,[id,day])).rows,day);
      if(!revision||revision.state!=='active'||(revision.end_date&&day>revision.end_date)||!revision.days.includes(new Date(day+'T12:00:00Z').getUTCDay()||7))throw Object.assign(new Error('No active scheduled workday on this date'),{statusCode:409});
      const approval=await client.query(`SELECT 1 FROM pay_period_approvals WHERE employee_id=$1 AND $2::date BETWEEN pay_period_start AND pay_period_end AND (payroll_finalized_at IS NOT NULL OR supervisor_approved_at IS NOT NULL OR employee_signed_at IS NOT NULL OR status NOT IN ('open','returned_to_employee')) LIMIT 1`,[id,day]);
      if(approval.rows.length)throw Object.assign(new Error('Timecard is locked'),{statusCode:409});
      const reserved=await client.query(`INSERT INTO recurring_generation_days(employee_id,work_date,revision_id,disposition)
        VALUES($1,$2::date,$3,'suppressed') ON CONFLICT(employee_id,work_date) DO NOTHING RETURNING id::text AS id`,[id,day,revision.id]);
      if(!reserved.rows.length)throw Object.assign(new Error('Date already processed; use existing timecard correction controls if entries were generated'),{statusCode:409});
      await client.query(`INSERT INTO timeclock_audit_log(actor_employee_id,action,target_type,target_id,details)
        VALUES($1,'recurring_generation_suppressed','employee',$2,$3)`,[req.user.id,String(id),{work_date:day,revision_id:revision.id,reason,ledger_id:reserved.rows[0].id}]);
      await client.query('COMMIT');
      return res.status(201).json({work_date:day,disposition:'suppressed'});
    }catch(err){if(client)await client.query('ROLLBACK').catch(()=>{});return fail(res,err);}
    finally{if(client)client.release();}
  });
  router.post('/admin/recurring-schedules/:employeeId',...gate,async(req,res)=>{
    let client;
    try{
      const id=employeeId(req.params.employeeId);
      if(!await scope(req.user,id))return res.status(403).json({error:'Access denied'});
      client=await pool.connect();
      await client.query('BEGIN');
      const employee=await client.query("SELECT id,department_id,active,is_active FROM employees WHERE id=$1 FOR NO KEY UPDATE",[id]);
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
