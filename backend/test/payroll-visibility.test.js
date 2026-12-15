'use strict';
const assert=require('assert');
const fs=require('fs');
const path=require('path');
const {showPayrollTimecard}=require('../lib/payroll-visibility');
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
const page=fs.readFileSync(path.resolve(__dirname,'../../frontend/payroll.html'),'utf8');
assert(page.includes('id="hideZeroHourTimecards" type="checkbox" checked'));
assert(page.includes('renderSummaryCards(rows)'));
assert(page.includes('renderDepartmentSummary(rows)'));
assert(page.includes('show_when_hiding_zero_hours !== false'));
console.log('payroll visibility tests: PASS');
