'use strict';

// Write through the caller's connection; propagate every failure. Durable
// mutations that require an audit must call this before committing.
async function writeAudit(db,actorEmployeeId,action,targetType=null,targetId=null,details=null){
  await db.query(
    'INSERT INTO timeclock_audit_log(actor_employee_id,action,target_type,target_id,details) VALUES($1,$2,$3,$4,$5)',
    [actorEmployeeId||null,action,targetType,targetId==null?null:String(targetId),details==null?null:JSON.stringify(details)],
  );
}
module.exports={writeAudit};
