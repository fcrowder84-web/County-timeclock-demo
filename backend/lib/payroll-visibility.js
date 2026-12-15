'use strict';
function showPayrollTimecard(row){
  return Number(row.payable_hours||0)>0
    || Number(row.recorded_worked_hours||0)>0
    || row.has_recorded_worked_time===true
    || Number(row.approved_leave_hours||0)>0
    || row.cap_extra_invalid===true
    || row.calculation_warning===true
    || row.has_payroll_exception===true;
}
async function decoratePayrollRow(row,calculate,onError=()=>{}){
  try{
    const summary=await calculate(row);
    const period=summary.period||{};
    row.payable_hours=Number(period.total_paid_hours||0);
    row.recorded_worked_hours=Number(period.gross_worked_hours||0);
    row.approved_leave_hours=Number(period.total_leave_hours||0);
    row.cap_extra_invalid=period.cap_extra_invalid===true;
  }catch(err){
    row.calculation_warning=true;
    onError(err,row);
  }
  row.show_when_hiding_zero_hours=showPayrollTimecard(row);
  return row;
}
module.exports={showPayrollTimecard,decoratePayrollRow};
