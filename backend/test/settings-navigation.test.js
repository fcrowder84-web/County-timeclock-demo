'use strict';
const assert=require('assert');
const fs=require('fs');
const path=require('path');
const {canManageTeamStructureScope}=require('../lib/team-scope');
const frontend=path.resolve(__dirname,'../../frontend');
const read=name=>fs.readFileSync(path.join(frontend,name),'utf8');
const settings=read('settings.html');
assert(settings.includes('id="departmentStructureCard"'));
assert(settings.includes('id="adminSettings" hidden'));
assert(settings.includes('/supervisor/department-structure-access'));
assert(settings.includes('if(p.has("app_admin")){adminSettings.hidden=false'));
assert(!read('supervisor.html').includes('departmentStructureBtn'));
assert(read('department-structure.html').includes('href="/settings.html"'));
assert(read('app-shell.js').includes("p.has('manage_supervisor_assignments')||p.has('manage_employee_lunch_settings')"));
const scoped={role:'department_head',department_id:9,permissions:['manage_supervisor_assignments']};
assert(canManageTeamStructureScope(scoped,9));
assert(!canManageTeamStructureScope(scoped,10));
assert(!canManageTeamStructureScope({...scoped,role:'employee'},9));
const supervisor=read('supervisor.html');
assert(supervisor.indexOf('id="leaveRequestsBox"')<supervisor.indexOf('id="requestsBox"'));
assert(!supervisor.includes('<th>Pending Leave</th>'));
const vm=require('node:vm');
const container={innerHTML:''};
const context={document:{getElementById:()=>container},currentUser:{id:1},hasPermission:p=>p==='approve_leave',
  esc:v=>String(v).replace(/</g,'&lt;')};
vm.runInNewContext(supervisor.slice(supervisor.indexOf('        function renderLeaveRequests('),supervisor.indexOf('        async function loadRequests(')),context);
context.renderLeaveRequests([{id:1,first_name:'Self',pending_leave_entries:[{id:11,leave_date:'2026-12-23',leave_type:'holiday',hours:8}]},
  {id:2,first_name:'Other',pending_leave_entries:[{id:22,leave_date:'2026-12-22',leave_type:'sick',hours:4,note:'<test'}]}]);
assert(container.innerHTML.includes('Pending Time Off Requests (2)'));
assert(container.innerHTML.includes('reviewLeave(22,'));
assert(!container.innerHTML.includes('reviewLeave(11,'));
assert(container.innerHTML.includes('&lt;test'));
context.renderLeaveRequests([]);assert(container.innerHTML.includes('No pending time off requests'));
assert(settings.includes('id="holidayCard" class="card" hidden'));
(async()=>{
  let queueRefreshes=0,detailRefreshes=0;
  const messages=[];
  const reviewContext={apiBase:'/api',selectedEmployeeId:2,confirm:()=>true,
    apiFetch:async()=>({ok:true,json:async()=>({message:'Leave approved'})}),
    loadSummary:async()=>{queueRefreshes++;},
    viewTimecard:async()=>{detailRefreshes++;throw new Error('Detail refresh failed');},
    showMessage:(message,error)=>messages.push({message,error})};
  vm.runInNewContext(supervisor.slice(supervisor.indexOf('        async function reviewLeave('),supervisor.indexOf('        async function approveTimecard(')),reviewContext);
  await reviewContext.reviewLeave(22,'approved');
  assert.equal(queueRefreshes,1,'Queue refresh must run despite a failed detail panel refresh');
  assert.equal(detailRefreshes,1);
  assert(messages.some(m=>m.error&&m.message.includes('Leave reviewed')));
  reviewContext.apiFetch=async()=>({ok:false,json:async()=>({error:'Already reviewed'})});
  await reviewContext.reviewLeave(22,'approved');
  assert.equal(queueRefreshes,1,'Failed review must not be reported as successful');
  console.log('settings navigation tests: PASS');
})().catch(err=>{console.error(err);process.exitCode=1;});
