'use strict';
function showPayrollTimecard(row){
  return Number(row.payable_hours||0)>0 || row.has_payroll_exception===true;
}
module.exports={showPayrollTimecard};
