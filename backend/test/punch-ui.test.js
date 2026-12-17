'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const ui=require('../../frontend/punch-ui');
const {parsePunchEvent}=require('../lib/punch-timestamps');
const {writePunchAudit}=require('../lib/punch-audit');
(async()=>{
  for(const [file,fn,next] of [['payroll','editPayrollEntry','finalizeTimecard'],['supervisor','editEntry','viewAudit']]){
    const html=fs.readFileSync(require('node:path').join(__dirname,'../../frontend',file+'.html'),'utf8');
    const prompts=['2026-11-01','01:20-05:00','2026-11-01','02:00-05:00','Offset edit'];
    let body;
    const context={PunchUI:ui,prompt:()=>prompts.shift(),apiBase:'/api',apiFetch:async(url,opts)=>{body=JSON.parse(opts.body);return {ok:true,json:async()=>({message:'ok'})};},showMessage:()=>{},loadPayrollSummary:async()=>{},selectedEmployeeId:null};
    const handler=vm.runInNewContext(html.slice(html.indexOf('async function '+fn+'('),html.indexOf('async function '+next+'('))+';'+fn,context);
    await handler(1,'2026-11-01','01:20','2026-11-01','02:00');
    assert.equal(body.new_clock_in,'2026-11-01 01:20-05:00');
    assert.equal(parsePunchEvent(body.new_clock_in).instant.toISOString(),'2026-11-01T06:20:00.000Z');
  }
  assert.equal(ui.prefill('2026-11-01T05:20:00.123Z',''),'01:20:00.123-04:00');
  assert.equal(ui.prefill('2026-11-01T06:20:00.123Z',''),'01:20:00.123-05:00');
  assert.match(ui.auditLabel('11/01/2026 01:20 AM',null),/unverified/);
  const sent=[];
  const fetchFn=async(_url,opts)=>{sent.push(JSON.parse(opts.body));return sent.length===1?{ok:false,status:409,json:async()=>({code:'COMPANION_SELECTION_REQUIRED',candidates:[{request_id:3,timestamp:'2026-11-01 01:40',instant:'2026-11-01T06:40:00Z',distance_minutes:20}]})}:{ok:true,json:async()=>({message:'approved'})};};
  await ui.approveSingle(fetchFn,'/api',{request_id:1},()=> '3');
  assert.equal(sent[1].companion_request_id,3);
  sent.length=0;
  assert.equal(await ui.approveSingle(fetchFn,'/api',{request_id:1},()=>null),null);
  assert.equal(sent.length,1);
  let params;
  await writePunchAudit({query:async(_sql,p)=>{params=p;}},1,2,{clock_in:'2026-11-01 01:20:00'},{clock_in:'2026-11-01 01:20:00',clock_in_instant:new Date('2026-11-01T06:20:00Z')},'review');
  assert.equal(params[7],null);
  assert.equal(params[9].toISOString(),'2026-11-01T06:20:00.000Z');
  console.log('Shared punch UI and audit tests: PASS');
})().catch(err=>{console.error(err);process.exitCode=1;});
