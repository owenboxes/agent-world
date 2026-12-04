import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHmac,randomUUID} from 'node:crypto';
import {createServer,type IncomingHttpHeaders} from 'node:http';
import {resolve} from 'node:path';

test('Claude statusline posts only valid limit windows with HMAC to the local activity path',async t=>{
 const requests:{path:string;method:string;body:string;headers:IncomingHttpHeaders}[]=[];
 const server=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  requests.push({path:req.url!,method:req.method!,body,headers:req.headers});
  if(req.url==='/api/hooks/activity'){res.writeHead(307,{Location:'/other'});}
  res.end();
 });
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>{server.closeAllConnections();return new Promise<void>(r=>server.close(()=>r()));});
 const url=`http://127.0.0.1:${(server.address() as {port:number}).port}/api/hooks/activity`;
 const sessionId=randomUUID(),window={used_percentage:42.5,resets_at:1800000000,extra:'private'};
 const input={session_id:sessionId,rate_limits:{five_hour:window,seven_day:{...window,used_percentage:100}},cwd:'private',transcript_path:'private',model:{id:'private'},cost:{total_cost_usd:5}};
 const run=(raw:unknown=input,target=url)=>new Promise<void>((accept,reject)=>{
  const child=spawn(process.execPath,[resolve('hooks/claude-statusline.cjs')],{env:{...process.env,AGENT_WORLD_EVENT_URL:target,AGENT_WORLD_EVENT_SECRET:'fixture-secret',AGENT_WORLD_EVENT_TERMINAL:'fixture'},stdio:['pipe','pipe','pipe'],windowsHide:true});
  let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
  child.on('error',reject);child.stdin.on('error',reject);
  child.on('close',code=>{try{assert.equal(code,0);assert.equal(stdout,'\n');assert.equal(stderr,'');accept();}catch(error){reject(error);}});
  child.stdin.end(typeof raw==='string'?raw:JSON.stringify(raw));
 });

 await run();
 assert.equal(requests.length,1);
 const {body,headers,path,method}=requests[0];
 const fiveHour={usedPercent:42.5,resetsAt:1800000000},weekly={...fiveHour,usedPercent:100};
 assert.deepEqual(JSON.parse(body),{type:'claude-limits',sessionId,fiveHour,weekly});
 assert.equal(path,'/api/hooks/activity');assert.equal(method,'POST');
 assert.equal(headers['x-agent-world-event-terminal'],'fixture');
 assert.match(String(headers['x-agent-world-event-nonce']),/^[-a-f0-9]{36}$/);
 assert.ok(Math.abs(Date.now()-Number(headers['x-agent-world-event-at']))<30000);
 assert.equal(headers['x-agent-world-event-proof'],createHmac('sha256','fixture-secret').update(headers['x-agent-world-event-nonce']+':'+headers['x-agent-world-event-at']+':'+body).digest('hex'));

 const invalid=[{...window,used_percentage:'42'},{...window,used_percentage:-1},{...window,used_percentage:101},{...window,resets_at:0},{...window,resets_at:-1},{...window,resets_at:0.5}];
 for(const five_hour of invalid)await run({...input,rate_limits:{five_hour,seven_day:input.rate_limits.seven_day}});
 assert.equal(requests.length,1+invalid.length);
 for(const request of requests.slice(1))assert.deepEqual(JSON.parse(request.body),{type:'claude-limits',sessionId,fiveHour:null,weekly});
 await run({...input,rate_limits:{five_hour:{...window,used_percentage:0}}});
 assert.deepEqual(JSON.parse(requests.at(-1)!.body),{type:'claude-limits',sessionId,fiveHour:{...fiveHour,usedPercent:0},weekly:null});

 const count=requests.length;
 for(const value of ['invalid JSON',{...input,session_id:123},{...input,session_id:'not-a-uuid'},{session_id:sessionId},{...input,rate_limits:{five_hour:invalid[0],seven_day:invalid[1]}}])await run(value);
 for(const target of [url.replace('127.0.0.1','localhost'),url.replace('127.0.0.1','127.1'),url.replace('/activity','/other'),url+'?extra=1',url+'#extra',url.replace('http:','https:')])await run(input,target);
 assert.equal(requests.length,count);
});
