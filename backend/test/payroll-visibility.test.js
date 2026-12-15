'use strict';
const assert=require('assert');
const fs=require('fs');
const path=require('path');
const {showPayrollTimecard,decoratePayrollRow}=require('../lib/payroll-visibility');
const rows=[
  {id:1,payable_hours:0,has_payroll_exception:false,status:'supervisor_approved'},
  {id:2,payable_hours:8,has_payroll_exception:false},
  {id:3,payable_hours:0,has_payroll_exception:true},
  {id:4,payable_hours:4,has_payroll_exception:false,worked_hours:0},
];
assert.deepStrictEqual(rows.filter(showPayrollTimecard).map(row=>row.id),[2,3,4]);
assert.strictEqual(rows.length,4);
const count=items=>({complete:items.filter(row=>row.status==='supervisor_approved').length,incomplete:items.filter(row=>row.status!=='supervisor_approved').length});
assert.deepStrictEqual(count(rows.filter(showPayrollTimecard)),{complete:0,incomplete:3});
assert.deepStrictEqual(count(rows),{complete:1,incomplete:3});
async function corrections(){
  const cappedWork=await decoratePayrollRow({id:5,has_payroll_exception:false},async()=>({period:{total_paid_hours:0,gross_worked_hours:8,total_leave_hours:0}}));
  assert(showPayrollTimecard(cappedWork));
  const shortPunch={id:6,has_recorded_worked_time:true,has_payroll_exception:false};
  await decoratePayrollRow(shortPunch,async()=>({period:{total_paid_hours:0,gross_worked_hours:0,total_leave_hours:0}}));
  assert(showPayrollTimecard(shortPunch));
  const cappedLeave=await decoratePayrollRow({id:7},async()=>({period:{total_paid_hours:0,gross_worked_hours:0,total_leave_hours:4}}));
  assert(showPayrollTimecard(cappedLeave));
  const badExtra=await decoratePayrollRow({id:8},async()=>({period:{total_paid_hours:0,cap_extra_invalid:true}}));
  assert(showPayrollTimecard(badExtra));
  let logged=false;
  const failed=await decoratePayrollRow({id:9},async()=>{throw new Error('calculation unavailable')},()=>{logged=true});
  assert.strictEqual(failed.calculation_warning,true);
  assert.strictEqual(failed.show_when_hiding_zero_hours,true);
  assert(logged);
  assert(!showPayrollTimecard({payable_hours:0,recorded_worked_hours:0,approved_leave_hours:0,has_payroll_exception:false}));
}
const page=fs.readFileSync(path.resolve(__dirname,'../../frontend/payroll.html'),'utf8');
assert(page.includes('id="hideZeroHourTimecards" type="checkbox" checked'));
assert(page.includes('renderSummaryCards(rows)'));
assert(page.includes('renderDepartmentSummary(rows)'));
assert(page.includes('show_when_hiding_zero_hours !== false'));
assert(page.includes('Hours calculation needs review'));
corrections().then(()=>console.log('payroll visibility tests: PASS')).catch(err=>{console.error(err);process.exitCode=1});
