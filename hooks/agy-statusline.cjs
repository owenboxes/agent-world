const {randomUUID,createHmac}=require('node:crypto');
function mapAgyState(value){
 if(typeof value!=='string'||value.length>64)return 'unknown';
 return ['working','tool_use','reviewing'].includes(value)?'busy':value==='idle'?'idle':'unknown';
}
function quotaWindow(bucket,at){
 const remaining=bucket?.remaining_fraction;
 if(!Number.isFinite(remaining)||remaining<0||remaining>1)return null;
 const seconds=bucket.reset_in_seconds;
 const resetsAt=Number.isFinite(seconds)&&seconds>=0
  ?Math.floor(at/1000)+Math.floor(seconds)
  :typeof bucket.reset_time==='string'?Math.floor(Date.parse(bucket.reset_time)/1000):NaN;
 return Number.isInteger(resetsAt)&&Math.abs(resetsAt)<=8640000000000?{remaining,resetsAt}:null;
}
async function notify(raw){
 let data;try{data=JSON.parse(raw);}catch{return;}raw='';
 const at=Date.now();
 const quota={
  gemini5h:quotaWindow(data?.quota?.['gemini-5h'],at),
  geminiWeekly:quotaWindow(data?.quota?.['gemini-weekly'],at),
  thirdParty5h:quotaWindow(data?.quota?.['3p-5h'],at),
  thirdPartyWeekly:quotaWindow(data?.quota?.['3p-weekly'],at)
 };
 const event={type:'agy-state',state:mapAgyState(data?.agent_state)};
 if(Object.values(quota).some(Boolean))event.quota=quota;
 data=null;
 const url=new URL(process.env.AGENT_WORLD_EVENT_URL||'');if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||url.pathname!=='/api/hooks/activity')return;
 const nonce=randomUUID(),secret=process.env.AGENT_WORLD_EVENT_SECRET,id=process.env.AGENT_WORLD_EVENT_TERMINAL;if(!secret||!id)return;
 const body=JSON.stringify(event);
 await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Agent-World-Event-Terminal':id,'X-Agent-World-Event-Nonce':nonce,'X-Agent-World-Event-At':String(at),'X-Agent-World-Event-Proof':createHmac('sha256',secret).update(nonce+':'+at+':'+body).digest('hex')},body,signal:AbortSignal.timeout(2000)});
}
module.exports={mapAgyState};
if(require.main===module)void(async()=>{try{let raw='';for await(const chunk of process.stdin)raw+=chunk;const pending=notify(raw);raw='';await pending;}catch{}finally{process.stdout.write('\n');}})();
