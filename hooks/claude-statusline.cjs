const {randomUUID,createHmac}=require('node:crypto');

function limitWindow(value){
 const usedPercent=value?.used_percentage,resetsAt=value?.resets_at;
 if(typeof usedPercent!=='number'||!Number.isFinite(usedPercent)||usedPercent<0||usedPercent>100||!Number.isInteger(resetsAt)||resetsAt<=0)return null;
 return {usedPercent,resetsAt};
}

async function notify(raw){
 const data=JSON.parse(raw),sessionId=data?.session_id;
 if(typeof sessionId!=='string'||sessionId.length!==36||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(sessionId))return;
 const fiveHour=limitWindow(data.rate_limits?.five_hour),weekly=limitWindow(data.rate_limits?.seven_day);
 if(!fiveHour&&!weekly)return;
 const target=process.env.AGENT_WORLD_EVENT_URL||'';
 if(!/^http:\/\/127\.0\.0\.1(?::[0-9]+)?\/api\/hooks\/activity$/.test(target))return;
 const secret=process.env.AGENT_WORLD_EVENT_SECRET,id=process.env.AGENT_WORLD_EVENT_TERMINAL;
 if(!secret||!id)return;
 const body=JSON.stringify({type:'claude-limits',sessionId,fiveHour,weekly});
 const nonce=randomUUID(),at=Date.now();
 await fetch(new URL(target),{
  method:'POST',redirect:'error',body,signal:AbortSignal.timeout(2000),
  headers:{'Content-Type':'application/json','X-Agent-World-Event-Terminal':id,'X-Agent-World-Event-Nonce':nonce,'X-Agent-World-Event-At':String(at),'X-Agent-World-Event-Proof':createHmac('sha256',secret).update(nonce+':'+at+':'+body).digest('hex')}
 });
}

void(async()=>{
 try{let raw='';for await(const chunk of process.stdin)raw+=chunk;await notify(raw);}
 catch{}
 finally{process.stdout.write('\n');}
})();
