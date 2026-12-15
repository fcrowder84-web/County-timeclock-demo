'use strict';
const crypto=require('crypto');
const net=require('net');

function serviceUnavailable(){const error=new Error('Trusted proxy client identification is not configured');error.statusCode=503;return error;}
function clientAddress(req,env=process.env){
  const configured=String(env.TIMECLOCK_PROXY_SECRET||'');
  const supplied=String(req.headers?.['x-timeclock-proxy-secret']||'');
  const address=String(req.headers?.['x-real-ip']||'').trim();
  const peer=String(req.headers?.['x-timeclock-proxy-peer']||'').trim();
  if(configured.length<32||supplied.length!==configured.length||
     !crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(configured))||
     !net.isIP(address)||!net.isIP(peer)||address===peer) throw serviceUnavailable();
  return address;
}
module.exports={clientAddress};
