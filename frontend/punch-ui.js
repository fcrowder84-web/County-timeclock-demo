(function(root){
  'use strict';
  const timePattern=/^\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:[+-]\d{2}:\d{2})?$/;
  function serialize(date,time){
    if(!date||!time)return null;
    return date+' '+String(time).trim();
  }
  function explicitEastern(value){
    if(!value)return '';
    const date=new Date(value);
    const p=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hourCycle:'h23',hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'longOffset'}).formatToParts(date).map(p=>[p.type,p.value]));
    return p.hour+':'+p.minute+':'+p.second+'.'+String(date.getUTCMilliseconds()).padStart(3,'0')+p.timeZoneName.replace('GMT','');
  }
  function prefill(instant,wall){return instant?explicitEastern(instant):(wall||'');}
  function promptEdit(promptFn,id,inDate,inTime,outDate,outTime,reasonLabel){
    const hint=' (Eastern 24-hour HH:mm; -04:00 first fall-back hour, -05:00 second)';
    const ciDate=promptFn('Clock In Date',inDate);
    if(!ciDate)return null;
    const ciTime=promptFn('Clock In Time'+hint,inTime);
    if(!ciTime)return null;
    const coDate=promptFn('Clock Out Date',outDate||'');
    if(coDate===null)return null;
    const coTime=promptFn('Clock Out Time'+hint,outTime||'');
    if(coTime===null)return null;
    const reason=promptFn(reasonLabel);
    if(!reason)return null;
    if(!timePattern.test(ciTime.trim())||(coTime&&!timePattern.test(coTime.trim()))||(!coDate&&coTime))throw new Error('Enter a valid date and Eastern time, optionally with its UTC offset.');
    return {time_entry_id:id,new_clock_in:serialize(ciDate,ciTime),new_clock_out:serialize(coDate,coTime),reason};
  }
  async function approveSingle(fetchFn,url,body,promptFn){
    const send=async payload=>{
      const response=await fetchFn(url,{method:'POST',body:JSON.stringify(payload)});
      return {response,data:await response.json()};
    };
    let {response,data}=await send(body);
    if(response.status===409&&data.code==='COMPANION_SELECTION_REQUIRED'){
      const options=data.candidates||[];
      const separate=[...(data.unresolved_request_ids||[]),...(data.duplicate_request_ids||[])];
      const notice=separate.length?' Requests '+separate.map(id=>'#'+id).join(', ')+' require separate review and will stay pending.':'';
      const choice=promptFn('Select the companion request ID. Both punches will be approved together.'+notice+'\n'+options.map(c=>'#'+c.request_id+' — '+c.timestamp.slice(0,10)+' '+explicitEastern(c.instant)+' ('+c.distance_minutes+' min apart)').join('\n'),'');
      if(choice===null||!choice.trim())return null;
      const selected=options.find(c=>String(c.request_id)===choice.trim());
      if(!selected)throw new Error('Choose one of the displayed request IDs.');
      ({response,data}=await send({...body,companion_request_id:selected.request_id}));
    }
    if(!response.ok)throw new Error(data.error||'Unable to approve punch');
    return data;
  }
  function auditLabel(wall,instant){return wall?wall+(instant?' ('+explicitEastern(instant)+')':' (offset unverified)'):'-';}
  const api={serialize,explicitEastern,prefill,promptEdit,approveSingle,auditLabel};
  if(typeof module!=='undefined')module.exports=api;
  else root.PunchUI=api;
})(typeof window!=='undefined'?window:globalThis);
