// Fixed command hook. No transcript, payload, answer or credentials are logged.
const {randomUUID,createHmac}=require('node:crypto');
(async()=>{
 let raw='';for await(const chunk of process.stdin){raw+=chunk;if(Buffer.byteLength(raw)>65536)return;}
 let input=JSON.parse(raw);raw='';
 if(['UserPromptSubmit','Stop'].includes(input.hook_event_name)){
  const event={type:input.hook_event_name};input=null;
  const url=new URL(process.env.AGENT_WORLD_EVENT_URL||'');if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||url.pathname!=='/api/hooks/activity')return;
  const nonce=randomUUID(),at=Date.now(),terminal=process.env.AGENT_WORLD_EVENT_TERMINAL,secret=process.env.AGENT_WORLD_EVENT_SECRET;if(!terminal||!secret)return;
  await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Agent-World-Event-Terminal':terminal,'X-Agent-World-Event-Nonce':nonce,'X-Agent-World-Event-At':String(at),'X-Agent-World-Event-Proof':createHmac('sha256',secret).update(nonce+':'+at+':'+JSON.stringify(event)).digest('hex')},body:JSON.stringify(event),signal:AbortSignal.timeout(5000)});return;
 }
 if(input.hook_event_name!=='PreToolUse'||!['AskUserQuestion','ExitPlanMode'].includes(input.tool_name))return;
 const url=new URL(process.env.AGENT_WORLD_HOOK_URL||'');
 if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||url.pathname!=='/api/hooks/claude'||url.username||url.password)return;
 const id=randomUUID(),at=Date.now(),terminalId=process.env.AGENT_WORLD_HOOK_TERMINAL,secret=process.env.AGENT_WORLD_HOOK_SECRET;
 if(!terminalId||!secret)return;
 const result=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Agent-World-Hook-Terminal':terminalId,'X-Agent-World-Hook-Id':id,'X-Agent-World-Hook-At':String(at),'X-Agent-World-Hook-Proof':createHmac('sha256',secret).update(id+':'+at).digest('hex')},body:JSON.stringify({hook_event_name:'PreToolUse',tool_name:input.tool_name,tool_input:input.tool_input}),signal:AbortSignal.timeout(185000)});
 if(result.ok){const value=await result.json();if(value.hookSpecificOutput)process.stdout.write(JSON.stringify(value));}
})().catch(()=>{});
