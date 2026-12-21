'use strict';

// Keep wall timestamps separate from absolute instants throughout re-pairing.
const eastern = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});
function easternWall(date) {
  const p = Object.fromEntries(eastern.formatToParts(date).map(x => [x.type,x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}.${String(date.getUTCMilliseconds()).padStart(3,'0')}`;
}
function punchError(message,statusCode=409) { return Object.assign(new Error(message),{statusCode}); }
function wallInput(value) {
  // pg returns timestamp WITHOUT time zone as a local Date, not an instant.
  if (value instanceof Date) {
    const p=n=>String(n).padStart(2,'0');
    return `${value.getFullYear()}-${p(value.getMonth()+1)}-${p(value.getDate())} ${p(value.getHours())}:${p(value.getMinutes())}:${p(value.getSeconds())}.${String(value.getMilliseconds()).padStart(3,'0')}`;
  }
  return String(value||'');
}
function parsePunchEvent(value) {
  const m=wallInput(value).match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/);
  if(!m) throw punchError('Valid punch date and time are required',400);
  const wall=`${m[1]} ${m[2]}:${m[3]||'00'}.${(m[4]||'').padEnd(3,'0')}`;
  if(m[5]==='Z'||m[5]==='+00:00') {
    const instant=new Date(wall.replace(' ','T')+'Z');
    if(!Number.isFinite(+instant)||instant.toISOString().slice(0,23)!==wall.replace(' ','T'))throw punchError('Valid punch date and time are required',400);
    return {timestamp:easternWall(instant),instant};
  }
  const candidates=['-04:00','-05:00'].map(offset=>new Date(wall.replace(' ','T')+offset))
    .filter(d=>Number.isFinite(+d)&&easternWall(d)===wall);
  if(m[5]) {
    const instant=new Date(wall.replace(' ','T')+m[5]);
    if(!Number.isFinite(+instant)||!candidates.some(d=>+d===+instant))
      throw punchError('Punch offset does not match the selected Eastern wall time');
    return {timestamp:wall,instant};
  }
  if(!candidates.length) throw punchError('Nonexistent or invalid Eastern punch time; enter the actual date and time');
  if(candidates.length!==1) throw punchError('Ambiguous Eastern punch time; specify the actual offset (-04:00 or -05:00)');
  return {timestamp:wall,instant:candidates[0]};
}
function parsePunchTimestamp(value) { return parsePunchEvent(value).instant; }
function retained(entry,kind) {
  const timestamp=entry[kind+'_wall']||wallInput(entry[kind]);
  const verified=entry[kind+'_instant'];
  if(verified) {
    const instant=new Date(verified), wall=easternWall(instant);
    return {timestamp:wall,instant};
  }
  return parsePunchEvent(timestamp);
}
// A legacy wall-only value equal to the existing endpoint retains its verified
// instant. A changed ambiguous wall time must carry an explicit occurrence.
function resolveEndpoint(value,entry,kind,verified=null) {
  if(value==null||value==='') return null;
  if(verified!=null) {
    const instant=new Date(verified);
    if(!Number.isFinite(+instant))throw punchError('Invalid verified punch instant');
    const wall=easternWall(instant);
    const v=wallInput(value).replace('T',' ');
    const m=v.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?$/);
    if(!m||m[1]+'.'+(m[2]||'').padEnd(3,'0')!==wall)
      throw punchError('Verified punch instant does not match the requested Eastern wall time');
    return {timestamp:wall,instant};
  }
  const raw=wallInput(value).replace('T',' ');
  if(entry?.[kind+'_instant'] && !/(?:Z|[+-]\d{2}:\d{2})$/.test(raw)) {
    const old=retained(entry,kind);
    if((raw.length===16?raw+':00':raw.split('.')[0])===old.timestamp.split('.')[0] &&
        Number((raw.split('.')[1]||'').padEnd(3,'0'))===old.instant.getUTCMilliseconds())return old;
  }
  return parsePunchEvent(value);
}
function resolveCorrection({entry=null,clockIn=null,clockOut=null,verifiedIn=null,verifiedOut=null,retainMissing=true,requireOut=false}={}) {
  const ci=clockIn==null&&retainMissing&&entry?.clock_in?retained(entry,'clock_in'):resolveEndpoint(clockIn,entry,'clock_in',verifiedIn);
  const co=clockOut==null&&retainMissing&&entry?.clock_out?retained(entry,'clock_out'):resolveEndpoint(clockOut,entry,'clock_out',verifiedOut);
  if(!ci)throw punchError('Clock in is required',400);
  if(requireOut&&!co)throw punchError('Clock out is required for a missing workday request',400);
  if(co&&+co.instant<=+ci.instant)throw punchError('Clock out must be after clock in. Check AM/PM and the date.',400);
  return {clock_in:ci.timestamp,clock_out:co?.timestamp||null,clock_in_instant:ci.instant,clock_out_instant:co?.instant||null};
}
const WALL_COLUMNS = "*,to_char(clock_in,'YYYY-MM-DD HH24:MI:SS.MS') AS clock_in_wall,to_char(clock_out,'YYYY-MM-DD HH24:MI:SS.MS') AS clock_out_wall,to_char(clock_in,'YYYY-MM-DD HH24:MI:SS.US') AS clock_in_audit_wall,to_char(clock_out,'YYYY-MM-DD HH24:MI:SS.US') AS clock_out_audit_wall,recurring_resolved_instant(clock_in,clock_in_instant)::text AS clock_in_audit_instant,recurring_resolved_instant(clock_out,clock_out_instant)::text AS clock_out_audit_instant";
const REQUEST_COLUMNS = "*,to_char(requested_clock_in,'YYYY-MM-DD HH24:MI:SS.MS') AS requested_clock_in_wall,to_char(requested_clock_out,'YYYY-MM-DD HH24:MI:SS.MS') AS requested_clock_out_wall";
function requestedEvent(request,kind) {
  const value=request['requested_'+kind+'_wall']||request['requested_'+kind];
  return resolveEndpoint(value,null,kind,request['requested_'+kind+'_instant']);
}
function assertSameDayEntries(rows,day){
  for(const entry of rows){
    if(entry.clock_out && wallInput(entry.clock_out_wall||entry.clock_out).slice(0,10)!==day)
      throw punchError('This day contains an overnight shift. Use individual time-entry corrections; the day editor cannot safely rebuild it.');
  }
}
// Shared conservative date coverage for unresolved historical endpoints. The
// ending date is included deliberately; no instant is guessed.
function unresolvedPunchSQL(alias='') {
  const p=alias?alias+'.':'';
  return `(recurring_resolved_instant(${p}clock_in,${p}clock_in_instant) IS NULL OR
    (${p}clock_out IS NOT NULL AND recurring_resolved_instant(${p}clock_out,${p}clock_out_instant) IS NULL))`;
}
function punchTouchesDatesSQL(alias,start,end) {
  const p=alias?alias+'.':'';
  return `(${p}clock_in::date<=${end} AND COALESCE(${p}clock_out,${p}clock_in)::date>=${start})`;
}
// Resolved rows use the same half-open interval as the database constraint.
// Exclude only rows that the caller will replace under the employee lock.
async function findPunchOverlap(db,employeeId,excludeId,pair,rebuiltIds=[]) {
  return db.query(`SELECT id FROM time_entries WHERE employee_id=$1
    AND ($2::int IS NULL OR id<>$2) AND NOT(id=ANY($7::int[])) AND deleted_at IS NULL AND (
      (recurring_resolved_instant(clock_in,clock_in_instant) IS NOT NULL
       AND (clock_out IS NULL OR recurring_resolved_instant(clock_out,clock_out_instant) IS NOT NULL)
       AND recurring_resolved_instant(clock_in,clock_in_instant)<COALESCE($6::timestamptz,($3::timestamp::date+interval '1 day') AT TIME ZONE 'America/New_York')
       AND COALESCE(recurring_resolved_instant(clock_out,clock_out_instant),(clock_in::date+interval '1 day') AT TIME ZONE 'America/New_York')>$5::timestamptz)
      OR (${unresolvedPunchSQL()} AND ${punchTouchesDatesSQL('','$3::timestamp::date','COALESCE($4::timestamp,$3::timestamp)::date')}))
    LIMIT 1 FOR UPDATE`,[employeeId,excludeId,pair.clock_in,pair.clock_out,pair.clock_in_instant,pair.clock_out_instant,rebuiltIds]);
}
async function assertNoPunchOverlap(db,employeeId,excludeId,pair,rebuiltIds=[]) {
  const overlap=await findPunchOverlap(db,employeeId,excludeId,pair,rebuiltIds);
  if(overlap.rows.length) throw punchError('This punch would overlap another time entry or an unresolved historical timestamp. Review the affected dates first.');
}
module.exports={findPunchOverlap,assertNoPunchOverlap,unresolvedPunchSQL,punchTouchesDatesSQL,easternWall,wallInput,parsePunchEvent,parsePunchTimestamp,retained,resolveEndpoint,resolveCorrection,requestedEvent,WALL_COLUMNS,REQUEST_COLUMNS,assertSameDayEntries};
