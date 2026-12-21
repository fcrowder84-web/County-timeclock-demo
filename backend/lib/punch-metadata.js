'use strict';

const net=require('net');
const {clientAddress}=require('./client-address');
const trustedNetworkConfig=require('../config/trusted-networks.json');
const LOCATION_STATUSES=new Set(['captured','denied','unavailable','timeout','error']);
function firstHeaderValue(value){if(Array.isArray(value))value=value[0];if(typeof value!=='string')return null;const first=value.split(',')[0].trim();return first||null;}
function normalizeIp(value){let ip=firstHeaderValue(value);if(!ip)return null;if(ip.startsWith('::ffff:'))ip=ip.slice(7);return net.isIP(ip)?ip:null;}
// The authenticated frontend may legitimately report its direct TCP peer.
function verifiedProxyIp(req){
  try { return normalizeIp(clientAddress(req,process.env,{allowPeerAddress:true})); }
  catch(error){ if(error.statusCode!==503)throw error; return null; }
}
function getRequestIp(req){return verifiedProxyIp(req)||normalizeIp(req.socket?.remoteAddress)||null;}
function normalizeLocation(body={}){const rawStatus=String(body.location_status||'unavailable').toLowerCase();const status=LOCATION_STATUSES.has(rawStatus)?rawStatus:'error';const latitude=body.latitude==null?null:Number(body.latitude);const longitude=body.longitude==null?null:Number(body.longitude);const accuracy=body.accuracy_meters==null?null:Number(body.accuracy_meters);const validCoordinates=Number.isFinite(latitude)&&latitude>=-90&&latitude<=90&&Number.isFinite(longitude)&&longitude>=-180&&longitude<=180;const validAccuracy=accuracy==null||(Number.isFinite(accuracy)&&accuracy>=0);if(status==='captured'&&!validCoordinates)return {location_status:'error',latitude:null,longitude:null,accuracy_meters:null};return {location_status:status,latitude:validCoordinates?latitude:null,longitude:validCoordinates?longitude:null,accuracy_meters:validCoordinates&&validAccuracy?accuracy:null};}
function normalizeClientSource(value){const source=String(value||'web').trim().toLowerCase();return /^[a-z0-9_-]{1,40}$/.test(source)?source:'web';}
function defaultTrustedNetworks(){return (trustedNetworkConfig.trusted_networks||[]).filter(item=>item&&item.enabled!==false&&normalizeIp(item.ip)).map(item=>({name:String(item.name||item.ip),ip:normalizeIp(item.ip)}));}
async function trustedNetworks(pool){if(!pool)return defaultTrustedNetworks();try{const result=await pool.query('SELECT value FROM settings WHERE key=$1 LIMIT 1',['trusted_networks']);if(!result.rows.length||!result.rows[0].value)return defaultTrustedNetworks();const parsed=JSON.parse(result.rows[0].value);if(!Array.isArray(parsed))return defaultTrustedNetworks();return parsed.filter(item=>item&&normalizeIp(item.ip)).map(item=>({name:String(item.name||item.ip),ip:normalizeIp(item.ip)}));}catch(err){console.error('Trusted network settings lookup failed; using packaged defaults',err.message);return defaultTrustedNetworks();}}
async function getSettingJson(pool,key,fallback){if(!pool)return fallback;try{const result=await pool.query('SELECT value FROM settings WHERE key=$1 LIMIT 1',[key]);if(!result.rows.length||!result.rows[0].value)return fallback;return JSON.parse(result.rows[0].value);}catch(err){console.error('Location setting lookup failed; using default for '+key,err.message);return fallback;}}
async function trustedNetworkIps(pool){return new Set((await trustedNetworks(pool)).map(item=>item.ip));}
function distanceFeet(lat1,lon1,lat2,lon2){const rad=Math.PI/180,R=20902231;const dLat=(lat2-lat1)*rad,dLon=(lon2-lon1)*rad;const a=Math.sin(dLat/2)**2+Math.cos(lat1*rad)*Math.cos(lat2*rad)*Math.sin(dLon/2)**2;return 2*R*Math.atan2(Math.sqrt(a),Math.sqrt(1-a));}
async function isTrustedRequest(req,pool){const sourceIp=verifiedProxyIp(req);return Boolean(sourceIp&&(await trustedNetworkIps(pool)).has(sourceIp));}
async function punchLocationGate(req,pool){
  const verifiedIp=verifiedProxyIp(req);
  const sourceIp=verifiedIp||normalizeIp(req.socket?.remoteAddress)||null;
  const location=normalizeLocation(req.body||{});
  const forceGps=(await getSettingJson(pool,'force_gps',true))===true;
  const trusted=Boolean(verifiedIp&&(await trustedNetworkIps(pool)).has(verifiedIp));
  const hasGps=location.location_status==='captured'&&location.latitude!=null&&location.longitude!=null;
  if(!forceGps)return {allowed:true,trusted_network:trusted,force_gps:false,geofence_enforcement:false,source_ip:sourceIp,...location};
  if(trusted)return {allowed:true,trusted_network:true,force_gps:true,geofence_enforcement:false,source_ip:sourceIp,...location};
  if(!hasGps)return {allowed:false,reason:'gps_required',trusted_network:false,force_gps:true,geofence_enforcement:false,source_ip:sourceIp,...location};
  const geofenceEnabled=(await getSettingJson(pool,'geofence_enforcement',false))===true;
  if(!geofenceEnabled)return {allowed:true,trusted_network:false,force_gps:true,geofence_enforcement:false,source_ip:sourceIp,...location};
  const raw=await getSettingJson(pool,'geofences',[]);
  const geofences=Array.isArray(raw)?raw.filter(g=>g&&g.enabled!==false&&Number.isFinite(Number(g.latitude))&&Number.isFinite(Number(g.longitude))&&Number(g.radius_feet)>0):[];
  let match=null,bestDistance=null;
  for(const g of geofences){
    const distance=distanceFeet(location.latitude,location.longitude,Number(g.latitude),Number(g.longitude));
    if(bestDistance==null||distance<bestDistance)bestDistance=distance;
    if(distance<=Number(g.radius_feet)){match=g;break;}
  }
  return {allowed:Boolean(match),reason:match?null:'outside_geofence',trusted_network:false,force_gps:true,geofence_enforcement:true,matched_geofence:match?{id:match.id,name:match.name}:null,nearest_geofence_distance_feet:bestDistance==null?null:Math.round(bestDistance),source_ip:sourceIp,...location};
}
async function recordPunchMetadata({pool,req,employeeId,timeEntryId,punchType}){const location=normalizeLocation(req.body||{});const sourceIp=getRequestIp(req);const forwardedFor=verifiedProxyIp(req);const clientSource=normalizeClientSource(req.body?.client_source);await pool.query(`INSERT INTO time_punch_metadata(time_entry_id,employee_id,punch_type,source_ip,forwarded_for,latitude,longitude,accuracy_meters,location_status,client_source) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[timeEntryId,employeeId,punchType,sourceIp,forwardedFor,location.latitude,location.longitude,location.accuracy_meters,location.location_status,clientSource]);return {source_ip:sourceIp,...location,client_source:clientSource};}
module.exports={getRequestIp,normalizeIp,normalizeLocation,normalizeClientSource,defaultTrustedNetworks,trustedNetworks,trustedNetworkIps,isTrustedRequest,distanceFeet,punchLocationGate,recordPunchMetadata};
