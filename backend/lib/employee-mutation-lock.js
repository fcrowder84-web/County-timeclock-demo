'use strict';
// All application mutations affecting an employee's punches, leave, lunch,
// caps or approvals must acquire this employee row before dependent row locks
// and retain it until commit. Generation takes the same lock with NOWAIT.
async function lockEmployeeMutation(db,id,{nowait=false}={}){
  return db.query('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE'+(nowait?' NOWAIT':''),[id]);
}
const allowed=new Set(['time_entries','time_change_requests','leave_entries','forced_lunch_waiver_requests']);
async function lockEmployeeForRecord(db,table,id){
  if(!allowed.has(table))throw Error('Unsupported employee mutation record');
  // Resolve the owner without locking the dependent record first. Employee
  // ownership is immutable through application correction routes.
  return db.query('SELECT id FROM employees WHERE id=(SELECT employee_id FROM '+table+' WHERE id=$1) FOR NO KEY UPDATE',[id]);
}
module.exports={lockEmployeeMutation,lockEmployeeForRecord};
