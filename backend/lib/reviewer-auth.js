'use strict';
const crypto=require('crypto');
const {EMPLOYEE_PERMISSIONS}=require('./permissions');

const ALLOWED=Object.freeze(['access','view_own_time']);
function config(env=process.env,now=Date.now()){
  const expires=Date.parse(env.GOOGLE_REVIEW_EXPIRES_AT||'');
  const id=Number(env.GOOGLE_REVIEW_EMPLOYEE_ID);
  const hash=String(env.GOOGLE_REVIEW_PIN_HASH||'');
  const epoch=String(env.GOOGLE_REVIEW_REVOCATION_ID||'');
  return env.GOOGLE_REVIEW_ENABLED==='true' && Number.isFinite(expires) && now<expires
    && Number.isSafeInteger(id) && id>0 && /^[a-f0-9]{64}$/i.test(hash)
    && /^[a-zA-Z0-9_-]{16,128}$/.test(epoch)
    ? {expires,id,hash:Buffer.from(hash,'hex'),epoch,permissions:ALLOWED} : null;
}
function eligible(user,cfg){
  return !!user && Number(user.id)===cfg.id && user.active===true && user.is_active!==false
    && user.role==='employee' && user.is_department_head!==true
    && user.auth_source!=='portal' && !user.portal_user_id;
}
function matches(code,cfg){
  if(!/^\d{6}$/.test(String(code||''))) return false;
  const digest=crypto.createHash('sha256').update(String(code)).digest();
  return crypto.timingSafeEqual(digest,cfg.hash);
}
function reviewerAuthorization(user,cfg,epoch){
  if(!cfg || epoch!==cfg.epoch || !eligible(user,cfg)) return null;
  return {permissions:[...cfg.permissions],appAdminScope:'own'};
}
module.exports={config,eligible,matches,reviewerAuthorization,ALLOWED};
