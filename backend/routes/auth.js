'use strict';
const crypto=require('crypto');
const express=require('express');
const {createMobilePairingStore}=require('../lib/mobile-pairing');
const {normalizePermissions,currentAuthorizationForUser}=require('../lib/permissions');
const reviewerAuth=require('../lib/reviewer-auth');
const {createReviewerRateLimit}=require('../lib/reviewer-rate-limit');
const {clientAddress}=require('../lib/client-address');

function effectiveEmployeePermissions(permissions){
  // Permission checkboxes are independent capabilities. Role presets choose a
  // starting set, but the TimeClock backend does not silently add operational
  // permissions that were not granted.
  return normalizePermissions(permissions||[]);
}

function requestAddress(req){
  return clientAddress(req);
}

function trustedDeviceSecret(){
  const base=process.env.TIMECLOCK_DEVICE_SECRET||process.env.TIMECLOCK_SSO_SECRET||'';
  if(base.length<32) throw new Error('Trusted-device authentication is not configured');
  return crypto.createHash('sha256').update(`timeclock-trusted-device:${base}`).digest();
}

function issueTrustedDeviceCredential(employeeId,reviewerEpoch=null){
  const payload=Buffer.from(JSON.stringify({
    v:1,
    employee_id:Number(employeeId),
    device_id:crypto.randomBytes(16).toString('hex'),
    issued_at:Date.now(),
    reviewer_epoch:reviewerEpoch,
  })).toString('base64url');
  const signature=crypto.createHmac('sha256',trustedDeviceSecret()).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyTrustedDeviceCredential(value){
  const [payload,signature,...extra]=String(value||'').split('.');
  if(!payload||!signature||extra.length) throw new Error('Invalid trusted-device credential');
  const expected=crypto.createHmac('sha256',trustedDeviceSecret()).update(payload).digest();
  let supplied;
  try{supplied=Buffer.from(signature,'base64url')}catch(_){throw new Error('Invalid trusted-device credential')}
  if(supplied.length!==expected.length||!crypto.timingSafeEqual(supplied,expected)) throw new Error('Invalid trusted-device credential');
  let parsed;
  try{parsed=JSON.parse(Buffer.from(payload,'base64url').toString('utf8'))}catch(_){throw new Error('Invalid trusted-device credential')}
  if(parsed?.v!==1||!Number.isInteger(Number(parsed.employee_id))||!parsed.device_id) throw new Error('Invalid trusted-device credential');
  return parsed;
}

function permissionsFromUser(user){
  let permissions=[];
  if(Array.isArray(user?.portal_permissions)) permissions=user.portal_permissions;
  else if(user?.portal_permissions&&typeof user.portal_permissions==='object') permissions=Object.keys(user.portal_permissions).filter(key=>user.portal_permissions[key]);
  return effectiveEmployeePermissions(permissions);
}

function createAuthRouter({
  requireUser,
  sessionStore,
  getBearerToken,
  verifyPortalToken,
  portalIssuer,
  portalAudience,
  syncPortalUser,
  getUserById,
  audit,
}){
  const router=express.Router();
  const mobilePairing=createMobilePairingStore();
  const reviewerLimit=createReviewerRateLimit();

  router.post('/logout',requireUser,async(req,res)=>{
    const token=getBearerToken(req);
    if(token) sessionStore.destroy(token);
    res.json({message:'Logged out'});
  });

  router.get('/me',requireUser,async(req,res)=>{
    const safeUser={...req.user};
    delete safeUser.pin;
    const permissions=effectiveEmployeePermissions(req.user.permissions||[]);
    res.json({
      user:safeUser,
      permissions,
      app_admin_scope:req.user.app_admin_scope||'own',
      auth_source:req.user.auth_source||'legacy',
    });
  });

  router.post('/auth/device-session',async(req,res)=>{
    try{
      const credential=verifyTrustedDeviceCredential(req.body?.device_credential);
      const user=await getUserById(credential.employee_id);
      if(!user||!user.active||user.is_active===false) return res.status(401).json({error:'Trusted phone access is no longer valid'});
      const cfg=reviewerAuth.config();
      if(credential.reviewer_epoch || (Number(user.id)===Number(process.env.GOOGLE_REVIEW_EMPLOYEE_ID) && Number(user.id)>0)){
        const authorization=reviewerAuth.reviewerAuthorization(user,cfg,credential.reviewer_epoch);
        if(!authorization) return res.status(401).json({error:'Reviewer device access is no longer valid'});
        const token=sessionStore.create(user.id,authorization.permissions,{auth_source:'google_review',reviewer_epoch:cfg.epoch});
        await audit(user.id,'google_review_device_session','employee',user.id,{source_ip:requestAddress(req),device_id:credential.device_id});
        return res.json({token});
      }
      const permissions=permissionsFromUser(user);
      if(!permissions.includes('access')&&!permissions.includes('app_admin')) return res.status(403).json({error:'TimeClock access has not been granted'});
      const token=sessionStore.create(user.id,permissions,{
        app_admin_scope:user.app_admin_scope==='all'?'all':'own',
        auth_source:'trusted_mobile',
      });
      await audit(user.id,'trusted_mobile_session','employee',user.id,{
        device_id:credential.device_id,
        source_ip:requestAddress(req),
      });
      return res.json({token});
    }catch(err){
      if(err?.statusCode===503) return res.status(503).json({error:err.message});
      return res.status(401).json({error:'Trusted phone sign-in is invalid'});
    }
  });

  router.post('/auth/mobile-code',requireUser,async(req,res)=>{
    try{
      const permissions=effectiveEmployeePermissions(req.user.permissions||[]);
      if(!permissions.includes('access')&&!permissions.includes('app_admin')){
        return res.status(403).json({error:'TimeClock access has not been granted'});
      }
      const issued=mobilePairing.issue({
        employee_id:req.user.id,
        permissions,
        app_admin_scope:req.user.app_admin_scope||'own',
        auth_source:req.user.auth_source||'portal',
      });
      await audit(req.user.id,'generate_mobile_pairing_code','employee',req.user.id,{
        expires_at:new Date(issued.expires_at).toISOString(),
      });
      return res.json({
        code:issued.code,
        expires_at:new Date(issued.expires_at).toISOString(),
        expires_in_seconds:300,
      });
    }catch(err){
      console.error('Generate mobile pairing code error',err);
      return res.status(500).json({error:'Unable to generate phone login code'});
    }
  });

  router.post('/auth/mobile-code/redeem',async(req,res)=>{
    try{
      const address=requestAddress(req);
      const cfg=reviewerAuth.config();
      const normalCode=mobilePairing.hasActiveCode(req.body?.code);
      if(cfg && !normalCode && !reviewerLimit.check()){
        await audit(null,'google_review_login_failed','employee',null,{source_ip:address,reason:'aggregate_rate_limit'});
        return res.status(429).json({error:'Too many incorrect code attempts. Try again later.',code:'RATE_LIMIT'});
      }
      if(cfg && reviewerAuth.matches(req.body?.code,cfg)){
        mobilePairing.checkRateLimit(address);
        const user=await getUserById(cfg.id);
        if(!reviewerAuth.eligible(user,cfg)){
          mobilePairing.recordFailure(address);
          reviewerLimit.fail();
          await audit(null,'google_review_login_failed','employee',null,{source_ip:address,reason:'ineligible_account'});
          return res.status(401).json({error:'Invalid phone login code'});
        }
        mobilePairing.clearFailures(address);
        const token=sessionStore.create(user.id,cfg.permissions,{auth_source:'google_review',reviewer_epoch:cfg.epoch});
        const deviceCredential=issueTrustedDeviceCredential(user.id,cfg.epoch);
        const safeUser={...user,role:'employee',is_department_head:false};
        delete safeUser.pin;
        await audit(user.id,'google_review_login_success','employee',user.id,{source_ip:address});
        return res.json({message:'Phone connected to TimeClock',token,device_credential:deviceCredential,user:safeUser,permissions:[...cfg.permissions]});
      }
      const paired=mobilePairing.redeem(req.body?.code,address);
      const user=await getUserById(paired.employee_id);
      if(Number(user?.id)===Number(process.env.GOOGLE_REVIEW_EMPLOYEE_ID) && Number(user?.id)>0) return res.status(401).json({error:'Invalid phone login code'});
      if(!user||!user.active||user.is_active===false){
        return res.status(403).json({error:'This employee account is not active'});
      }
      const permissions=effectiveEmployeePermissions(paired.permissions||[]);
      if(!permissions.includes('access')&&!permissions.includes('app_admin')){
        return res.status(403).json({error:'TimeClock access has not been granted'});
      }
      const token=sessionStore.create(user.id,permissions,{
        app_admin_scope:paired.app_admin_scope,
        auth_source:paired.auth_source,
      });
      const deviceCredential=issueTrustedDeviceCredential(user.id);
      const safeUser={...user};
      delete safeUser.pin;
      await audit(user.id,'redeem_mobile_pairing_code','employee',user.id,{
        source_ip:requestAddress(req),
        permission_count:permissions.length,
        trusted_device:true,
      });
      return res.json({
        message:'Phone connected to TimeClock',
        token,
        device_credential:deviceCredential,
        user:safeUser,
        permissions,
      });
    }catch(err){
      if(reviewerAuth.config() && !mobilePairing.hasActiveCode(req.body?.code) && ['INVALID_CODE','RATE_LIMIT'].includes(err.code)){
        reviewerLimit.fail();
        await audit(null,'google_review_login_failed','employee',null,{source_ip:requestAddress(req),reason:'invalid_code'});
      }
      if(err.statusCode){
        return res.status(err.statusCode).json({error:err.message,code:err.code});
      }
      console.error('Redeem mobile pairing code error',err);
      return res.status(500).json({error:'Unable to connect phone to TimeClock'});
    }
  });

  router.post('/auth/portal',async(req,res)=>{
    try{
      const secret=process.env.TIMECLOCK_SSO_SECRET;
      if(!secret||secret.length<32) return res.status(503).json({error:'Employee Portal SSO is not configured'});
      const portalToken=req.body?.token;
      if(!portalToken) return res.status(400).json({error:'Portal token is required'});
      const payload=verifyPortalToken(portalToken,secret,{issuer:portalIssuer,audience:portalAudience});
      const synced=await syncPortalUser(payload);
      const user=await getUserById(synced.user.id);
      if(!user||!user.active||user.is_active===false)return res.status(403).json({error:'TimeClock access has been removed'});
      const {permissions,appAdminScope}=currentAuthorizationForUser(user,synced.permissions,synced.appAdminScope);
      if(!permissions.includes('access')&&!permissions.includes('app_admin')) return res.status(403).json({error:'TimeClock access has not been granted'});
      const token=sessionStore.create(user.id,permissions,{app_admin_scope:appAdminScope,auth_source:'portal'});
      delete user.pin;
      const trustDevice=req.body?.trust_device===true;
      const deviceCredential=trustDevice?issueTrustedDeviceCredential(user.id):null;
      await audit(user.id,'portal_sso_login','employee',user.id,{portal_user_id:payload.sub,permission_count:permissions.length,trusted_device:trustDevice});
      return res.json({message:'Employee Portal login successful',token,device_credential:deviceCredential,user,permissions,app_admin_scope:appAdminScope,auth_source:'portal'});
    }catch(err){
      console.error('Portal login error',err);
      const status=[400,403,409,503].includes(err?.statusCode)
        ? err.statusCode
        : (err.name==='TokenExpiredError'||/token|signature|issuer|audience|algorithm/i.test(err.message)?401:500);
      return res.status(status).json({
        error:status===401
          ? 'Employee Portal login link is invalid or expired'
          : [400,403,409,503].includes(status)
            ? err.message
            : 'Employee Portal login failed'
      });
    }
  });

  return router;
}

module.exports={createAuthRouter,effectiveEmployeePermissions,requestAddress};
