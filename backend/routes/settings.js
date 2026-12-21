'use strict';

const express=require('express');
const {writeAudit}=require('../lib/audit-log');
const {validYear,countyToday,loadHolidayCalendar,updateHolidayCalendar}=require('../lib/holiday-calendar');
const {normalizeIp,defaultTrustedNetworks}=require('../lib/punch-metadata');

function createSettingsRouter({requireUser,requireAnyPermission,pool,audit,lockedActor}){
  const router=express.Router();
  const admin=requireAnyPermission('app_admin');

  async function getJson(key,fallback){
    const result=await pool.query('SELECT value FROM settings WHERE key=$1 LIMIT 1',[key]);
    if(!result.rows.length||!result.rows[0].value)return fallback;
    try{const parsed=JSON.parse(result.rows[0].value);return parsed;}catch(_){return fallback;}
  }
  async function putJson(key,value){
    await pool.query(`INSERT INTO settings(key,value) VALUES($1,$2)
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[key,JSON.stringify(value)]);
  }
  function globalAdmin(req,res,next){
    if(req.user.app_admin_scope!=='all')return res.status(403).json({error:'Countywide App Admin permission required'});
    next();
  }
  router.get('/admin/settings/holidays',requireUser,admin,globalAdmin,async(req,res)=>{
    try{
      const today=await countyToday(pool);
      const year=validYear(Number(req.query.year||today.slice(0,4)));
      res.json({year,today,...await loadHolidayCalendar(pool,year)});
    }catch(err){res.status(err.statusCode||500).json({error:err.statusCode?err.message:'Unable to load holidays'});}
  });
  async function changeHoliday(req,res,kind){
    let client;
    try{
      const date=kind==='remove'?req.params.date:req.body?.date;
      const year=validYear(kind==='confirm'?Number(req.body?.year):Number(String(date||'').slice(0,4)));
      client=await pool.connect();
      await client.query('BEGIN');
      const actor=await lockedActor(client,req.user);
      if(actor.app_admin_scope!=='all'||!actor.permissions.includes('app_admin'))
        throw Object.assign(new Error('Countywide App Admin permission required'),{statusCode:403});
      const {before,after}=await updateHolidayCalendar(client,year,{kind,date,name:req.body?.name,holidays:req.body?.holidays});
      await writeAudit(client,actor.id,'county_holiday_'+kind,'settings',year,{before,after});
      const today=await countyToday(client);
      await client.query('COMMIT');
      res.json({year,today,holidays:after.holidays,confirmed:after.confirmed});
    }catch(err){
      if(client)await client.query('ROLLBACK').catch(()=>{});
      res.status(err.statusCode||500).json({error:err.statusCode?err.message:'Unable to update holidays'});
    }finally{client?.release();}
  }
  router.post('/admin/settings/holidays',requireUser,admin,globalAdmin,(req,res)=>changeHoliday(req,res,'add'));
  router.delete('/admin/settings/holidays/:date',requireUser,admin,globalAdmin,(req,res)=>changeHoliday(req,res,'remove'));
  router.post('/admin/settings/holidays/confirm',requireUser,admin,globalAdmin,(req,res)=>changeHoliday(req,res,'confirm'));

  router.get('/admin/settings/location',requireUser,admin,async(req,res)=>{
    try{
      const networks=await getJson('trusted_networks',defaultTrustedNetworks());
      const geofences=await getJson('geofences',[]);
      const forceGps=await getJson('force_gps',true);
      const enforcement=await getJson('geofence_enforcement',false);
      res.json({trusted_networks:networks,force_gps:forceGps===true,geofences:Array.isArray(geofences)?geofences:[],geofence_enforcement:enforcement===true});
    }catch(err){console.error(err);res.status(500).json({error:'Unable to load location settings'});}
  });
  router.post('/admin/settings/location-toggles',requireUser,admin,async(req,res)=>{
    try{
      const key=req.body?.key;
      if(!['force_gps','geofence_enforcement'].includes(key))return res.status(400).json({error:'Invalid location setting'});
      const enabled=req.body?.enabled===true;
      if(key==='geofence_enforcement'&&enabled){const forceGps=await getJson('force_gps',true);if(forceGps!==true)return res.status(409).json({error:'Turn on Force GPS before enabling geofence enforcement'});const geofences=await getJson('geofences',[]);if(!Array.isArray(geofences)||!geofences.some(g=>g&&g.enabled!==false))return res.status(409).json({error:'Add at least one enabled geofence before turning on geofence enforcement'});}
      await putJson(key,enabled);
      if(key==='force_gps'&&!enabled)await putJson('geofence_enforcement',false);
      await audit(req.user.id,key+'_changed','settings',key,{enabled});
      res.json({key,enabled});
    }catch(err){console.error(err);res.status(500).json({error:'Unable to update location setting'});}
  });
  router.post('/admin/settings/trusted-networks',requireUser,admin,async(req,res)=>{
    try{
      const name=String(req.body?.name||'').trim();
      const ip=normalizeIp(req.body?.ip);
      if(!name)return res.status(400).json({error:'Network name is required'});
      if(!ip)return res.status(400).json({error:'A valid IP address is required'});
      const networks=await getJson('trusted_networks',defaultTrustedNetworks());
      if(networks.some(item=>normalizeIp(item.ip)===ip))return res.status(409).json({error:'That IP address is already trusted'});
      networks.push({name:name.slice(0,100),ip});
      await putJson('trusted_networks',networks);
      await audit(req.user.id,'trusted_network_added','settings',ip,{name,ip});
      res.json({trusted_networks:networks});
    }catch(err){console.error(err);res.status(500).json({error:'Unable to add trusted network'});}
  });
  router.delete('/admin/settings/trusted-networks/:ip',requireUser,admin,async(req,res)=>{
    try{
      const ip=normalizeIp(decodeURIComponent(req.params.ip));
      if(!ip)return res.status(400).json({error:'Valid IP address is required'});
      const networks=await getJson('trusted_networks',defaultTrustedNetworks());
      const removed=networks.find(item=>normalizeIp(item.ip)===ip);
      if(!removed)return res.status(404).json({error:'Trusted network not found'});
      const updated=networks.filter(item=>normalizeIp(item.ip)!==ip);
      await putJson('trusted_networks',updated);
      await audit(req.user.id,'trusted_network_removed','settings',ip,{name:removed.name,ip});
      res.json({trusted_networks:updated});
    }catch(err){console.error(err);res.status(500).json({error:'Unable to remove trusted network'});}
  });
  router.post('/admin/settings/geofences',requireUser,admin,async(req,res)=>{
    try{
      const name=String(req.body?.name||'').trim();
      const latitude=Number(req.body?.latitude),longitude=Number(req.body?.longitude),radiusFeet=Number(req.body?.radius_feet);
      if(!name)return res.status(400).json({error:'Geofence name is required'});
      if(!Number.isFinite(latitude)||latitude<-90||latitude>90||!Number.isFinite(longitude)||longitude<-180||longitude>180)return res.status(400).json({error:'Valid latitude and longitude are required'});
      if(!Number.isFinite(radiusFeet)||radiusFeet<25||radiusFeet>10000)return res.status(400).json({error:'Radius must be between 25 and 10,000 feet'});
      const geofences=await getJson('geofences',[]);
      const item={id:Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,8),name:name.slice(0,100),latitude,longitude,radius_feet:Math.round(radiusFeet),enabled:true};
      geofences.push(item);await putJson('geofences',geofences);
      await audit(req.user.id,'geofence_added','settings',item.id,item);
      res.json({geofences});
    }catch(err){console.error(err);res.status(500).json({error:'Unable to add geofence'});}
  });
  router.delete('/admin/settings/geofences/:id',requireUser,admin,async(req,res)=>{
    try{
      const geofences=await getJson('geofences',[]),removed=geofences.find(item=>item.id===req.params.id);
      if(!removed)return res.status(404).json({error:'Geofence not found'});
      const updated=geofences.filter(item=>item.id!==req.params.id);await putJson('geofences',updated);
      await audit(req.user.id,'geofence_removed','settings',removed.id,removed);
      res.json({geofences:updated});
    }catch(err){console.error(err);res.status(500).json({error:'Unable to remove geofence'});}
  });
  return router;
}
module.exports={createSettingsRouter};
