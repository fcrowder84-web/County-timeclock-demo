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
  const pickerFields=new WeakMap();
  function pickerTime(value){
    const text=String(value||'').trim();
    const match=/^([01]\d|2[0-3]):([0-5]\d)(?::\d{2}(?:\.\d{1,3})?)?(?:[+-]\d{2}:\d{2})?$/.exec(text);
    return match?match[1]+':'+match[2]:'';
  }
  function formatAmPm(value){
    const t=pickerTime(value);
    if(!t)return '';
    const [h,m]=t.split(':').map(Number);
    return (h%12||12)+':'+String(m).padStart(2,'0')+' '+(h<12?'AM':'PM');
  }
  function parseAmPm(value){
    const m=/^\s*(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\s*$/i.exec(String(value||''));
    if(!m)return null;
    return String(Number(m[1])%12+(m[3].toLowerCase()==='pm'?12:0)).padStart(2,'0')+':'+(m[2]||'00');
  }
  // A native picker handles everyday entry; the original text field remains
  // the canonical submitted value, including seconds and explicit DST offset.
  function attachTimePicker(field,label='Eastern punch time'){
    if(!field)return;
    let controls=pickerFields.get(field);
    if(!controls){
      const doc=field.ownerDocument;
      const wrap=doc.createElement('span');
      wrap.style.cssText='display:block;min-width:0';
      const picker=doc.createElement('input');
      picker.type='time';picker.step='60';picker.lang='en-US';picker.setAttribute('aria-label',label);
      picker.style.cssText='width:100%;min-width:0';
      const advanced=doc.createElement('details');
      advanced.style.cssText='margin-top:4px;font-size:11px';
      const summary=doc.createElement('summary');
      summary.textContent='Precise time / DST offset';
      summary.style.cssText='cursor:pointer;color:#59677a';
      field.setAttribute('aria-label',label+' with optional seconds and UTC offset');
      const manual=doc.createElement('input');
      manual.type='text';manual.placeholder='e.g. 8:30 AM';manual.autocomplete='off';
      manual.setAttribute('aria-label',label+' in AM/PM format');
      manual.style.cssText='width:100%;min-width:0';
      const manualToggle=doc.createElement('details');
      manualToggle.style.cssText='margin-top:4px;font-size:11px';
      const manualSummary=doc.createElement('summary');
      manualSummary.textContent='Type AM/PM instead';
      manualSummary.style.cssText='cursor:pointer;color:#59677a';
      manualToggle.append(manualSummary,manual);
      field.parentNode.insertBefore(wrap,field);
      wrap.append(picker,manualToggle,advanced);
      advanced.append(summary,field);
      let typing=false;
      const sync=()=>{picker.value=pickerTime(field.value);if(!typing){manual.value=formatAmPm(field.value);manual.setCustomValidity('');}};
      field.addEventListener('input',sync);
      manual.addEventListener('input',()=>{
        const value=manual.value.trim(),converted=parseAmPm(value);
        if(converted&&converted===pickerTime(field.value)){manual.setCustomValidity('');return;}
        typing=true;
        field.value=converted??(value?'INVALID AM/PM TIME':'');
        manual.setCustomValidity(value&&!converted?'Enter a time such as 8:30 AM or 4:15 PM.':'');
        field.dispatchEvent(new Event('input',{bubbles:true}));
        typing=false;
      });
      picker.addEventListener('input',()=>{
        // Never round a prefilled unchanged punch or invent an offset for a new time.
        if(picker.value===pickerTime(field.value)&&!(picker.value===''&&field.value!==''))return;
        field.value=picker.value;
        field.dispatchEvent(new Event('input',{bubbles:true}));
      });
      controls={picker,manualToggle,advanced,sync,manual};pickerFields.set(field,controls);
    }
    controls.picker.setAttribute('aria-label',label);
    controls.manual.setAttribute('aria-label',label+' in AM/PM format');
    field.setAttribute('aria-label',label+' with optional seconds and UTC offset');
    controls.sync();
    controls.advanced.open=false;controls.manualToggle.open=false;
  }
  const api={serialize,explicitEastern,prefill,promptEdit,approveSingle,auditLabel,pickerTime,formatAmPm,parseAmPm,attachTimePicker};
  if(typeof module!=='undefined')module.exports=api;
  else root.PunchUI=api;
})(typeof window!=='undefined'?window:globalThis);
