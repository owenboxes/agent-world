const {randomUUID,createHmac}=require('node:crypto');
async function notify(raw){
 let data;try{data=JSON.parse(raw);}catch{return;}raw='';
 const event={type:data.type,threadId:data['thread-id'],turnId:data['turn-id']};data=null;
 // Never copy/store/log input-messages, cwd or last-assistant-message.
 if(event.type!=='agent-turn-complete'||typeof event.threadId!=='string'||typeof event.turnId!=='string')return;
 const url=new URL(process.env.AGENT_WORLD_EVENT_URL||'');if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||url.pathname!=='/api/hooks/activity')return;
 const nonce=randomUUID(),at=Date.now(),secret=process.env.AGENT_WORLD_EVENT_SECRET,id=process.env.AGENT_WORLD_EVENT_TERMINAL;if(!secret||!id)return;
 await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Agent-World-Event-Terminal':id,'X-Agent-World-Event-Nonce':nonce,'X-Agent-World-Event-At':String(at),'X-Agent-World-Event-Proof':createHmac('sha256',secret).update(nonce+':'+at+':'+JSON.stringify(event)).digest('hex')},body:JSON.stringify(event),signal:AbortSignal.timeout(5000)});
}
module.exports={notify};if(require.main===module){let raw=process.argv.pop()||'';process.argv.length=2;void notify(raw).catch(()=>{});raw='';}
