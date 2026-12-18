'use strict';

const assert=require('assert');
const {finalizationState,assertRecurringOutputReady}=require('../routes/payroll');
const {displayedRecurringConflictDays}=require('../lib/recurring-generation-conflicts');

const period={pay_period_start:'2026-09-07',pay_period_end:'2026-09-20'};

function fakeDb({
  approval={
    id:10,
    employee_signed_at:'2026-09-20T17:00:00',
    supervisor_approved_at:'2026-09-21T08:00:00',
    payroll_finalized_at:null,
    status:'supervisor_approved',
  },
  openPunches=0,
  pendingChanges=0,
  pendingLeave=0,
  pendingLunch=0,
}={}){
  return {
    async query(sql){
      if(sql.includes('FROM pay_period_approvals')) return {rows:approval?[approval]:[]};
      if(sql.includes('FROM time_entries')&&sql.includes('clock_out IS NULL')) return {rows:[{count:openPunches}]};
      if(sql.includes('FROM time_change_requests')) return {rows:[{count:pendingChanges}]};
      if(sql.includes('FROM leave_entries')) return {rows:[{count:pendingLeave}]};
      if(sql.includes('FROM forced_lunch_waiver_requests')) return {rows:[{count:pendingLunch}]};
      if(sql.includes('SELECT weekly_hours_cap FROM employees')) return {rows:[{weekly_hours_cap:null}]};
      if(sql.includes('FROM weekly_cap_extra_hours')) return {rows:[]};
      if(sql.includes('FROM forced_lunch_setting_history')) return {rows:[]};
      if(sql.includes('FROM forced_lunch_waivers')) return {rows:[]};
      if(sql.includes('FROM weekly_hours_cap_history')) return {rows:[]};
      if(sql.includes('SELECT recurring_resolved_instant(clock_in,clock_in_instant)')) return {rows:[]};
      if(sql.includes('SELECT leave_date,leave_type')) return {rows:[]};
      throw new Error('Unexpected test query: '+sql);
    },
  };
}

(async()=>{
  let state=await finalizationState(fakeDb(),2,period,{lock:true});
  assert.deepStrictEqual(state.blockers,[]);
  assert.strictEqual(state.approval.id,10);

  state=await finalizationState(fakeDb({approval:null}),2,period);
  assert(state.blockers.includes('Timecard has not been submitted'));

  state=await finalizationState(fakeDb({
    approval:{
      id:11,
      employee_signed_at:null,
      supervisor_approved_at:null,
      payroll_finalized_at:null,
      status:'open',
    },
    openPunches:1,
    pendingChanges:1,
    pendingLeave:1,
    pendingLunch:1,
  }),2,period);
  assert(state.blockers.includes('Employee signature or documented supervisor override is missing'));
  assert(state.blockers.includes('Supervisor approval is missing'));
  assert(state.blockers.includes('Open punch remains in the pay period'));
  assert(state.blockers.includes('Pending punch correction remains'));
  assert(state.blockers.includes('Pending leave request remains'));
  assert(state.blockers.includes('Pending lunch-waiver request remains'));

  state=await finalizationState(fakeDb({approval:{id:13,employee_signed_at:null,supervisor_override_reason:'Employee unavailable',supervisor_employee_id:9,supervisor_approved_at:'2026-09-21T08:00:00',status:'supervisor_approved'}}),2,period);
  assert.deepStrictEqual(state.blockers,[]);

  state=await finalizationState(fakeDb({approval:{id:14,employee_signed_at:null,supervisor_override_reason:' ',supervisor_employee_id:9,supervisor_approved_at:'2026-09-21T08:00:00',status:'supervisor_approved'}}),2,period);
  assert(state.blockers.includes('Employee signature or documented supervisor override is missing'));

  state=await finalizationState(fakeDb({
    approval:{
      id:12,
      employee_signed_at:'2026-09-20T17:00:00',
      supervisor_approved_at:'2026-09-21T08:00:00',
      payroll_finalized_at:'2026-09-21T09:00:00',
      status:'payroll_finalized',
    },
  }),2,period);
  assert.deepStrictEqual(state.blockers,[]);

  const finalizationQueries=[];
  const db=fakeDb({openPunches:1});
  state=await finalizationState({query:async(sql,args)=>{
    finalizationQueries.push(sql);
    return db.query(sql,args);
  }},2,period);
  assert(state.blockers.includes('Open punch remains in the pay period'));
  const openPunchQuery=finalizationQueries.find(sql=>sql.includes('FROM time_entries'));
  assert(openPunchQuery.includes('clock_out IS NULL'));
  assert(!openPunchQuery.includes('CURRENT_DATE')&&!openPunchQuery.includes('NOW()'),
    'a prior-day incomplete punch must continue to block finalization');

  const conflict=async(_db,id)=>id===2?['2026-09-08']:[];
  await assert.rejects(assertRecurringOutputReady({},[2,3],period,conflict),e=>e.statusCode===409&&e.recurringConflicts[0].employee_id===2);
  await assertRecurringOutputReady({},[3],period,conflict);
  state=await finalizationState(fakeDb(),2,period,{recurringConflictCheck:conflict});
  assert(state.blockers.some(b=>b.includes('2026-09-08')));
  assert.deepEqual(displayedRecurringConflictDays([{system_generated:true,entry_date_iso:'2026-09-08'}],[{status:'approved',leave_date_iso:'2026-09-08',hours:8}]),['2026-09-08']);
  assert.deepEqual(displayedRecurringConflictDays([{system_generated:true,entry_date_iso:'2026-09-08'},{system_generated:false,entry_date_iso:'2026-09-08'}],[]),['2026-09-08']);
  console.log('payroll-finalization tests: PASS');
})().catch(err=>{
  console.error(err);
  process.exitCode=1;
});


