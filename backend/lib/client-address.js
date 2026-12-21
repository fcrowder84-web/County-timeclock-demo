'use strict';
const crypto=require('crypto');
const net=require('net');

function serviceUnavailable(){const error=new Error('Trusted proxy client identification is not configured');error.statusCode=503;return error;}
function clientAddress(req,env=process.env,{allowPeerAddress=false}={}){
  const configured=String(env.TIMECLOCK_PROXY_SECRET||'');
  const supplied=String(req.headers?.['x-timeclock-proxy-secret']||'');
  const address=String(req.headers?.['x-real-ip']||'').trim();
  const peer=String(req.headers?.['x-timeclock-proxy-peer']||'').trim();
  const configuredBytes=Buffer.from(configured), suppliedBytes=Buffer.from(supplied);
  if(configured.length<32||suppliedBytes.length!==configuredBytes.length||
     !crypto.timingSafeEqual(suppliedBytes,configuredBytes)||
     !net.isIP(address)||!net.isIP(peer)||(!allowPeerAddress&&address===peer)) throw serviceUnavailable();
  return address;
}
module.exports={clientAddress};
