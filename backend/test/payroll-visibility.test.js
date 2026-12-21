'use strict';
const assert=require('assert');
const fs=require('fs');
const path=require('path');
const vm=require('node:vm');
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
async function printRefresh(){
  const html=fs.readFileSync(path.resolve(__dirname,'../../frontend/payroll-timecards.html'),'utf8');
  const script=html.match(/<script>([\s\S]*?)<\/script>/)[1].replace(/\n\s*loadTimecards\(\);/,'');
  const requests=[];
  let printed=0,output='';
  const button={disabled:true},container={
    set textContent(v){output=v;},get textContent(){return output;},
    set innerHTML(v){output=v;},get innerHTML(){return output;}
  };
  const sandbox={SafeHtml:{escape:v=>String(v??'')},URLSearchParams,
    document:{getElementById:id=>id==='printButton'?button:container},
    window:{location:{search:''},print:()=>printed++},localStorage:{getItem:()=>null},
    fetch:()=>new Promise((resolve,reject)=>requests.push({resolve,reject}))};
  vm.createContext(sandbox);
  vm.runInContext(script+'\nrenderEmployeeTable=()=>"";',sandbox);
  const load=()=>vm.runInContext('loadTimecards()',sandbox);
  const print=()=>vm.runInContext('printLoadedTimecards()',sandbox);
  const ok=name=>({ok:true,status:200,json:async()=>({pay_period_start:'2026-11-16',pay_period_end:'2026-11-29',rows:[{employee_id:7,first_name:name}]})});
  const blocked={ok:false,status:409,json:async()=>({error:'Unresolved payroll coverage',recurring_conflicts:[{employee_id:7,dates:['2026-11-18']}]})};
  let pending=load();assert(button.disabled);requests.shift().resolve(ok('Previously loaded'));await pending;
  assert(!button.disabled);assert(output.includes('Previously loaded'));print();assert.equal(printed,1);
  pending=load();assert(button.disabled);assert(!output.includes('Previously loaded'));print();assert.equal(printed,1);
  requests.shift().resolve(blocked);await pending;assert(button.disabled);assert(output.includes('2026-11-18'));
  const stale=load(),latest=load(),earlier=requests.shift(),newer=requests.shift();
  newer.resolve(blocked);await latest;earlier.resolve(ok('Stale success'));await stale;
  assert(button.disabled);assert(!output.includes('Stale success'));assert(output.includes('Unresolved payroll coverage'));
  const oldFailure=load(),newGood=load(),older=requests.shift(),good=requests.shift();
  good.resolve(ok('Fresh response'));await newGood;older.reject(new Error('Stale network error'));await oldFailure;
  assert(!button.disabled);assert(output.includes('Fresh response'));assert(!output.includes('Stale network error'));
}
corrections().then(printRefresh).then(()=>console.log('payroll visibility tests: PASS')).catch(err=>{console.error(err);process.exitCode=1});
