'use strict';
const { getHolidayCalendar, findFixedHoliday } = require('./holiday-calendar');
const { summarizeTimecard } = require('./timecard-summary');
const { shiftDate } = require('./pay-period');

const localFormatter = new Intl.DateTimeFormat('en-CA',{
  timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',hourCycle:'h23'
});
function localParts(ms) {
  const p=Object.fromEntries(localFormatter.formatToParts(new Date(ms)).map(x=>[x.type,x.value]));
  return {date:p.year+'-'+p.month+'-'+p.day,time:p.hour+':'+p.minute};
}
function minutes(t){const [h,m]=t.split(':').map(Number);return h*60+m;}
function hhmm(m){return String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0');}
function localInstant(day,m) {
  const t=hhmm(m);
  const base=Date.parse(day+'T'+t+':00Z');
  // Eastern civil time can have two valid instants in the autumn or none in spring.
  const matches=[4,5].map(h=>base+h*3600000).filter(ms=>{
    const p=localParts(ms);return p.date===day&&p.time===t;
  });
  return matches.length===1?matches[0]:null;
}
function selectedRevision(revisions,day) {
  return revisions.filter(r=>r.effective_date<=day)
    .reduce((a,b)=>!a||b.effective_date>a.effective_date||(b.effective_date===a.effective_date&&BigInt(b.id)>BigInt(a.id))?b:a,null);
}
function planDay({day,revisions,employee,approvals=[],entries=[],leaves=[],pendingCorrection=false,pendingLunch=false,lunchSettings=[],waivers=[],asOf=new Date(),holidayCalendar=null}) {
  const r=selectedRevision(revisions,day);
  const out=(state,reason,more={})=>({work_date:day,revision_id:r?.id??null,state,reason,...more});
  if(!r||r.state!=='active'||(r.end_date&&day>r.end_date))return out('skipped','no_active_schedule');
  const dow=new Date(day+'T12:00:00Z').getUTCDay()||7;
  if(!r.days.includes(dow))return out('skipped','not_scheduled');
  if(!employee.active||employee.is_active===false)return out('skipped','inactive_employee');
  // Completed calendar days only. Never propose work before the day has ended.
  if(day>=localParts(asOf).date)return out('skipped','day_not_complete');
  if(approvals.some(a=>a.payroll_finalized_at||a.supervisor_approved_at||a.employee_signed_at||!['open','returned_to_employee'].includes(a.status)))return out('blocked','timecard_locked');
  if(entries.length)return out('blocked','existing_or_voided_entry');
  if(pendingCorrection||pendingLunch)return out('blocked','pending_request');
  if(leaves.some(l=>l.status==='pending'))return out('blocked','pending_leave');
  const calendar=holidayCalendar ? (holidayCalendar.confirmed ? holidayCalendar.holidays : []) : getHolidayCalendar(Number(day.slice(0,4)));
  if(!calendar.length)return out('review','county_holiday_calendar_missing');
  const start=minutes(r.clock_in),end=minutes(r.clock_out),lunch=Number(r.lunch_minutes),net=end-start-lunch;
  if(!Number.isInteger(net)||net<=0||lunch<0)return out('review','invalid_schedule');
  const approved=leaves.filter(l=>l.status==='approved');
  const leaveMinutes=approved.reduce((n,l)=>n+Number(l.quarter_hours)*15,0);
  if(findFixedHoliday(day,calendar)){
    const holidayMinutes=approved.filter(l=>['holiday','holiday_leave','regular_holiday','regular_holiday_leave'].includes(l.leave_type)).reduce((n,l)=>n+Number(l.quarter_hours)*15,0);
    return holidayMinutes>=net?out('skipped','county_holiday'):out('review','holiday_credit_needs_review');
  }
  if(approved.length){
    if(leaveMinutes>=net)return out('skipped','full_day_approved_leave');
    // Leave records carry hours, not start/end times. Do not invent which hours were worked.
    return out('review','partial_day_approved_leave',{approved_leave_minutes:leaveMinutes,planned_work_minutes:net-leaveMinutes});
  }
  const a=localInstant(day,start),b=localInstant(day,end);
  if(a===null||b===null||b-a!==(end-start)*60000)return out('review','daylight_saving_transition');
  const intervals=[];
  const add=(x,y)=>{const i=localInstant(day,x),o=localInstant(day,y);if(i===null||o===null||o<=i)return false;intervals.push({entry_date_iso:day,clock_in:new Date(i).toISOString(),clock_out:new Date(o).toISOString()});return true;};
  if(lunch){
    // Use an explicit unpaid gap; pick a quarter-hour boundary near the midpoint.
    const mid=Math.floor((start+net/2)/15)*15;
    if(mid<=start||mid+lunch>=end||!add(start,mid)||!add(mid+lunch,end))return out('review','lunch_interval_requires_review');
  }else if(!add(start,end))return out('review','invalid_interval');
  // Verify the same rounding and forced lunch rules used by actual timecards.
  const summary=summarizeTimecard({entries:intervals,payPeriodStart:day,forcedLunchSettings:lunchSettings,lunchWaivers:waivers,asOf});
  const credited=Math.round(summary.period.total_worked_hours*60);
  if(credited!==net)return out('review','rounding_or_forced_lunch_conflict',{planned_work_minutes:net,calculated_work_minutes:credited});
  return out('candidate','ready_for_review',{planned_work_minutes:net,calculated_work_minutes:credited,intervals});
}
function enumerateDays(start,end,max=31){
  const valid=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
  if(!valid(start)||!valid(end)||start>end)throw Object.assign(new Error('Invalid preview date range'),{statusCode:400});
  const days=[];
  for(let d=start;d<=end;d=shiftDate(d,1)){
    if(days.length>=max)throw Object.assign(new Error('Preview limited to '+max+' days'),{statusCode:400});
    days.push(d);
  }
  return days;
}
module.exports={planDay,selectedRevision,enumerateDays};
