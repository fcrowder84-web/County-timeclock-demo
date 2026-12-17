'use strict';
(() => {
const $=id=>document.getElementById(id);
const names=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
let employees=[], revisions=[], latestRevisionIds={}, editingRevisionId=null, today='', saving=false;
let reviewRequestId=0,nextReviewBefore=null;
const api=async(path,opts={})=>{
  const r=await fetch('/api/admin/recurring-schedules'+path,{...opts,headers:{Authorization:'Bearer '+localStorage.getItem('timeclock_token'),'Content-Type':'application/json'}});
  const d=await r.json().catch(()=>({}));
  if(!r.ok)throw new Error(d.error||'Request failed');
  return d;
};
const status=(s,error=false)=>{$('status').textContent=s;$('status').className=error?'error':'';};
const tomorrow=()=>{const d=new Date(today+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+1);return d.toISOString().slice(0,10);};
const current=()=>revisions.find(r=>r.id===editingRevisionId&&String(r.employee_id)===$('employee').value)||revisions.find(r=>String(r.employee_id)===$('employee').value);
const selectedDays=()=>Array.from($('days').querySelectorAll('input:checked'),el=>Number(el.value));
const clock=v=>{const [h,m]=v.split(':').map(Number);return h*60+m;};
function preview(){
 const n=clock($('clockOut').value)-clock($('clockIn').value)-Number($('lunch').value);
 const count=selectedDays().length;
 $('preview').textContent=Number.isFinite(n)&&n>0&&Number($('lunch').value)>=0&&count>0?'Planned hours: '+(n/60).toFixed(2)+' daily / '+(n*count/60).toFixed(2)+' weekly / '+(n*count*2/60).toFixed(2)+' biweekly':'Select valid hours and days.';
}
function buttons(){
 const r=current(), e=employees.find(e=>String(e.id)===$('employee').value);
 $('save').disabled=saving||!e||!e.active||e.is_active===false;
 $('suspend').disabled=saving||!r||r.state!=='active';
 $('resume').disabled=saving||!r||r.state!=='suspended'||!e||!e.active||e.is_active===false;
 $('remove').disabled=saving||!r||r.state==='removed';
 $('showHistory').disabled=saving||!r;
 $('employee').disabled=saving;
}
function edit(revisionId=null){
 editingRevisionId=typeof revisionId==='string'?revisionId:null;
 const r=current();
 $('revisionInfo').textContent=r?(r.timeline==='pending'?'Pending change: ':'Current schedule: ')+r.state+' · effective '+r.effective_date+(r.end_date?' · ends '+r.end_date:''):'No saved schedule.';
 $('clockIn').value=r?.clock_in||'08:00';$('clockOut').value=r?.clock_out||'17:00';$('lunch').value=r?.lunch_minutes??60;
 $('effective').min=tomorrow();$('effective').value=r&&r.effective_date>today?r.effective_date:tomorrow();
 $('endDate').value=r?.end_date&&r.end_date>today?r.end_date:'';
 for(const el of $('days').querySelectorAll('input'))el.checked=(r?.days||[1,2,3,4,5]).includes(Number(el.value));
 $('historyPanel').hidden=true;$('generationResults').replaceChildren();$('reviewQueue').replaceChildren();$('reviewRange').textContent='';nextReviewBefore=null;reviewRequestId++;$('olderReview').disabled=true;preview();buttons();
}
function describe(r){return r.state+' · '+r.effective_date+(r.end_date?' to '+r.end_date:'')+' · '+r.days.map(d=>names[d-1]).join(', ')+' · '+r.clock_in+'–'+r.clock_out+' · lunch '+r.lunch_minutes+' min';}
async function load(select){
 const d=await api('');employees=d.employees;revisions=d.revisions;latestRevisionIds=d.latest_revision_ids;today=d.today;
 $('generationStatus').textContent=d.generation_enabled?'Automatic daily generation is enabled.':'Automatic generation is disabled. Schedule changes and payroll coverage checks remain active; unresolved dates can block sign-off, finalization, printing and export.';
 $('employee').replaceChildren();
 for(const e of employees){const opt=document.createElement('option');opt.value=e.id;opt.textContent=e.last_name+', '+e.first_name+(e.active&&e.is_active!==false?'':' (inactive)');$('employee').append(opt);}
 if(select&&employees.some(e=>String(e.id)===String(select)))$('employee').value=select;
 $('scheduleList').replaceChildren();
 for(const r of revisions){
  const e=employees.find(e=>e.id===r.employee_id);if(!e)continue;
  const li=document.createElement('li'), b=document.createElement('button');
  li.textContent=e.first_name+' '+e.last_name+' — '+(r.timeline==='pending'?'PENDING: ':'CURRENT: ')+describe(r)+(r.timeline==='current'&&r.end_date&&r.end_date<today?' (expired)':'')+' ';
  b.type='button';b.textContent='Manage';b.onclick=()=>{$('employee').value=e.id;edit(r.id);$('scheduleForm').scrollIntoView({behavior:'smooth'});};
  li.append(b);$('scheduleList').append(li);
 }
 if(!revisions.length)$('scheduleList').textContent='No schedules configured.';
 const last=new Date(today+'T00:00:00Z');last.setUTCDate(last.getUTCDate()-1);$('previewEnd').value=last.toISOString().slice(0,10);last.setUTCDate(last.getUTCDate()-13);$('previewStart').value=last.toISOString().slice(0,10);
 $('management').hidden=false;edit();
}
async function save(state){
 if(saving||!$('employee').value)return;
 if(!$('scheduleForm').reportValidity())return;
 const id=$('employee').value,r=current();
 if(state!=='active'&&!r)return;
 const later=revisions.filter(x=>String(x.employee_id)===id&&x.effective_date>$('effective').value);
 const warning=later.length?' Later scheduled changes remain in effect on '+later.map(x=>x.effective_date+' ('+x.state+')').join(', ')+'. Edit those changes separately if needed.':'';
 if(!confirm('Save '+state+' schedule revision effective '+$('effective').value+'? Existing timecards will not change.'+warning))return;
 saving=true;buttons();
 try {
  await api('/'+encodeURIComponent(id),{method:'POST',body:JSON.stringify({expected_revision_id:latestRevisionIds[id]??null,state,effective_date:$('effective').value,end_date:$('endDate').value||null,days:selectedDays(),clock_in:$('clockIn').value,clock_out:$('clockOut').value,lunch_minutes:Number($('lunch').value)})});
  await load(id);status('Schedule revision saved. No timecards were changed.');
 }catch(e){status(e.message,true);}
 finally{saving=false;buttons();}
}
for(let i=0;i<names.length;i++){
 const label=document.createElement('label'),input=document.createElement('input');input.type='checkbox';input.value=i+1;label.append(input,' '+names[i]);$('days').append(label);
}
$('employee').onchange=edit;$('scheduleForm').oninput=preview;
$('scheduleForm').onsubmit=e=>{e.preventDefault();save('active');};
$('suspend').onclick=()=>save('suspended');$('resume').onclick=()=>save('active');$('remove').onclick=()=>save('removed');
$('showHistory').onclick=async()=>{try{
 const rows=await api('/'+encodeURIComponent($('employee').value)+'/history');$('history').replaceChildren();
 for(const r of rows){const li=document.createElement('li');li.textContent=describe(r)+' · saved '+new Date(r.created_at).toLocaleString()+' · actor #'+r.actor_employee_id;$('history').append(li);}
 $('historyPanel').hidden=false;
}catch(e){status(e.message,true);}};
const reasonLabels={
 coverage_changed:'Current generated/skipped coverage requires review',
 missing_or_unverified_coverage:'Missing or unverified workday coverage',
 intentionally_suppressed:'Intentionally skipped — no automatic generation',already_processed:'Previously generated — no regeneration',no_active_schedule:'No active schedule',not_scheduled:'Not a scheduled workday',inactive_employee:'Employee inactive',employment_gap_or_boundary:'Employment gap or transition day — review required',
 day_not_complete:'Day has not ended',timecard_locked:'Timecard signed, approved or finalized',
 existing_or_voided_entry:'Existing or previously voided entry',pending_request:'Pending correction or lunch request',
 pending_leave:'Pending leave',county_holiday_calendar_missing:'County holiday calendar not configured for year',
 county_holiday:'County holiday',full_day_approved_leave:'Full-day approved leave',partial_day_approved_leave:'Partial-day leave: review required',
 rounding_or_forced_lunch_conflict:'Rounding or forced lunch conflict',daylight_saving_transition:'Daylight saving transition: review required',
 outside_automatic_recovery_window:'Outside automatic recovery window — manual review',generation_failed:'Generation failed — inspect server log',ready_for_review:'Candidate only — no records written'
};
$('previewGeneration').onclick=async()=>{
 const employee=$('employee').value,start=$('previewStart').value,end=$('previewEnd').value;
 if(!employee||!start||!end)return status('Select an employee and dates.',true);
 $('previewGeneration').disabled=true;
 try{
  const d=await api('/'+encodeURIComponent(employee)+'/preview?'+new URLSearchParams({start,end}));
  if($('employee').value!==employee)return;
  $('generationResults').replaceChildren();
  for(const row of d.days){const li=document.createElement('li');li.textContent=row.work_date+' · '+row.state+' · '+(reasonLabels[row.reason]||row.reason)+(row.calculated_work_minutes!=null?' · '+(row.calculated_work_minutes/60).toFixed(2)+' calculated hours':'');$('generationResults').append(li);}
 }catch(e){status(e.message,true);}
 finally{$('previewGeneration').disabled=false;}
};
$('skipDay').onclick=async()=>{
 const id=$('employee').value,day=$('skipDate').value,reason=$('skipReason').value.trim();
 if(!id||!day||!reason)return status('Select an employee, date and reason.',true);
 if(!confirm('Permanently skip automatic generation on '+day+'? Existing punches will not be changed.'))return;
 $('skipDay').disabled=true;
 try{
  await api('/'+encodeURIComponent(id)+'/suppress',{method:'POST',body:JSON.stringify({work_date:day,reason})});
  $('skipReason').value='';$('generationResults').replaceChildren();status('Date skipped. No punches changed.');
 }catch(e){status(e.message,true);}finally{$('skipDay').disabled=false;}
};
$('acknowledgeDay').onclick=async()=>{
 const id=$('employee').value,day=$('skipDate').value,reason=$('skipReason').value.trim();
 if(!id||!day||!reason)return status('Select an employee, date and reason.',true);
 $('acknowledgeDay').disabled=true;
 try{
  const facts=await api('/'+encodeURIComponent(id)+'/coverage?'+new URLSearchParams({work_date:day}));
  if(facts.dst_uncertain)return status('Verify ambiguous punch timestamps before acknowledging coverage.',true);
  if(facts.live_generated)return status('Correct or void remaining generated punches before acknowledging this date.',true);
  const hours=n=>(Number(n)/60).toFixed(2);
  const warning=(facts.dst_uncertain?' Eastern daylight saving time is ambiguous; verify the actual payroll hours.':'')+(facts.employment_uncertain?' Employment transition/gap requires verification.':'');
  if(!confirm('Acknowledge '+day+' for employee #'+id+'? Expected '+hours(facts.expected_minutes)+'h; calculated work '+hours(facts.worked_minutes)+'h; approved leave '+hours(facts.approved_leave_minutes)+'h. '+warning+' Only these current facts are acknowledged. No punches are changed.'))return;
  await api('/'+encodeURIComponent(id)+'/acknowledge',{method:'POST',body:JSON.stringify({work_date:day,reason,facts_token:facts.facts_token})});
  $('skipReason').value='';$('generationResults').replaceChildren();status('Current coverage acknowledged. No punches changed.');
 }catch(e){status(e.message,true);}finally{$('acknowledgeDay').disabled=false;}
};
async function loadReview({history=true,before=null}={}){
 const id=$('employee').value;
 if(!id)return;
 const requestId=++reviewRequestId;
 $('olderReview').disabled=true;nextReviewBefore=null;
 $('reviewQueue').replaceChildren();$('reviewRange').textContent='Loading review dates…';
 try{
  const query=history?{history:'1',...(before?{before}:{})}:{start:$('previewStart').value,end:$('previewEnd').value};
  const data=await api('/'+encodeURIComponent(id)+'/review?'+new URLSearchParams(query));
  if(requestId!==reviewRequestId||$('employee').value!==id)return;
  const rows=history?data.rows:data,range=history?data.range:{start:query.start,end:query.end};
  nextReviewBefore=history?data.next_before:null;
  $('olderReview').disabled=!nextReviewBefore;
  $('reviewRange').textContent=range?'Showing '+range.start+' through '+range.end+
    (nextReviewBefore?' — older dates are available.':history?' — end of known history.':''):'No completed schedule or unresolved punch history.';
  for(const row of rows){const li=document.createElement('li');li.textContent=row.work_date+' · '+row.state+' · '+(reasonLabels[row.reason]||row.reason);$('reviewQueue').append(li);}
  if(!rows.length)$('reviewQueue').textContent='No unresolved dates in this range.';
 }catch(e){if(requestId===reviewRequestId){$('reviewRange').textContent='Unable to review dates.';status(e.message,true);}}
}
$('loadReview').onclick=()=>loadReview();
$('loadReviewRange').onclick=()=>loadReview({history:false});
$('olderReview').onclick=()=>{if(nextReviewBefore)loadReview({before:nextReviewBefore});};
$('loadTimestamps').onclick=async()=>{
 const id=$('employee').value;
 try{
  const rows=await api('/'+encodeURIComponent(id)+'/timestamps?'+new URLSearchParams({start:$('previewStart').value,end:$('previewEnd').value}));
  if($('employee').value!==id)return;
  $('timestampResults').replaceChildren();
  for(const r of rows){const li=document.createElement('li');li.textContent='#'+r.id+' · '+r.clock_in_wall+' — '+(r.clock_out_wall||'open')+' · known instants: '+(r.resolved_in||'unresolved')+' / '+(r.resolved_out||'unresolved');$('timestampResults').append(li);}
  if(!rows.length)$('timestampResults').textContent='No unresolved punch timestamps in this range.';
 }catch(e){status(e.message,true);}
};
$('resolveTimestamp').onclick=async()=>{
 const id=$('employee').value;
 try{
  if(!confirm('Save the verified actual instants for this punch? Only proceed with reliable evidence.'))return;
  await api('/'+encodeURIComponent(id)+'/resolve-timestamp',{method:'POST',body:JSON.stringify({entry_id:Number($('timestampEntry').value),clock_in_instant:$('timestampIn').value,clock_out_instant:$('timestampOut').value,reason:$('timestampReason').value})});
  status('Verified punch instants saved.');$('loadTimestamps').click();
 }catch(e){status(e.message,true);}
};
load().catch(e=>status(e.message,true));
})();
