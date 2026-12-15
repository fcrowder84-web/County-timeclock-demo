'use strict';
const assert=require('assert');
const crypto=require('crypto');
const fs=require('fs');
const vm=require('vm');
const express=require('express');
const {createAuthRouter}=require('../routes/auth');
const {createSessionStore,getBearerToken}=require('../lib/session-store');
const {currentAuthorizationForUser}=require('../lib/permissions');
const reviewerAuth=require('../lib/reviewer-auth');

async function main(){
  const pin='012345';
  Object.assign(process.env,{GOOGLE_REVIEW_ENABLED:'true',GOOGLE_REVIEW_EXPIRES_AT:'2030-01-01T00:00:00Z',GOOGLE_REVIEW_EMPLOYEE_ID:'17',GOOGLE_REVIEW_PIN_HASH:crypto.createHash('sha256').update(pin).digest('hex'),GOOGLE_REVIEW_REVOCATION_ID:'review_epoch_123456789',TIMECLOCK_DEVICE_SECRET:'x'.repeat(40),TIMECLOCK_PROXY_SECRET:'p'.repeat(40)});
  const proxyHeaders=(address='198.51.100.10')=>({'x-real-ip':address,'x-timeclock-proxy-peer':'192.0.2.10','x-timeclock-proxy-secret':process.env.TIMECLOCK_PROXY_SECRET});
  let user={id:17,active:true,is_active:true,role:'employee',auth_source:'legacy',first_name:'Test',last_name:'Employee',portal_permissions:['app_admin']};
  const sessions=createSessionStore({ttlMs:60000});
  const source=fs.readFileSync(require.resolve('../server'),'utf8');
  const middlewareSource=source.slice(source.indexOf('async function requireUser('),source.indexOf('function selfApprovalRouteAllowed('));
  const requireUser=vm.runInNewContext(`${middlewareSource};requireUser`,{getBearerToken,sessionStore:sessions,getUserById:async()=>user,currentAuthorizationForUser,reviewerAuth,process,Date});
  const app=express();app.use(express.json());
  app.use(createAuthRouter({requireUser,sessionStore:sessions,getBearerToken,getUserById:async()=>user,audit:async()=>{}}));
  app.get('/protected',requireUser,(req,res)=>res.json({permissions:req.user.permissions,role:req.user.role}));
  app.get('/admin',requireUser,(req,res)=>req.user.permissions.includes('app_admin')?res.sendStatus(200):res.sendStatus(403));
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const base=`http://127.0.0.1:${server.address().port}`;
  const post=(path,body,address)=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json',...proxyHeaders(address)},body:JSON.stringify(body)});
  const get=(path,token)=>fetch(base+path,{headers:{authorization:`Bearer ${token}`}});
  try{
    assert.strictEqual((await fetch(base+'/auth/mobile-code/redeem',{method:'POST',headers:{'content-type':'application/json','x-real-ip':'198.51.100.44'},body:JSON.stringify({code:pin})})).status,503);
    assert.strictEqual((await post('/auth/mobile-code/redeem',{code:'111111'})).status,400);
    for(let i=0;i<20;i++){
      const attempt=await fetch(base+'/auth/mobile-code/redeem',{method:'POST',headers:{'content-type':'application/json',...proxyHeaders(),'x-forwarded-for':`198.51.100.${i}`},body:JSON.stringify({code:'111111'})});
      assert([400,429].includes(attempt.status));
    }
    assert.strictEqual((await post('/auth/mobile-code/redeem',{code:pin})).status,429);
    user={id:18,active:true,is_active:true,role:'employee',auth_source:'legacy',first_name:'Normal',last_name:'Employee'};
    const normalSession=sessions.create(18,['access']);
    const issued=await fetch(base+'/auth/mobile-code',{method:'POST',headers:{authorization:`Bearer ${normalSession}`,'content-type':'application/json',...proxyHeaders('198.51.100.20')},body:'{}'});
    assert.strictEqual(issued.status,200);
    const normalCode=(await issued.json()).code;
    // The aggregate reviewer limit does not itself block a valid one-time pairing code.
    // The shared peer-address limiter may still block it after many failures.
    const normalResult=await post('/auth/mobile-code/redeem',{code:normalCode},'198.51.100.20');
    assert.strictEqual(normalResult.status,200);
    user={id:17,active:true,is_active:true,role:'employee',auth_source:'legacy',first_name:'Test',last_name:'Employee',portal_permissions:['app_admin']};
    // A fresh router below exercises successful redemption separately.
  }finally{server.close();}
  const app2=express();app2.use(express.json());
  app2.use(createAuthRouter({requireUser,sessionStore:sessions,getBearerToken,getUserById:async()=>user,audit:async()=>{}}));
  app2.get('/protected',requireUser,(req,res)=>res.json({permissions:req.user.permissions,role:req.user.role}));
  app2.get('/admin',requireUser,(req,res)=>req.user.permissions.includes('app_admin')?res.sendStatus(200):res.sendStatus(403));
  const server2=await new Promise(resolve=>{const s=app2.listen(0,'127.0.0.1',()=>resolve(s));});
  const base2=`http://127.0.0.1:${server2.address().port}`;
  const post2=(path,body)=>fetch(base2+path,{method:'POST',headers:{'content-type':'application/json',...proxyHeaders()},body:JSON.stringify(body)});
  const get2=(path,token)=>fetch(base2+path,{headers:{authorization:`Bearer ${token}`}});
  try{
    const redeemed=await post2('/auth/mobile-code/redeem',{code:pin});assert.strictEqual(redeemed.status,200);
    const body=await redeemed.json();assert.deepStrictEqual(body.permissions,['access','view_own_time']);
    assert.strictEqual((await get2('/admin',body.token)).status,403);
    assert.strictEqual((await get2('/protected',body.token)).status,200);
    const refreshed=await post2('/auth/device-session',{device_credential:body.device_credential});assert.strictEqual(refreshed.status,200);
    const refreshedToken=(await refreshed.json()).token;assert.strictEqual((await get2('/admin',refreshedToken)).status,403);
    process.env.GOOGLE_REVIEW_REVOCATION_ID='rotated_epoch_123456789';
    assert.strictEqual((await get2('/protected',body.token)).status,401);
    assert.strictEqual((await post2('/auth/device-session',{device_credential:body.device_credential})).status,401);
    process.env.GOOGLE_REVIEW_REVOCATION_ID='review_epoch_123456789';
    const legacy=sessions.create(17,['app_admin']);assert.strictEqual((await get2('/protected',legacy)).status,401);
    const oldPayload=Buffer.from(JSON.stringify({v:1,employee_id:17,device_id:'legacy-device',issued_at:Date.now()})).toString('base64url');
    const oldSecret=crypto.createHash('sha256').update(`timeclock-trusted-device:${process.env.TIMECLOCK_DEVICE_SECRET}`).digest();
    const oldSignature=crypto.createHmac('sha256',oldSecret).update(oldPayload).digest('base64url');
    assert.strictEqual((await post2('/auth/device-session',{device_credential:`${oldPayload}.${oldSignature}`})).status,401);
    process.env.GOOGLE_REVIEW_ENABLED='false';assert.strictEqual((await post2('/auth/mobile-code/redeem',{code:pin})).status,400);
    process.env.GOOGLE_REVIEW_ENABLED='true';process.env.GOOGLE_REVIEW_EXPIRES_AT='2020-01-01T00:00:00Z';
    assert.strictEqual((await post2('/auth/device-session',{device_credential:body.device_credential})).status,401);
    process.env.GOOGLE_REVIEW_EXPIRES_AT='2030-01-01T00:00:00Z';user={...user,active:false};
    assert.strictEqual((await post2('/auth/mobile-code/redeem',{code:pin})).status,401);
    console.log('reviewer endpoint tests: PASS');
  }finally{server2.close();}
}
main().catch(err=>{console.error(err);process.exitCode=1;});
