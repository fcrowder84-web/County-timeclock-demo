'use strict';
(() => {
const $=id=>document.getElementById(id);
const names=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
let employees=[], revisions=[], today='', saving=false;
const api=async(path,opts={})=>{
  const r=await fetch('/api/admin/recurring-schedules'+path,{...opts,headers:{Authorization:'Bearer '+localStorage.getItem('timeclock_token'),'Content-Type':'application/json'}});
  const d=await r.json().catch(()=>({}));
  if(!r.ok)throw new Error(d.error||'Request failed');
  return d;
};
const status=(s,error=false)=>{$('status').textContent=s;$('status').className=error?'error':'';};
const tomorrow=()=>{const d=new Date(today+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+1);return d.toISOString().slice(0,10);};
const current=()=>revisions.find(r=>String(r.employee_id)===$('employee').value);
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
function edit(){
 const r=current();
 $('revisionInfo').textContent=r?'Latest revision: '+r.state+' · effective '+r.effective_date+(r.end_date?' · ends '+r.end_date:''):'No saved schedule.';
 $('clockIn').value=r?.clock_in||'08:00';$('clockOut').value=r?.clock_out||'17:00';$('lunch').value=r?.lunch_minutes??60;
 $('effective').min=tomorrow();$('effective').value=r&&r.effective_date>today?r.effective_date:tomorrow();
 $('endDate').value=r?.end_date&&r.end_date>today?r.end_date:'';
 for(const el of $('days').querySelectorAll('input'))el.checked=(r?.days||[1,2,3,4,5]).includes(Number(el.value));
 $('historyPanel').hidden=true;preview();buttons();
}
function describe(r){return r.state+' · '+r.effective_date+(r.end_date?' to '+r.end_date:'')+' · '+r.days.map(d=>names[d-1]).join(', ')+' · '+r.clock_in+'–'+r.clock_out+' · lunch '+r.lunch_minutes+' min';}
async function load(select){
 const d=await api('');employees=d.employees;revisions=d.revisions;today=d.today;
 $('employee').replaceChildren();
 for(const e of employees){const opt=document.createElement('option');opt.value=e.id;opt.textContent=e.last_name+', '+e.first_name+(e.active&&e.is_active!==false?'':' (inactive)');$('employee').append(opt);}
 if(select&&employees.some(e=>String(e.id)===String(select)))$('employee').value=select;
 $('scheduleList').replaceChildren();
 for(const r of revisions){
  const e=employees.find(e=>e.id===r.employee_id);if(!e)continue;
  const li=document.createElement('li'), b=document.createElement('button');
  li.textContent=e.first_name+' '+e.last_name+' — '+describe(r)+' ';
  b.type='button';b.textContent='Manage';b.onclick=()=>{$('employee').value=e.id;edit();$('scheduleForm').scrollIntoView({behavior:'smooth'});};
  li.append(b);$('scheduleList').append(li);
 }
 if(!revisions.length)$('scheduleList').textContent='No schedules configured.';
 $('management').hidden=false;edit();
}
async function save(state){
 if(saving||!$('employee').value)return;
 if(!$('scheduleForm').reportValidity())return;
 const id=$('employee').value,r=current();
 if(state!=='active'&&!r)return;
 if(!confirm('Save '+state+' schedule revision effective '+$('effective').value+'? Existing timecards will not change.'))return;
 saving=true;buttons();
 try {
  await api('/'+encodeURIComponent(id),{method:'POST',body:JSON.stringify({expected_revision_id:r?.id??null,state,effective_date:$('effective').value,end_date:$('endDate').value||null,days:selectedDays(),clock_in:$('clockIn').value,clock_out:$('clockOut').value,lunch_minutes:Number($('lunch').value)})});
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
load().catch(e=>status(e.message,true));
})();
