'use strict';
const express = require('express');
const {validateSchedule} = require('../lib/recurring-schedules');
const {planDay,enumerateDays} = require('../lib/recurring-generation-plan');
const {findGeneration} = require('../lib/recurring-generation-store');

function createRecurringSchedulesRouter({pool,requireUser,requireAnyPermission,canAccessEmployee}) {
  const router=express.Router();
  const gate=[requireUser,requireAnyPermission('app_admin')];
  const scope=async(user,id)=>canAccessEmployee(user,id,['app_admin']);
  const projection="r.id::text AS id,r.employee_id,r.actor_employee_id,r.state,to_char(r.effective_date,'YYYY-MM-DD') AS effective_date,to_char(r.end_date,'YYYY-MM-DD') AS end_date,r.days,substring(r.clock_in::text,1,5) AS clock_in,substring(r.clock_out::text,1,5) AS clock_out,r.lunch_minutes,r.created_at";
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
      const revisions=await pool.query(`SELECT DISTINCT ON (r.employee_id) ${projection}
        FROM recurring_schedule_revisions r WHERE r.employee_id=ANY($1::int[])
        ORDER BY r.employee_id,r.id DESC`,[ids]);
      const date=await pool.query("SELECT to_char((now() AT TIME ZONE 'America/New_York')::date,'YYYY-MM-DD') AS today");
      return res.json({employees,revisions:revisions.rows,today:date.rows[0].today,generation_enabled:false});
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
      const emp=await client.query('SELECT id,department_id,active,is_active FROM employees WHERE id=$1',[id]);
      const employee=emp.rows[0];
      if(!employee)throw Object.assign(new Error('Employee not found'),{statusCode:404});
      if(req.user.app_admin_scope!=='all' && !(Number(req.user.department_id)>0 && Number(req.user.department_id)===Number(employee.department_id)))throw Object.assign(new Error('Access denied'),{statusCode:403});
      const asOf=(await client.query('SELECT clock_timestamp() AS as_of')).rows[0].as_of;
      const revisions=(await client.query(`SELECT ${projection} FROM recurring_schedule_revisions r WHERE r.employee_id=$1 AND r.effective_date<=$2::date ORDER BY r.id DESC`,[id,req.query.end])).rows;
      const lunchSettings=(await client.query(`SELECT to_char(effective_date,'YYYY-MM-DD') AS effective_date_iso,enabled,minutes FROM forced_lunch_setting_history WHERE employee_id=$1 AND effective_date<=$2::date ORDER BY effective_date`,[id,req.query.end])).rows;
      const plan=[];
      for(const day of dates){
        const args=[id,day];
        const prior=await findGeneration(client,id,day);
        if(prior){plan.push({work_date:day,revision_id:prior.revision_id,state:'blocked',reason:'already_processed'});continue;}
        const approvals=(await client.query(`SELECT status,employee_signed_at,supervisor_approved_at,payroll_finalized_at FROM pay_period_approvals WHERE employee_id=$1 AND $2::date BETWEEN pay_period_start AND pay_period_end`,args)).rows;
        const entries=(await client.query(`SELECT id FROM time_entries WHERE employee_id=$1 AND clock_in<($2::date+INTERVAL '1 day') AND (clock_in>=$2::date OR clock_out>$2::date) LIMIT 1`,args)).rows;
        const leaves=(await client.query(`SELECT status,quarter_hours FROM leave_entries WHERE employee_id=$1 AND leave_date=$2::date AND status IN ('pending','approved')`,args)).rows;
        const requests=(await client.query(`SELECT EXISTS(SELECT 1 FROM time_change_requests tcr LEFT JOIN time_entries te ON te.id=tcr.time_entry_id
          WHERE tcr.employee_id=$1 AND tcr.status='pending' AND (te.clock_in::date=$2::date OR tcr.requested_clock_in::date=$2::date OR tcr.requested_clock_out::date=$2::date)) AS correction,
          EXISTS(SELECT 1 FROM forced_lunch_waiver_requests WHERE employee_id=$1 AND work_date=$2::date AND status='pending') AS lunch`,args)).rows[0];
        const waivers=(await client.query(`SELECT to_char(work_date,'YYYY-MM-DD') AS work_date_iso,active FROM forced_lunch_waivers WHERE employee_id=$1 AND work_date=$2::date AND active=TRUE`,args)).rows;
        plan.push(planDay({day,revisions,employee,approvals,entries,leaves,pendingCorrection:requests.correction,pendingLunch:requests.lunch,lunchSettings,waivers,asOf}));
      }
      await client.query('COMMIT');
      return res.json({employee_id:id,read_only:true,generation_enabled:false,days:plan});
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
      const employee=await client.query("SELECT id,department_id,active,is_active FROM employees WHERE id=$1 FOR UPDATE",[id]);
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
