"use strict";
const {wallInput,resolveEndpoint}=require('./punch-timestamps');
function auditEndpoint(entry,kind){
  if(!entry?.[kind])return {wall:null,instant:null};
  const wall=entry[kind+'_audit_wall']||entry[kind+'_wall']||wallInput(entry[kind]);
  if(Object.prototype.hasOwnProperty.call(entry,kind+'_audit_instant'))return {wall,instant:entry[kind+'_audit_instant']};
  try {return {wall,instant:resolveEndpoint(wall,null,kind,entry[kind+'_instant']).instant};}
  catch(err){if(!err.statusCode)throw err;return {wall,instant:null};}
}
async function writePunchAudit(db,entryId,actor,oldEntry,nextEntry,reason){
  const [oi,oo,ni,no]=[auditEndpoint(oldEntry,'clock_in'),auditEndpoint(oldEntry,'clock_out'),auditEndpoint(nextEntry,'clock_in'),auditEndpoint(nextEntry,'clock_out')];
  return db.query(`INSERT INTO time_entry_audit(time_entry_id,changed_by_employee_id,old_clock_in,old_clock_out,new_clock_in,new_clock_out,reason,
    old_clock_in_instant,old_clock_out_instant,new_clock_in_instant,new_clock_out_instant)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [entryId,actor,oi.wall,oo.wall,ni.wall,no.wall,reason,oi.instant,oo.instant,ni.instant,no.instant]);
}
module.exports={writePunchAudit};
