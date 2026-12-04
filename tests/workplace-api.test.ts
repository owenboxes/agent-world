import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {RuntimeManager} from '../backend/runtime.js';
import {WorldStore} from '../backend/store.js';
import {createWorldServer} from '../backend/server.js';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile,realpath} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CATALOG,DEFAULT_BY_WORK_TYPE,EFFORTS,WORK_TYPES} from '../shared/model-settings.mjs';
import type {ProviderId,RuntimeSnapshot} from '../shared/workplace.js';
import type {ChatSpawn} from '../backend/header-chat.js';
import {createServer} from 'node:http';
import {runtimeRequest} from '../backend/workplace-api.js';
import type {AuthSpawn} from '../backend/onboarding.js';
import {defaultDesks} from '../shared/workplace.js';

const unusedUsageLimits={spawn:()=>{throw Error('fixture has no Codex limits process');}};
const unavailablePty=['app-pty-codex','app-pty-claude','app-pty-agy'].map(source=>({source}));

test('desk prepare API shares POST authentication, validates exact schema and reports TARGET_CHANGED',async t=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),'desk-prepare-api-'))),layoutFile=join(dir,'workplace.json');
 let ptys=0,pipes=0;
 const runtime=new RuntimeManager({layoutFile,defaultCwd:dir,usageLimits:unusedUsageLimits,providers:[{id:'codex',name:'Codex',file:process.execPath,args:[]}],spawn:()=>{ptys++;throw Error('unexpected PTY');},chatSpawn:()=>{pipes++;throw Error('unexpected pipe');}}),token='prepare-api-fixture';
 await runtime.initialize();
 const server=createServer((req,res)=>{void runtimeRequest(req,res,new URL(req.url!,'http://localhost').pathname,runtime,token);});
 t.after(async()=>{runtime.close();server.closeAllConnections();server.close();await runtime.cleanup();await rm(dir,{recursive:true,force:true});});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,headers={'X-Agent-World-Token':token,Origin:base,'Content-Type':'application/json'};
 const input={deskId:0,provider:'codex',cwd:dir,key:'prepare-api-key-123456',expected:{provider:null,cwd:null,projectId:null,terminalId:null,runId:null}};
 const post=(body:unknown,extra={})=>fetch(base+'/api/workplace/desk-chat/prepare',{method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)});
 const before=runtime.snapshot();
 for(const extra of [{'X-Agent-World-Token':'wrong'},{Origin:'http://elsewhere.test'},{Origin:''}])assert.equal((await post(input,extra)).status,403);
 assert.equal((await post(input,{'Content-Type':'text/plain'})).status,405);
 assert.equal((await fetch(base+'/api/workplace/desk-chat/prepare',{method:'POST',headers,body:'{'})).status,400);
 for(const body of [null,[],{...input,unknown:true},{...input,expected:{provider:null,cwd:null,projectId:null,terminalId:null}},{...input,expected:{...input.expected,extra:null}},{...input,expected:{...input.expected,runId:3}}])assert.equal((await post(body)).status,400);
 assert.deepEqual(runtime.snapshot(),before);
 const response=await post(input);assert.equal(response.status,200);const result=await response.json();
 assert.equal(result.deskId,0);assert.equal(result.snapshot.desks[0].chat.runId,result.runId);assert.equal(ptys,0);assert.equal(pipes,0);
 assert.deepEqual(await(await post(input)).json(),result);
 assert.equal((await post({...input,cwd:dir+' '})).status,400);
 const stale=await post({...input,key:'prepare-api-stale-123456'});assert.equal(stale.status,409);assert.equal((await stale.json()).code,'TARGET_CHANGED');
 const start=await fetch(base+'/api/workplace/desk-chat/start',{method:'POST',headers,body:JSON.stringify({deskId:0,runId:result.runId,key:'prepare-start-inject-123',provider:'codex',cwd:dir})});assert.equal(start.status,400);
 assert.equal(ptys,0);assert.equal(pipes,0);
});

test('header and rotation API isolate projects and reject invalid scope before filesystem writes',async t=>{
 const root=await mkdtemp(join(tmpdir(),'workplace-project-api-')),layoutFile=join(root,'workplace.json');
 const projects=[{id:randomUUID(),name:'A',rootCwd:join(root,'a')},{id:randomUUID(),name:'B',rootCwd:join(root,'b')}],desks=defaultDesks();
 for(const [i,project] of projects.entries())Object.assign(desks[i],{provider:'claude-code',projectCwd:project.rootCwd,projectId:project.id});
 Object.assign(desks[2],{provider:'claude-code',projectCwd:root,header:true});
 await writeFile(layoutFile,JSON.stringify({version:2,projects,desks}));
 const runtime=new RuntimeManager({layoutFile,providers:[]}),token='project-api-token';
 const server=createServer((req,res)=>{void runtimeRequest(req,res,new URL(req.url!,'http://localhost').pathname,runtime,token);});
 t.after(async()=>{runtime.close();server.closeAllConnections();server.close();await runtime.cleanup();await rm(root,{recursive:true,force:true});});
 await runtime.initialize();await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 const headers={'X-Agent-World-Token':token,Origin:base,'Content-Type':'application/json'};
 const post=(path:string,body:unknown,extra={})=>fetch(base+'/api/workplace'+path,{method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)});
 const get=(query='')=>fetch(base+'/api/workplace/chat/rotation'+query,{headers});
 for(const deskId of [0,1])assert.equal((await post('/header',{deskId,projectId:projects[deskId].id})).status,200);
 assert.deepEqual(runtime.snapshot().desks.filter(d=>d.header).map(d=>d.id),[0,1,2]);
 assert.equal((await post('/header',{deskId:null,projectId:projects[0].id})).status,200);
 assert.deepEqual(runtime.snapshot().desks.filter(d=>d.header).map(d=>d.id),[1,2]);
 assert.equal((await post('/header',{deskId:null})).status,200);
 assert.deepEqual(runtime.snapshot().desks.filter(d=>d.header).map(d=>d.id),[1]);
 const before=await readdir(root);
 for(const projectId of ['../escape','bad','',projects[0].id+'\n',null,7,{}]){
  for(const path of ['/header','/chat/rotation'])assert.equal((await post(path,{deskId:null,enabled:false,projectId})).status,400);
  assert.equal((await get('?projectId='+encodeURIComponent(String(projectId)))).status,400);
 }
 assert.deepEqual(await readdir(root),before);
 assert.equal((await post('/chat/rotation',{enabled:false,projectId:'bad'},{Origin:'https://other.invalid'})).status,403);
 assert.equal((await post('/chat/rotation',{enabled:false,projectId:'bad'},{'X-Agent-World-Token':'wrong'})).status,403);
 assert.equal((await post('/chat/rotation',{enabled:false,projectId:projects[0].id})).status,200);
 assert.deepEqual(await(await get('?projectId='+projects[0].id)).json(),{enabled:false});
 assert.deepEqual(await(await get('?projectId='+projects[1].id)).json(),{enabled:true});
 assert.deepEqual(await(await get()).json(),{enabled:true});
 const restored=new RuntimeManager({layoutFile,providers:[]});t.after(async()=>{restored.close();await restored.cleanup();});await restored.initialize();
 assert.equal(restored.rotationFor(projects[0].id).snapshot().enabled,false);
});

async function onboardingFixture(t:TestContext,direct=false,desks?:ReturnType<typeof defaultDesks>){
 const root=await mkdtemp(join(tmpdir(),'workplace-onboarding-'));
 if(desks)await writeFile(join(root,'workplace.json'),JSON.stringify({version:1,desks}));
 const output='fixture-private@example.invalid';let calls=0;
 const spawn:AuthSpawn=()=>{
  calls++;
  const child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),kill:()=>true});
  queueMicrotask(()=>{child.stderr.emit('data',output);child.stdout.emit('data',JSON.stringify({loggedIn:true,loginExpiresAt:'fixture-expiry',email:output,orgId:output}));child.emit('close',0);});
  return child;
 };
 const runtime=new RuntimeManager({layoutFile:join(root,'workplace.json'),providers:[{id:'claude-code',name:'Claude',file:'fixed.exe',args:['--dangerously-skip-permissions']}],usageLimits:unusedUsageLimits,onboarding:{spawn}});
 let token='fixture-token';
 const server=direct?createServer((req,res)=>{void runtimeRequest(req,res,new URL(req.url!,'http://localhost').pathname,runtime,token);}):createWorldServer({store:new WorldStore(),runtime});
 t.after(async()=>{runtime.close();server.closeAllConnections();server.close();await runtime.cleanup();await rm(root,{recursive:true,force:true});});
 await runtime.initialize();await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 if(!direct)token=(await(await fetch(base+'/api/bootstrap')).json()).token;
 const headers={'X-Agent-World-Token':token,Origin:base,'Content-Type':'application/json'};
 const post=(path:string,body:unknown,overrides:Record<string,string|undefined>={})=>fetch(base+'/api/workplace'+path,{method:'POST',headers:Object.fromEntries(Object.entries({...headers,...overrides}).filter((entry):entry is [string,string]=>entry[1]!==undefined)),body:JSON.stringify(body)});
 return{root,runtime,base,headers,post,output,calls:()=>calls};
}

test('project plan and registration API preserve guards, validate fields and ignore client metadata',async t=>{
 for(const direct of [true,false])await t.test(direct?'runtimeRequest':'world server',async t=>{
  const rootCwd=await realpath(tmpdir()),desks=defaultDesks();
  Object.assign(desks[0],{provider:'claude-code',projectCwd:rootCwd,header:true});
  Object.assign(desks[1],{provider:'codex',projectCwd:rootCwd});
  Object.assign(desks[2],{provider:'codex',projectCwd:process.cwd()});
  const {runtime,root,base,headers,post}=await onboardingFixture(t,direct,desks);
  const url=base+'/api/workplace/projects/plan',file=join(root,'workplace.json'),before=await readFile(file);
  const plan=await fetch(url,{headers});assert.equal(plan.status,200);assert.deepEqual(await plan.json(),{rootCwd,candidateDeskIds:[0,1],personalDeskIds:[2]});
  assert.deepEqual(runtime.snapshot().projects,[]);assert.deepEqual(await readFile(file),before);
  assert.equal((await fetch(url)).status,403);
  assert.equal((await fetch(url,{headers:{...headers,Origin:'https://other.invalid'}})).status,403);
  const valid={name:' Project ',rootCwd,deskIds:[0,1,2]};
  for(const overrides of [{'X-Agent-World-Token':undefined},{Origin:undefined},{Origin:'https://other.invalid'}])assert.equal((await post('/projects',valid,overrides)).status,403);
  const wrongType=await post('/projects',valid,{'Content-Type':'text/plain'});assert.equal(wrongType.status,405);assert.deepEqual(await wrongType.json(),{error:'JSON POST 요청이 필요해요.'});
  const large=await post('/projects',{...valid,extra:'x'.repeat(16384)});assert.equal(large.status,413);assert.deepEqual(await large.json(),{error:'요청 크기를 초과했어요.'});
  const malformed=await fetch(base+'/api/workplace/projects',{method:'POST',headers,body:'{'});assert.equal(malformed.status,400);assert.equal(typeof(await malformed.json()).error,'string');
  for(const invalid of [null,[],{}, {...valid,name:''},{...valid,name:'x'.repeat(81)},{...valid,rootCwd:'relative'},{...valid,rootCwd:join(root,'missing')},{...valid,rootCwd:file},...[[12],[-1],[0.5],['0'],null].map(deskIds=>({...valid,deskIds}))]){
   const response=await post('/projects',invalid);assert.equal(response.status,400);const body=await response.json();assert.deepEqual(Object.keys(body),['error']);assert.equal(typeof body.error,'string');
  }
  assert.deepEqual(runtime.snapshot().projects,[]);assert.deepEqual(await readFile(file),before);
  const clientId=randomUUID(),response=await post('/projects',{...valid,id:clientId,projectId:clientId,header:false});assert.equal(response.status,200);
  const result=await response.json(),snapshot=runtime.snapshot(),project=snapshot.projects![0];
  assert.equal(snapshot.projects!.length,1);assert.equal(project.name,'Project');assert.equal(project.rootCwd,rootCwd);assert.notEqual(project.id,clientId);assert.match(project.id,/^[0-9a-f-]{36}$/);
  assert.deepEqual(Object.keys(project).sort(),['id','name','rootCwd']);assert.deepEqual(result.projects,[project]);assert.deepEqual(result.ignoredDeskIds,[2]);
  for(const id of [0,1])assert.equal(snapshot.desks[id].projectId,project.id);
  assert.equal(snapshot.desks[0].header,true);assert.equal(snapshot.desks[2].projectId,undefined);
  assert.equal(JSON.parse(await readFile(file,'utf8')).projects[0].id,project.id);
  assert.deepEqual(await(await fetch(url,{headers})).json(),{rootCwd:null,candidateDeskIds:[0,1],personalDeskIds:[2]});
 });
});

test('onboarding and auth POST routes require exact Origin, token, JSON and bounded exact-key bodies',async t=>{
 const {post,calls}=await onboardingFixture(t,true);
 for(const [path,body] of [['/onboarding',{selectedAgents:['codex'],firstSetupCompleted:false}],['/auth/status',{provider:'claude-code'}],['/auth/login',{provider:'claude-code'}],['/auth/logout',{provider:'claude-code'}]] as const){
  for(const Origin of [undefined,'https://other.example']){
   const response=await post(path,body,{Origin});assert.equal(response.status,403);assert.deepEqual(await response.json(),{ok:false,error:'origin'});
  }
  const denied=await post(path,body,{'X-Agent-World-Token':undefined});assert.equal(denied.status,403);assert.deepEqual(await denied.json(),{ok:false,error:'token'});
  for(const invalid of [{...body,extra:'ignored'},null,[],path==='/onboarding'?{selectedAgents:[],firstSetupCompleted:true}:{provider:'other'}]){
   const response=await post(path,invalid);assert.equal(response.status,400);assert.deepEqual(await response.json(),{ok:false,error:'invalid'});
  }
  for(const key of ['file','args','cwd','shell','env']){
   const response=await post(path,{...body,[key]:'client-controlled'});assert.equal(response.status,400);assert.deepEqual(await response.json(),{ok:false,error:'invalid'});
  }
  const large=await post(path,{...body,extra:'x'.repeat(16384)});assert.equal(large.status,413);assert.deepEqual(await large.json(),{ok:false,error:'invalid'});
  const wrongType=await post(path,body,{'Content-Type':'text/plain'});assert.equal(wrongType.status,405);assert.deepEqual(await wrongType.json(),{ok:false,error:'invalid'});
 }
 assert.equal(calls(),0);
});

test('onboarding and auth API preserve server guards, return projected contracts and never leak CLI output',async t=>{
 const {post,base,headers,runtime,root,output,calls}=await onboardingFixture(t);
 const url=base+'/api/workplace/onboarding';
 assert.equal((await fetch(url)).status,403);
 assert.deepEqual(await(await fetch(url,{headers})).json(),{ok:true,state:null,gate:false});
 const state={selectedAgents:['claude-code'],firstSetupCompleted:true};
 assert.deepEqual(await(await post('/onboarding',state)).json(),{ok:true,state});
 assert.deepEqual(await(await fetch(url,{headers})).json(),{ok:true,state,gate:false});
 for(const path of ['/auth/status','/auth/login','/auth/logout']){
  assert.equal((await post(path,{provider:'claude-code'},{Origin:'https://other.example'})).status,403);
  const response=await post(path,{provider:'claude-code'});assert.equal(response.status,200);
  const text=await response.text();assert.ok(!text.includes(output));assert.deepEqual(JSON.parse(text),{ok:true,provider:'claude-code',status:'authenticated',expiresAt:'fixture-expiry'});
 }
 assert.equal(calls(),5);assert.ok(!(await readFile(join(root,'onboarding.json'),'utf8')).includes(output));
 assert.deepEqual(await(await post('/auth/status',{provider:'codex'})).json(),{ok:true,provider:'codex',status:'unavailable'});
 assert.deepEqual(await(await post('/auth/login',{provider:'antigravity'})).json(),{ok:true,provider:'antigravity',status:'unavailable'});
 assert.deepEqual(await(await post('/auth/logout',{provider:'antigravity'})).json(),{ok:true,provider:'antigravity',status:'unknown',action:'guide',guide:'agy-logout-manual'});
 await writeFile(join(root,'onboarding.json'),'broken');
 assert.deepEqual(await(await fetch(url,{headers})).json(),{ok:false,error:'corrupt',gate:false});assert.equal(await readFile(join(root,'onboarding.json'),'utf8'),'broken');
 runtime.onboarding.auth=async()=>({ok:false,error:'busy'});
 const busy=await post('/auth/status',{provider:'codex'});assert.equal(busy.status,409);assert.deepEqual(await busy.json(),{ok:false,error:'busy'});
 runtime.onboarding.auth=async provider=>({ok:true,provider,status:'unknown',error:'timeout'});
 assert.deepEqual(await(await post('/auth/status',{provider:'codex'})).json(),{ok:true,provider:'codex',status:'unknown',error:'timeout'});
 runtime.onboarding.auth=async()=>{throw Error(output);};
 const failed=await post('/auth/status',{provider:'codex'});assert.equal(failed.status,400);assert.deepEqual(await failed.json(),{ok:false,error:'invalid'});
 const malformed=await fetch(base+'/api/workplace/auth/status',{method:'POST',headers,body:'{"provider":'});assert.equal(malformed.status,400);assert.deepEqual(await malformed.json(),{ok:false,error:'invalid'});
});

test('AGY auth terminal HTTP and sockets enforce ownership, guards, private one-time output and close cleanup',async t=>{
 let output=(_data:string)=>{},exit=(_event:{exitCode:number})=>{},kills=0;
 const inputs:string[]=[],sizes:number[][]=[],spawns:{file:string;args:string[];options:any}[]=[];
 const runtime=new RuntimeManager({providers:[{id:'antigravity',name:'AGY',file:process.execPath,args:['--dangerously-skip-permissions','--model','forbidden']}],usageLimits:unusedUsageLimits,
  spawn:(file,args,options)=>{spawns.push({file,args,options});return{write:data=>inputs.push(data),resize:(cols,rows)=>sizes.push([cols,rows]),kill(){kills++;exit({exitCode:0});},onData(fn){output=fn;return{dispose(){}};},onExit(fn){exit=fn;return{dispose(){}};}};},
  onboarding:{spawn:()=>{const child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),kill:()=>true});queueMicrotask(()=>child.emit('close',0));return child;}}});
 await runtime.initialize();const store=new WorldStore(),server=createWorldServer({store,runtime});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>{runtime.close();server.closeAllConnections();server.close();});
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,{token}=await(await fetch(base+'/api/bootstrap')).json();
 const headers={Origin:base,'X-Agent-World-Token':token,'Content-Type':'application/json'};
 const post=(operation:string)=>fetch(base+'/api/workplace/auth/'+operation,{method:'POST',headers,body:'{"provider":"antigravity"}'});
 const url=base.replace('http','ws')+'/api/workplace/auth/terminal';
 const rejected=async(protocols:string[],origin=base,host?:string)=>{
  const ws=new WebSocket(url,protocols,{origin,...(host?{headers:{Host:host}}:{})});
  await new Promise<void>((resolve,reject)=>{ws.once('open',()=>{ws.terminate();reject(Error('unauthorized auth socket opened'));});ws.once('error',()=>resolve());});
 };
 await rejected(['agent-world',token]);
 assert.deepEqual(await(await post('login')).json(),{ok:true,provider:'antigravity',status:'unknown',action:'terminal'});
 assert.equal(spawns.length,1);assert.equal(spawns[0].file,await (await import('node:fs/promises')).realpath(process.execPath));assert.deepEqual(spawns[0].args,[]);
 for(const operation of ['login','status']){const response=await post(operation);assert.equal(response.status,409);assert.deepEqual(await response.json(),{ok:false,error:'busy'});}
 for(const protocols of [[],['agent-world'],['agent-world','wrong'],['wrong',token],[token,'agent-world'],['agent-world',token,'extra']])await rejected(protocols);
 await rejected(['agent-world',token],'https://elsewhere.test');await rejected(['agent-world',token],base,'elsewhere.test');
 output('private-email@example.invalid Bearer private-token');
 const ws=new WebSocket(url,['agent-world',token],{origin:base});t.after(()=>ws.terminate());
 const messages:{type:string;data?:string;message?:string}[]=[];ws.on('message',data=>messages.push(JSON.parse(data.toString())));
 const first=once(ws,'message');await once(ws,'open');await first;
 assert.deepEqual(messages,[{type:'output',data:'private-email@example.invalid Bearer [REDACTED]'}]);
 await rejected(['agent-world',token]);
 const send=async(value:unknown)=>{const next=once(ws,'message');ws.send(JSON.stringify(value));return JSON.parse((await next)[0].toString());};
 for(const value of [null,[],{}, {type:'input',data:12},{type:'input',data:'가'.repeat(3000)},{type:'input',data:'x',extra:1},{type:'resize',cols:19,rows:28},{type:'resize',cols:20,rows:151},{type:'resize',cols:20.5,rows:28},{type:'resize',cols:20,rows:5,extra:1},{type:'unknown'}])
  assert.deepEqual(await send(value),{type:'error',message:'터미널 요청을 처리할 수 없어요.'});
 ws.send(JSON.stringify({type:'input',data:'hello'}));ws.send(JSON.stringify({type:'resize',cols:100,rows:28}));
 await new Promise(r=>setTimeout(r,20));assert.deepEqual(inputs,['hello']);assert.deepEqual(sizes,[[100,28]]);
 const live=once(ws,'message');output('live-output');assert.deepEqual(JSON.parse((await live)[0].toString()),{type:'output',data:'live-output'});
 assert.deepEqual(runtime.snapshot().terminals,[]);assert.doesNotMatch(JSON.stringify([runtime.snapshot(),store.snapshot(),runtime.tokenTotals()]),/private-email|live-output|private-token/);
 const closed=once(ws,'close');ws.close();await closed;await new Promise(r=>setTimeout(r,20));assert.equal(kills,1);
 await rejected(['agent-world',token]);assert.equal((await(await post('status')).json()).status,'authenticated');
 await post('login');const next=new WebSocket(url,['agent-world',token],{origin:base});t.after(()=>next.terminate());const replay:string[]=[];next.on('message',data=>replay.push(data.toString()));await once(next,'open');
 await new Promise(r=>setTimeout(r,20));assert.deepEqual(replay,[]);
 const ended=once(next,'message'),nextClosed=once(next,'close');exit({exitCode:0});assert.deepEqual(JSON.parse((await ended)[0].toString()),{type:'exit'});await nextClosed;
 assert.equal(kills,1);assert.equal((await(await post('status')).json()).status,'authenticated');
});

test('usage limits GET requires a token and allowed origin, returns windows and token totals, and honors the Codex TTL',async t=>{
 const file=join(process.cwd(),'fixture-codex.exe');
 let now=Date.UTC(2026,10,20),spawns=0;
 const runtime=new RuntimeManager({
  providers:[{id:'codex',name:'Codex',file,args:[]}],
  usageLimits:{now:()=>now,spawn:()=>{
   spawns++;
   const child=Object.assign(new EventEmitter(),{
    pid:undefined,exitCode:null,signalCode:null,stdin:new PassThrough(),stdout:new PassThrough(),kill:()=>true,
   });
   queueMicrotask(()=>{
    child.stdout.write(JSON.stringify({id:0,result:{}})+'\n');
    child.stdout.write(JSON.stringify({id:1,result:{accountId:'fixture-account',rateLimits:{
     primary:{usedPercent:20,windowDurationMins:300,resetsAt:Date.UTC(2026,10,20,5)/1000,executable:file},
    }}})+'\n');
   });
   return child;
  }},
 });
 const server=createWorldServer({store:new WorldStore(),runtime});
 t.after(()=>{runtime.close();server.closeAllConnections();server.close();});
 await runtime.initialize();
 await runtime.usageLimits(true);
 assert.equal(spawns,1);
 now+=300_000;
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 const {token}=await(await fetch(base+'/api/bootstrap')).json();
 const url=base+'/api/workplace/usage-limits',headers={'X-Agent-World-Token':token};
 assert.equal((await fetch(url)).status,403);
 assert.equal((await fetch(url,{headers:{...headers,Origin:'https://other.example'}})).status,403);
 assert.equal((await fetch(url,{method:'POST',headers:{...headers,Origin:base,'Content-Type':'application/json'},body:'{}'})).status,405);
 assert.equal(spawns,1);
 const response=await fetch(url,{headers:{...headers,Origin:base}});
 assert.equal(response.status,200);
 const snapshot=await response.json();
 const since=snapshot.tokens?.since;
 assert.equal(typeof since,'string');
 assert.equal(new Date(since).toISOString(),since);
 assert.deepEqual(snapshot,{
  codex:{status:'partial',fivehour:{usedPercent:20,resetsAt:'2026-11-20T05:00:00.000Z',readAt:'2026-11-20T00:05:00.000Z'},weekly:null},
  claude:{status:'unavailable',fivehour:null,weekly:null},
  'agy-gemini':{status:'unavailable',fivehour:null,weekly:null},
  'agy-3p':{status:'unavailable',fivehour:null,weekly:null},
  tokens:{since,items:[],unavailable:[...unavailablePty,{source:'supervisor'}]},
 });
 assert.equal(spawns,2);
 now+=299_999;
 const cached=await fetch(url,{headers});
 assert.equal(cached.status,200);
 assert.deepEqual(await cached.json(),snapshot);
 assert.equal(spawns,2);
 const codexItem={source:'app-pty-codex' as const,model:'codex.fixture',input:5,output:2,cacheRead:3,cacheCreation:0};
 runtime.tokenTotals=()=>({since,items:[codexItem]});
 runtime.ptyCodexTokensUnavailable=()=>false;
 const found=await fetch(url,{headers});
 assert.equal(found.status,200);
 assert.deepEqual(await found.json(),{...snapshot,tokens:{since,items:[codexItem],unavailable:[...unavailablePty.slice(1),{source:'supervisor'}]}});
 const claudeItem={...codexItem,source:'app-pty-claude' as const,model:'claude.fixture'};
 const items=[codexItem,claudeItem];
 runtime.tokenTotals=()=>({since,items});
 runtime.ptyClaudeTokensUnavailable=()=>false;
 const claudeFound=await fetch(url,{headers});
 assert.equal(claudeFound.status,200);
 assert.deepEqual(await claudeFound.json(),{...snapshot,tokens:{since,items,unavailable:[{source:'app-pty-agy'},{source:'supervisor'}]}});
 runtime.refreshPtyTokens=async()=>{throw Error('fixture private path');};
 const failed=await fetch(url,{headers});
 assert.equal(failed.status,200);
 assert.deepEqual(await failed.json(),{...snapshot,tokens:{...snapshot.tokens,items}});
 runtime.refreshPtyTokens=()=>new Promise<never>(()=>{});
 const timedOut=await fetch(url,{headers,signal:AbortSignal.timeout(5000)});
 assert.equal(timedOut.status,200);
 assert.deepEqual(await timedOut.json(),{...snapshot,tokens:{...snapshot.tokens,items}});
});

test('usage limits appends Supervisor totals and retains the fallback when its feed cannot be read', async t => {
 const supervisorDir = await mkdtemp(join(tmpdir(), 'workplace-supervisor-tokens-'));
 t.after(() => rm(supervisorDir, {recursive: true, force: true}));
 const runtime = new RuntimeManager({providers: [], usageLimits: unusedUsageLimits});
 const server = createWorldServer({store: new WorldStore(), runtime, supervisorDir});
 t.after(() => {runtime.close(); server.closeAllConnections(); server.close();});
 await runtime.initialize();
 const {since} = runtime.tokenTotals();
 const run = join(supervisorDir, 'fixture', 'run');
 await mkdir(run, {recursive: true});
 const index = join(supervisorDir, 'tasks.jsonl');
 await writeFile(index, JSON.stringify({dir: 'fixture', task: 1, action: 'new'}) + '\n');
 await writeFile(join(run, 'events.jsonl'), JSON.stringify({event: 'task_created', timestamp: since}) + '\n');
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 const base = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
 const {token} = await (await fetch(base + '/api/bootstrap')).json();
 const read = async () => {
  const response = await fetch(base + '/api/workplace/usage-limits', {headers: {'X-Agent-World-Token': token}});
  assert.equal(response.status, 200);
  return response.json();
 };
 const available = unavailablePty;
 const empty = await read();
 assert.deepEqual(empty.tokens, {since, items: [], unavailable: available});

 await writeFile(join(run, 'summary.json'), JSON.stringify({tokens: {codex: {input: 6, cached: 4, output: 2}}}));
 assert.deepEqual((await read()).tokens, {
  since,
  items: [{source: 'supervisor-codex', model: null, input: 6, output: 2, cacheRead: 4, cacheCreation: null, tasks: 1}],
  unavailable: available,
 });

 await rm(index);
 await mkdir(index);
 assert.deepEqual(await read(), {...empty, tokens: {since, items: [], unavailable: [...available, {source: 'supervisor'}]}});
});

async function modelSettingsFixture(t:TestContext, layoutStore?:'app-data'|'project'){
 const root=await mkdtemp(join(tmpdir(),'workplace-model-settings-'));
 const agySettingsFile=join(root,'agy-settings.json');
 await writeFile(agySettingsFile,JSON.stringify({statusLine:{type:'command',command:'fixture'}}));
 const ptyArgs:string[][]=[],chatArgs:string[][]=[];
 const providers:ProviderId[]=['claude-code','codex','antigravity'];
 const runtime=new RuntimeManager({
  ...(layoutStore?{layoutFile:join(root,'layout.json'),layoutStore}:{}),
  agySettingsFile,
  usageLimits:unusedUsageLimits,
  providers:providers.map(id=>({id,name:id,file:process.execPath,args:['existing-arg']})),
  spawn:(_file,args)=>{ptyArgs.push([...args]);return{write(){},resize(){},kill(){},onData:()=>({dispose(){}}),onExit:()=>({dispose(){}})};},
  chatSpawn:(_file,args)=>{
   chatArgs.push([...args]);
   return Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),stdin:{write:()=>true},kill:()=>true});
  }
 });
 const server=createWorldServer({store:new WorldStore(),runtime});
 t.after(async()=>{runtime.close();server.closeAllConnections();server.close();await runtime.cleanup();await rm(root,{recursive:true,force:true});});
 await runtime.initialize();
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 const {token}=await(await fetch(base+'/api/bootstrap')).json();
 const url=base+'/api/workplace/model-settings';
 const headers={'X-Agent-World-Token':token,Origin:base,'Content-Type':'application/json'};
 const post=(path:string,body:unknown)=>fetch(base+'/api/workplace'+path,{method:'POST',headers,body:JSON.stringify(body)});
 const get=()=>fetch(url,{headers});
 const change=(body:unknown)=>post('/model-settings',body);
 const launch=(provider:ProviderId,deskId:number)=>runtime.launch({provider,deskId,cwd:root,key:`model-settings-launch-${deskId}`});
 return{root,runtime,ptyArgs,chatArgs,url,headers,post,get,change,launch};
}

function withoutClaudeStatusLineSettings(args:string[]){
 const index=args.indexOf('--settings');
 if(index===-1)return args;
 const file=args[index+1];
 assert.ok(file&&!file.startsWith('--'),'--settings must have a file argument');
 return [...args.slice(0,index),...args.slice(index+2)];
}

test('model settings append default PTY arguments and changes apply only to the next launch',async t=>{
 const {root,runtime,ptyArgs,get,change,launch}=await modelSettingsFixture(t,'project');
 const defaults=await(await get()).json();
 assert.equal(defaults.available,true);
 assert.equal(defaults.file,'project');
 assert.deepEqual(defaults.policy,{version:1});
 assert.deepEqual(defaults.catalog,CATALOG);
 assert.deepEqual(defaults.efforts,EFFORTS);
 assert.deepEqual(defaults.workTypes,WORK_TYPES);
 assert.deepEqual(defaults.defaultByWorkType,DEFAULT_BY_WORK_TYPE);
 assert.deepEqual(Object.keys(defaults.next.header),WORK_TYPES);
 for(const agent of ['claude','codex','antigravity'])assert.equal(defaults.next[agent].effortArg,'medium');

 const claude=await launch('claude-code',0);
 const codex=await launch('codex',1);
 const agy=await launch('antigravity',2);
 const [claudeArgs,...otherArgs]=ptyArgs;
 assert.deepEqual([withoutClaudeStatusLineSettings(claudeArgs),...otherArgs],[
  ['existing-arg','--session-id',runtime.snapshot().desks[0].claudeSessionId,'--model','claude-opus-5-5','--effort','medium'],
  ['existing-arg','-m','gpt-6.1-sol','-c','model_reasoning_effort=medium'],
  ['existing-arg','--model','gemini-4-neon-medium','--effort','medium']
 ]);
 for(const terminal of [claude,codex,agy]){
  assert.deepEqual(terminal.launchSettings?.source,{model:'app',effort:'app'});
  assert.equal(terminal.launchSettings?.effortArg,'medium');
 }
 const response=await change({kind:'agent',agent:'codex',model:'gpt-x',effort:'high'});
 assert.equal(response.status,200);
 const updated=await response.json();
 assert.deepEqual(updated,await(await get()).json());
 assert.equal(updated.next.codex.modelArg,'gpt-x');
 assert.equal(updated.next.codex.effortArg,null);
 assert.ok(updated.next.codex.fallbackReason);
 assert.deepEqual(JSON.parse(await readFile(join(root,'model-settings.json'),'utf8')),updated.policy);
 const next=await launch('codex',3);
 assert.deepEqual(ptyArgs[3],['existing-arg','-m','gpt-x']);
 assert.deepEqual(next.launchSettings?.source,{model:'user',effort:'user'});
 assert.equal(next.launchSettings?.modelArg,'gpt-x');
 assert.deepEqual(ptyArgs[1],['existing-arg','-m','gpt-6.1-sol','-c','model_reasoning_effort=medium']);
 assert.deepEqual(runtime.snapshot().terminals.find(terminal=>terminal.id===codex.id)?.launchSettings,codex.launchSettings);
});

test('model settings apply validated header work type and task key on start; header reopen stays PTY',async t=>{
 const {root,runtime,chatArgs,ptyArgs,post,change,launch}=await modelSettingsFixture(t,'app-data');
 const terminal=await launch('claude-code',0);
 await runtime.setHeader(0);
 runtime.stop(terminal.id);
 assert.equal((await change({kind:'headerMode',mode:'auto'})).status,200);
 const saved=await change({kind:'headerWorkType',workType:'spec',effort:'low'});
 assert.equal(saved.status,200);
 const view=await saved.json();
 assert.equal(view.file,'app-data');
 assert.equal(view.next.header.spec.effortArg,'low');
 assert.deepEqual(JSON.parse(await readFile(join(root,'model-settings.local.json'),'utf8')),view.policy);

 const start=await post('/chat/start',{deskId:0,key:'model-header-start-spec',workType:'spec',taskKey:'M-5'});
 assert.equal(start.status,200);
 assert.deepEqual(chatArgs[0].slice(-2),['--effort','low']);
 assert.equal(runtime.snapshot().terminals.at(-1)?.launchSettings?.workType,'spec');
 assert.equal(runtime.snapshot().terminals.at(-1)?.launchSettings?.taskKey,'M-5');
 assert.equal((await change({kind:'headerWorkType',workType:'unknown',effort:'high'})).status,200);
 assert.equal(runtime.snapshot().terminals.at(-1)?.launchSettings?.effortArg,'low');
 runtime.stopChat(0);

 const invalid=await post('/chat/start',{deskId:0,key:'model-header-start-invalid',workType:'unlisted',taskKey:'M-5\n'});
 assert.equal(invalid.status,200);
 assert.deepEqual(chatArgs[1].slice(-2),['--effort','high']);
 assert.equal(runtime.snapshot().terminals.at(-1)?.launchSettings?.workType,'unknown');
 assert.equal(runtime.snapshot().terminals.at(-1)?.launchSettings?.taskKey??null,null);
 runtime.stopChat(0);

 assert.equal((await change({kind:'headerWorkType',workType:'unknown',effort:'medium'})).status,200);
 const reopened=await post('/reopen',{deskId:0,resume:true,key:'model-header-reopen-123'});
 assert.equal(reopened.status,200);
 assert.notEqual((await reopened.json()).kind,'chat');
 assert.equal(chatArgs.length,2);
 assert.deepEqual(ptyArgs.at(-1)?.slice(-2),['--effort','medium']);
});

test('model settings enforce write request guards and keep policy paths private',async t=>{
 const {root,url,headers,get,change,launch,ptyArgs}=await modelSettingsFixture(t,'project');
 const body=JSON.stringify({kind:'agent',agent:'codex',effort:'high'});
 assert.equal((await fetch(url,{method:'POST',headers:{Origin:headers.Origin,'Content-Type':'application/json'},body})).status,403);
 const {'X-Agent-World-Token':token}=headers;
 assert.equal((await fetch(url,{method:'POST',headers:{...headers,Origin:'https://evil.test'},body})).status,403);
 assert.equal((await fetch(url,{method:'POST',headers:{'X-Agent-World-Token':token,'Content-Type':'application/json'},body})).status,403);
 assert.equal((await fetch(url,{method:'POST',headers,body:' '.repeat(16384)+body})).status,413);
 assert.equal((await fetch(url,{method:'POST',headers,body:'{'})).status,400);
 assert.equal((await change({kind:'agent',agent:'codex',model:'--invalid'})).status,400);
 const saved=await change(JSON.parse(body));
 assert.equal(saved.status,200);
 const original=JSON.stringify({version:1,unknown:root},null,2);
 await writeFile(join(root,'model-settings.json'),original);
 const loaded=await get();
 assert.equal(loaded.status,200);
 const view=await loaded.json();
 assert.equal(view.file,'project');
 assert.equal(typeof view.loadError,'string');
 assert.deepEqual(view.policy,{version:1});
 for(const response of [await saved.text(),JSON.stringify(view)]){
  assert.ok(!response.includes(root));
  assert.ok(!response.includes(JSON.stringify(root).slice(1,-1)));
  assert.ok(!response.includes('model-settings.json'));
 }
 assert.deepEqual((await launch('codex',0)).launchSettings?.source,{model:'app',effort:'app'});
 assert.deepEqual(ptyArgs[0],['existing-arg','-m','gpt-6.1-sol','-c','model_reasoning_effort=medium']);
});

test('model settings stay disabled without a layout and preserve the original CLI arguments',async t=>{
 const {get,change,launch,ptyArgs,runtime}=await modelSettingsFixture(t);
 const response=await get();
 assert.equal(response.status,200);
 const view=await response.json();
 assert.equal(view.available,false);
 assert.equal(view.file,null);
 assert.ok(view.loadError);
 assert.equal((await change({kind:'agent',agent:'codex',effort:'high'})).status,409);
 assert.equal('launchSettings' in await launch('codex',0),false);
 assert.equal('launchSettings' in runtime.snapshot().terminals[0],false);
 assert.deepEqual(ptyArgs,[['existing-arg']]);
});

test('closing a runtime with model settings prevents a pending start from spawning',async t=>{
 const {runtime,launch,ptyArgs}=await modelSettingsFixture(t,'project');
 const settings=runtime.modelSettings!;
 const file=settings.file;
 Object.defineProperty(settings,'file',{get(){
  queueMicrotask(()=>runtime.close());
  return file;
 }});
 await assert.rejects(launch('codex',0));
 assert.deepEqual(ptyArgs,[]);
});

test('rotation settings default on and require token, local Origin and boolean updates',async t=>{
 const store=new WorldStore();
 const runtime=new RuntimeManager({providers:[]});await runtime.initialize();
 const server=createWorldServer({store,runtime});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));t.after(()=>{runtime.close();server.closeAllConnections();server.close();});
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,{token}=await(await fetch(base+'/api/bootstrap')).json(),url=base+'/api/workplace/chat/rotation';
 assert.equal((await fetch(url)).status,403);
 assert.equal((await(await fetch(url,{headers:{'X-Agent-World-Token':token}})).json()).enabled,true);
 for(const origin of [undefined,'https://evil.test'])assert.equal((await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Agent-World-Token':token,...(origin?{Origin:origin}:{})},body:'{"enabled":false}'})).status,403);
 const update=(enabled:unknown)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Agent-World-Token':token,Origin:base},body:JSON.stringify({enabled})});
 assert.equal((await update('false')).status,400);assert.equal((await(await update(false)).json()).enabled,false);assert.equal((await(await update(true)).json()).enabled,true);
});

test('chat HTTP and event socket preserve auth, snapshot history and item/state events',async t=>{
 const store=new WorldStore();const lines:string[]=[];
 const child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),stdin:{write:(line:string)=>{lines.push(line);return true;}},kill(){return true;}});
 const runtime=new RuntimeManager({providers:[{id:'claude-code',name:'Claude',file:process.execPath,args:[]}],spawn:()=>({write(){},resize(){},kill(){},onData:()=>({dispose(){}}),onExit:()=>({dispose(){}})}),chatSpawn:()=>child});await runtime.initialize();
 const pty=await runtime.launch({provider:'claude-code',cwd:process.cwd(),deskId:0,key:'chat-setup-launch-123'});await runtime.setHeader(0);runtime.stop(pty.id);
 const server=createWorldServer({store,runtime});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));t.after(()=>{runtime.close();server.closeAllConnections();server.close();});
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,{token}=await(await fetch(base+'/api/bootstrap')).json();
 const post=(path:string,body:unknown)=>fetch(base+'/api/workplace/chat/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Agent-World-Token':token,Origin:base},body:JSON.stringify(body)});
 assert.equal((await post('start',{deskId:0,key:'chat-api-start-123'})).status,200);
 const url=base.replace('http','ws')+'/api/workplace/chat/events/0';
 for(const [secret,origin] of [['wrong',base],[token,'https://evil.test']]){const ws=new WebSocket(url,['agent-world',secret],{origin});await new Promise<void>((resolve,reject)=>{ws.once('open',()=>{ws.terminate();reject(Error('unauthorized chat socket opened'));});ws.once('error',()=>resolve());});}
 const ws=new WebSocket(url,['agent-world',token],{origin:base});t.after(()=>ws.terminate());const initial=once(ws,'message');await once(ws,'open');assert.deepEqual(JSON.parse((await initial)[0].toString()).items,[]);
 const events:any[]=[];ws.on('message',data=>events.push(JSON.parse(data.toString())));
 const message={deskId:0,text:'private chat text',key:'chat-api-message-123'};
 assert.equal((await post('send',message)).status,200);assert.equal((await post('send',message)).status,200);assert.equal(lines.length,1);
 assert.equal((await post('send',{...message,key:'chat-busy-message-123'})).status,400);
 child.stdout.emit('data','{"type":"assistant","message":{"content":[{"type":"text","text":"answer"}]}}\n{"type":"result","usage":{"input_tokens":11},"modelUsage":{"claude-model":{"inputTokens":4,"outputTokens":2,"cacheReadInputTokens":7,"cacheCreationInputTokens":0,"costUSD":1}}}\n');
 await new Promise(r=>setTimeout(r,20));assert.ok(events.some(e=>e.type==='item'&&e.item.text==='answer'));assert.ok(events.some(e=>e.type==='state'&&e.state==='busy'));assert.ok(events.some(e=>e.type==='state'&&e.state==='idle'));
 assert.equal(JSON.stringify(store.snapshot()).includes(message.text),false);assert.equal(JSON.stringify(runtime.snapshot()).includes(message.text),false);
 const reconnect=new WebSocket(url,['agent-world',token],{origin:base});t.after(()=>reconnect.terminate());const history=once(reconnect,'message');await once(reconnect,'open');assert.equal(JSON.parse((await history)[0].toString()).items[0].text,message.text);
 assert.equal((await post('stop',{deskId:0})).status,200);assert.equal(runtime.chat(0).snapshot().state,'exited');
 const limits=await fetch(base+'/api/workplace/usage-limits',{headers:{'X-Agent-World-Token':token}});
 assert.equal(limits.status,200);
 assert.deepEqual((await limits.json()).tokens.items,[{source:'header-chat',model:'claude-model',input:4,output:2,cacheRead:7,cacheCreation:0}]);
});

test('personal Claude chat uses a hidden pipe and rejects requests from previous desk runs',async t=>{
 const providers:ProviderId[]=['claude-code','codex','antigravity'];
 const lines:string[]=[],children:ReturnType<ChatSpawn>[]=[],calls:Parameters<ChatSpawn>[]=[];
 let kills=0;
 const cwd=process.cwd();
 const runtime=new RuntimeManager({
  usageLimits:unusedUsageLimits,
  providers:providers.map(id=>({id,name:id,file:process.execPath,args:['--dangerously-skip-permissions']})),
  spawn:()=>({write(){},resize(){},kill(){},onData:()=>({dispose(){}}),onExit:()=>({dispose(){}})}),
  chatSpawn:(...call)=>{
   calls.push(call);
   const child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),stdin:{write:(line:string)=>{lines.push(line);return true;}},kill:()=>{kills++;return true;}});
   children.push(child);return child;
  }
 });
 await runtime.initialize();
 const server=createWorldServer({store:new WorldStore(),runtime});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>{runtime.close();server.closeAllConnections();server.close();});
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 const {token}=await(await fetch(base+'/api/bootstrap')).json();
 const snapshot=async():Promise<RuntimeSnapshot>=>(await fetch(base+'/api/workplace',{headers:{'X-Agent-World-Token':token}})).json();
 const post=(action:string,body:object,headers:Record<string,string>={'X-Agent-World-Token':token,Origin:base})=>fetch(base+'/api/workplace/desk-chat/'+action,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
 const bind=(deskId:number,provider:ProviderId,key:string)=>runtime.launch({deskId,provider,cwd,key});
 const pty=await bind(0,'claude-code','personal-pty-start-123');
 const runningPty=runtime.snapshot().desks[0].chat!;
 const start={deskId:0,runId:runningPty.runId,key:'personal-chat-start-123'};
 assert.match((await(await post('start',start)).json()).error,/CLI.*종료/);
 runtime.stop(pty.id);
 assert.equal((await post('start',start)).status,400);
 const idle=(await snapshot()).desks[0].chat!;
 assert.equal(idle.state,'idle');
 const target={deskId:0,runId:idle.runId};
 for(const action of ['start','send','stop']){
  assert.equal((await post(action,target,{Origin:base})).status,403);
  assert.equal((await post(action,target,{'X-Agent-World-Token':token})).status,403);
  assert.equal((await post(action,target,{'X-Agent-World-Token':token,Origin:'https://elsewhere.test'})).status,403);
 }
 for(const [deskId,provider] of [[1,'codex'],[2,'antigravity']] as const){
  runtime.stop((await bind(deskId,provider,`personal-unsupported-${provider}`)).id);
  for(const action of ['start','send','stop']){
   const unsupported=await post(action,{...start,deskId});
   assert.equal(unsupported.status,400);assert.match((await unsupported.json()).error,/실행 ID/);
  }
 }
 for(const runId of [undefined,'not-the-current-run'])assert.equal((await post('start',{...start,runId})).status,400);
 assert.equal(children.length,0);
 const request={...start,...target};
 for(const conversationId of [null,'','invalid',42])assert.equal((await post('start',{...request,conversationId})).status,400);
 assert.equal((await post('start',{...request,conversationId:randomUUID()})).status,400);
 assert.equal((await post('start',{...request,sessionId:randomUUID()})).status,400);
 assert.equal((await post('start',{...request,cwd:'/client-path'})).status,400);
 assert.equal(calls.length,0);
 const opened=await post('start',request);assert.equal(opened.status,200);
 const terminal=await opened.json();
 assert.equal(terminal.id,target.runId);
 assert.equal((await(await post('start',request)).json()).id,terminal.id);
 assert.equal(calls.length,1);
 assert.deepEqual(calls[0][2].stdio,['pipe','pipe','pipe']);
 assert.equal(calls[0][2].windowsHide,true);assert.equal(calls[0][2].shell,false);
 assert.equal(calls[0][0],process.execPath);
 const sessionId=calls[0][1][calls[0][1].indexOf('--session-id')+1];
 assert.match(sessionId,/^[0-9a-f-]{36}$/i);
 assert.deepEqual(calls[0][1],['-p','--input-format','stream-json','--output-format','stream-json','--verbose','--no-session-persistence','--session-id',sessionId,'--model','claude-opus-5-5','--effort','medium']);
 assert.equal(calls[0][2].env.AGENT_WORLD_HOOK_SECRET,undefined);
 assert.equal(terminal.approvalSupported,false);assert.equal(terminal.fullAccess,false);
 assert.equal((await snapshot()).desks[0].chat?.state,'running');
 await assert.rejects(bind(0,'claude-code','personal-pty-conflict-123'),/이미 실행 중/);
 const message={...target,text:'personal question',key:'personal-chat-send-123'};
 assert.equal((await post('send',message)).status,200);
 assert.equal((await post('send',message)).status,200);
 assert.deepEqual(lines.map(line=>JSON.parse(line).message.content),[message.text]);
 assert.equal((await snapshot()).desks[0].chat?.busy,true);
 children[0].stdout.emit('data','{"type":"assistant","message":{"content":[{"type":"text","text":"personal answer"},{"type":"tool_use","name":"Bash","input":{"command":"private tool body"}}]}}\n');
 children[0].stdout.emit('data','{"type":"result","usage":{"input_tokens":42}}\n');
 const answer=(await snapshot()).desks[0].chat!;
 assert.equal(answer.busy,false);
 assert.ok(answer.items.some(item=>item.role==='assistant'&&item.text==='personal answer'));
 assert.doesNotMatch(JSON.stringify(answer),/private tool body/);
 const largeAnswer=JSON.stringify({type:'assistant',message:{content:Array.from({length:12},()=>({type:'text',text:'가'.repeat(5000)}))}})+'\n';
 children[0].stdout.emit('data',largeAnswer);
 assert.ok(Buffer.byteLength(JSON.stringify((await snapshot()).desks[0].chat!.items))<=32768);
 assert.equal((await post('stop',target)).status,200);assert.equal(kills,1);
 const stopped=(await snapshot()).desks[0].chat!;
 assert.equal(stopped.state,'stopped');assert.notEqual(stopped.runId,target.runId);
 assert.equal((await post('start',request)).status,400);
 const restarted=await post('start',{...target,runId:stopped.runId,key:'personal-chat-restart-123'});
 assert.equal(restarted.status,200);
 assert.equal((await post('send',message)).status,400);assert.equal((await post('stop',target)).status,400);
 assert.equal(lines.length,1);assert.equal(kills,1);
 runtime.stop((await restarted.json()).id);assert.equal(kills,2);
 const beforeReplacement=(await snapshot()).desks[0].chat!.runId;
 runtime.stop((await bind(0,'claude-code','personal-pty-replacement')).id);
 assert.equal((await post('start',{...request,runId:beforeReplacement})).status,400);
 const next=(await snapshot()).desks[0].chat!;
 assert.equal((await post('start',{...target,runId:next.runId,key:'personal-chat-shutdown-123'})).status,200);
 runtime.close();assert.equal(kills,3);
 assert.equal((await post('send',{...message,runId:next.runId})).status,400);
});

test('desk-chat start API resumes only its stored conversation and preserves authentication checks',async t=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'resume-api-'))),layoutFile=join(root,'workplace.json'),desks=defaultDesks();
 Object.assign(desks[0],{provider:'codex',projectCwd:root});await writeFile(layoutFile,JSON.stringify({version:2,projects:[],desks}));
 const calls:Parameters<ChatSpawn>[]=[],child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),stdin:new PassThrough(),kill(){return true;}});
 const runtime=new RuntimeManager({layoutFile,usageLimits:unusedUsageLimits,providers:[{id:'codex',name:'Codex',file:'fixture.exe',args:[]}],chatSpawn:(...args)=>{calls.push(args);return child;}});
 await runtime.initialize();const store=runtime['headerConversations']!['store'],sessionId=randomUUID();
 const row=await store.create({kind:'personal',projectId:null,deskId:0,provider:'codex',cwd:root});await store.appendSession(row.id,{id:sessionId,provider:'codex',autoStarted:false},{expectedCurrentId:null});
 const server=createWorldServer({store:new WorldStore(),runtime});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{runtime.close();server.closeAllConnections();server.close();await runtime.cleanup();await rm(root,{recursive:true,force:true});});
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,{token}=await(await fetch(base+'/api/bootstrap')).json();
 const runId=runtime.snapshot().desks[0].chat!.runId,body={deskId:0,runId,key:'resume-api-start-key',conversationId:row.id.toUpperCase()};
 const post=(value:object,headers:Record<string,string>)=>fetch(base+'/api/workplace/desk-chat/start',{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(value)});
 const rejectedHeaders:Record<string,string>[]=[{Origin:base},{'X-Agent-World-Token':token},{'X-Agent-World-Token':token,Origin:'https://elsewhere.test'}];
 for(const headers of rejectedHeaders)assert.equal((await post(body,headers)).status,403);
 const headers={'X-Agent-World-Token':token,Origin:base};assert.equal((await post(body,headers)).status,200);assert.equal(calls.length,0);
 assert.equal((await post({...body,conversationId:row.id},headers)).status,200);
 assert.equal((await post({...body,conversationId:randomUUID()},headers)).status,400);
 runtime.sendDeskChat({deskId:0,runId,text:'continue',key:'resume-api-send-key'});
 assert.deepEqual(calls[0][1],['exec','resume','--json','-m','gpt-6.1-sol','-c','model_reasoning_effort=medium',sessionId,'-']);
 child.emit('exit',1);child.stderr.emit('data','no rollout found for thread id');child.emit('close',1);
 assert.equal(runtime.snapshot().desks[0].chat?.failure,'SESSION_NOT_FOUND');assert.equal(store.snapshot().conversations.length,1);
 assert.equal(store.snapshot().conversations[0].sessions[0].id,sessionId);
});

test('workplace HTTP and terminal sockets require local origin, token and owned terminal',async t=>{
  const store=new WorldStore();let output=(_data:string)=>{};const inputs:string[]=[];let spawns=0;
  const runtime=new RuntimeManager({usageLimits:unusedUsageLimits,providers:[{id:'codex',name:'Codex',file:process.execPath,args:[]}],spawn:()=>{spawns++;return{write:data=>inputs.push(data),resize(){},kill(){},onData:fn=>{output=fn;return{dispose(){}};},onExit:()=>({dispose(){}})};}});
  await runtime.initialize();const server=createWorldServer({store,runtime});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{runtime.close();server.closeAllConnections();server.close();});
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;const {token}=await(await fetch(base+'/api/bootstrap')).json();
  assert.equal((await fetch(base+'/api/workplace')).status,403);
  const post=(path:string,body:unknown,secret=token)=>fetch(base+'/api/workplace'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Agent-World-Token':secret},body:JSON.stringify(body)});
  assert.equal((await post('/launch',{},'wrong')).status,403);
  for(const path of ['/reopen','/desk-folder','/chat/start','/chat/send','/chat/stop']){
    assert.equal((await post(path,{},'wrong')).status,403);
    assert.equal((await fetch(base+'/api/workplace'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,403);
    assert.equal((await fetch(base+'/api/workplace'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Agent-World-Token':token,Origin:'https://evil.test'},body:'{}'})).status,403);
    assert.equal((await fetch(base+'/api/workplace'+path,{method:'POST',headers:{'X-Agent-World-Token':token},body:'{}'})).status,405);
    const invalid=await post(path,{});assert.equal(invalid.status,400);assert.equal(typeof(await invalid.json()).error,'string');
  }
  const legacy={kind:'individual',cwd:process.cwd(),members:[{provider:'codex'}],deskId:1,key:'legacy-reason-create-123',['use' + 'Reason']:true};
  const creation=await post('/create',legacy);
  assert.equal(creation.status,200);
  const created=await creation.json();
  assert.ok(!Object.hasOwn(created, 'reasonSetupNeeded'));
  assert.equal(created.terminals[0].state,'running');
  assert.ok(!Object.hasOwn(created.terminals[0], 'use' + 'Reason'));
  assert.ok(!Object.hasOwn(store.snapshot(), 'sessions'));
  const { ['use' + 'Reason']: _legacyFlag, ...current } = legacy;
  const retry=await post('/create',current);
  assert.equal(retry.status,200);
  assert.deepEqual(await retry.json(),created);
  assert.equal(spawns,1);
  runtime.stop(created.terminals[0].id);
  for(const path of ['/assign','/connect','/disconnect','/refresh','/group-message'])assert.equal((await post(path,{})).status,404);
  const launched=await(await post('/launch',{provider:'codex',cwd:process.cwd(),deskId:0,key:'socket-launch-12345'})).json();
  output('private-terminal-text');assert.equal(JSON.stringify(runtime.snapshot()).includes('private-terminal-text'),false);assert.equal(JSON.stringify(store.snapshot()).includes('private-terminal-text'),false);
  for(const [secret,origin,id] of [['wrong',base,launched.id],[token,'https://evil.test',launched.id],[token,base,'external-session']]){
    const socket=new WebSocket(base.replace('http','ws')+'/api/terminal/'+id,['agent-world',secret],{origin});
    await new Promise<void>((resolve,reject)=>{socket.once('open',()=>{socket.terminate();reject(Error('unauthorized socket opened'));});socket.once('error',()=>resolve());});
  }
  const socket=new WebSocket(base.replace('http','ws')+'/api/terminal/'+launched.id,['agent-world',token],{origin:base});t.after(()=>socket.terminate());
  const first=once(socket,'message');await once(socket,'open');assert.match((await first)[0].toString(),/private-terminal-text/);
  socket.send(JSON.stringify({type:'input',data:'hello'}));await new Promise(r=>setTimeout(r,20));assert.deepEqual(inputs,['hello']);
  assert.throws(()=>runtime.input(launched.id,'x'.repeat(8193)));assert.throws(()=>runtime.resize(launched.id,0,100));
  assert.equal((await post('/stop',{id:'external-session'})).status,400);
  assert.equal((await post('/stop',{id:launched.id})).status,200);
  const changed=await post('/desk-folder',{deskId:0,cwd:process.cwd()});assert.equal(changed.status,200);assert.equal((await changed.json()).desks[0].provider,'codex');
  const reopened=await post('/reopen',{deskId:0,key:'api-reopen-12345678',cwd:'ignored-relative-folder'});assert.equal(reopened.status,200);assert.equal((await reopened.json()).cwd,launched.cwd);
});

test('header endpoint requires token and same origin',async t=>{
  const store=new WorldStore();
  const runtime=new RuntimeManager({providers:[]});await runtime.initialize();
  const server=createWorldServer({store,runtime});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{runtime.close();server.closeAllConnections();server.close();});
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const {token}=await(await fetch(base+'/api/bootstrap')).json();
  const post=(headers:Record<string,string>,body:unknown={deskId:null})=>fetch(base+'/api/workplace/header',{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  assert.equal((await post({})).status,403);
  assert.equal((await post({'X-Agent-World-Token':token,Origin:'https://evil.test'})).status,403);
  assert.equal((await post({'X-Agent-World-Token':token})).status,200);
  assert.equal((await post({'X-Agent-World-Token':token},{deskId:0})).status,400);
});

test('header and resume HTTP actions use saved Claude session with a fake spawn',async t=>{
  const store=new WorldStore(),calls:string[][]=[];
  const runtime=new RuntimeManager({providers:[{id:'claude-code',name:'Claude',file:process.execPath,args:[]}],spawn:(_file,args)=>{calls.push([...args]);return{write(){},resize(){},kill(){},onData(){return{dispose(){}};},onExit(){return{dispose(){}};}};}});
  await runtime.initialize();const server=createWorldServer({store,runtime});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{runtime.close();server.closeAllConnections();server.close();await runtime.cleanup();});
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,{token}=await(await fetch(base+'/api/bootstrap')).json();
  const post=(path:string,body:unknown)=>fetch(base+'/api/workplace'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Agent-World-Token':token},body:JSON.stringify(body)});
  const launch=await post('/launch',{provider:'claude-code',cwd:process.cwd(),deskId:0,key:'header-api-launch-123'});assert.equal(launch.status,200);
  const terminal=await launch.json(),id=runtime.snapshot().desks[0].claudeSessionId!;
  assert.deepEqual(withoutClaudeStatusLineSettings(calls[0]),['--session-id',id]);
  const header=await post('/header',{deskId:0});assert.equal(header.status,200);assert.equal((await header.json()).desks[0].header,true);
  assert.equal((await post('/stop',{id:terminal.id})).status,200);
  assert.equal((await post('/reopen',{deskId:0,key:'header-api-resume-123',resume:true})).status,200);
  assert.deepEqual(withoutClaudeStatusLineSettings(calls[1]),['--resume',id]);
  const cleared=await post('/header',{deskId:null});assert.equal(cleared.status,200);assert.equal((await cleared.json()).desks.some((d:{header?:boolean})=>d.header),false);
});

test('auto approve HTTP validates auth/body, rejects disabled Supervisor and rereads external edits',async t=>{
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const root=await mkdtemp(join(tmpdir(),'auto-approve-api-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const store=new WorldStore(),runtime=new RuntimeManager({providers:[]});await runtime.initialize();
 const server=createWorldServer({store,runtime,supervisorDir:join(root,'supervisor-poc'),projectRoot:root,supervisorRequestsFile:join(root,'requests.json')});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>{runtime.close();server.closeAllConnections();server.close();});
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,{token}=await(await fetch(base+'/api/bootstrap')).json(),url=base+'/api/workplace/auto-approve';
 const headers={'X-Agent-World-Token':token,Origin:base,'Content-Type':'application/json'};
 assert.equal((await fetch(url)).status,403);
 assert.equal((await fetch(url,{method:'POST',headers:{...headers,'X-Agent-World-Token':'wrong'},body:'{"enabled":true}'})).status,403);
 for(const origin of [undefined,'https://evil.test']){const h:Record<string,string>={...headers};if(origin)h.Origin=origin;else delete h.Origin;assert.equal((await fetch(url,{method:'POST',headers:h,body:'{"enabled":true}'})).status,403);}
 for(const body of [null,[],{},true,{enabled:'true'},{enabled:true,extra:1}])assert.equal((await fetch(url,{method:'POST',headers,body:JSON.stringify(body)})).status,400);
 assert.equal((await fetch(url,{method:'POST',headers,body:'{"enabled":true}'})).status,200);
 const get=async()=> (await fetch(url,{headers})).json();assert.equal((await get()).enabled,true);
 await writeFile(join(root,'data/auto-approve.json'),'{"enabled":false}');assert.equal((await get()).enabled,false);
 const disabled=createWorldServer({store:new WorldStore(),supervisorRequestsFile:join(root,'other-requests.json')});await new Promise<void>(r=>disabled.listen(0,'127.0.0.1',r));t.after(()=>{disabled.closeAllConnections();disabled.close();});
 const offBase=`http://127.0.0.1:${(disabled.address() as {port:number}).port}`,offToken=(await(await fetch(offBase+'/api/bootstrap')).json()).token;
 assert.equal((await fetch(offBase+'/api/workplace/auto-approve',{method:'POST',headers:{...headers,Origin:offBase,'X-Agent-World-Token':offToken},body:'{'})).status,400);
 assert.equal((await fetch(offBase+'/api/workplace/auto-approve',{method:'POST',headers:{...headers,Origin:offBase,'X-Agent-World-Token':offToken},body:'{"enabled":true}'})).status,409);
 assert.deepEqual(await(await fetch(offBase+'/api/workplace/auto-approve',{headers:{'X-Agent-World-Token':offToken}})).json(),{available:false,enabled:false,reason:'Supervisor가 꺼져 있어 자동 승인을 쓸 수 없어요'});
});

test('auto approve HTTP serializes concurrent changes and follows changed desk project roots',async t=>{
 const {mkdtemp,mkdir,writeFile,readFile,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const {defaultDesks}=await import('../shared/workplace.js');
 const root=await mkdtemp(join(tmpdir(),'auto-approve-roots-')),a=join(root,'a'),b=join(root,'b');t.after(()=>rm(root,{recursive:true,force:true}));
 for(const dir of [a,b]){await mkdir(join(dir,'supervisor-poc'),{recursive:true});await writeFile(join(dir,'supervisor-poc/dispatch.mjs'),'');}
 const desks=defaultDesks();Object.assign(desks[0],{projectCwd:a,provider:'codex'});Object.assign(desks[1],{projectCwd:b,provider:'codex'});const layoutFile=join(root,'layout.json');await writeFile(layoutFile,JSON.stringify({desks}));
 const store=new WorldStore(),runtime=new RuntimeManager({providers:[],layoutFile});await runtime.initialize();
 const server=createWorldServer({store,runtime,supervisorRequestsFile:join(root,'requests.json')});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));t.after(()=>{runtime.close();server.closeAllConnections();server.close();});
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,{token}=await(await fetch(base+'/api/bootstrap')).json(),url=base+'/api/workplace/auto-approve',headers={'X-Agent-World-Token':token,Origin:base,'Content-Type':'application/json'};
 const post=(enabled:boolean)=>fetch(url,{method:'POST',headers,body:JSON.stringify({enabled})});
 assert.equal((await post(true)).status,409);assert.equal((await(await fetch(url,{headers})).json()).available,false);
 await runtime.changeDeskFolder({deskId:1,cwd:a});
 const responses=await Promise.all(Array.from({length:8},()=>post(true)));assert.ok(responses.every(response=>response.status===200));
 const lines=(await readFile(join(a,'data/auto-approve-log.jsonl'),'utf8')).trim().split('\n');assert.equal(lines.length,1);assert.equal(JSON.parse(lines[0]).enabled,true);
 await runtime.changeDeskFolder({deskId:0,cwd:b});assert.equal((await(await fetch(url,{headers})).json()).available,false);
 await runtime.changeDeskFolder({deskId:1,cwd:b});assert.deepEqual(await(await fetch(url,{headers})).json(),{available:true,enabled:false});
 await post(true);assert.equal(JSON.parse(await readFile(join(b,'data/auto-approve.json'),'utf8')).enabled,true);
});


test('exact model catalog and saved selections reach the next launch',async t=>{
 const {get,change,launch,ptyArgs,runtime}=await modelSettingsFixture(t,'project');
 const initial=await(await get()).json();
 assert.deepEqual(initial.catalog.slice(6).map((entry:{modelId:string})=>entry.modelId),[
  'claude-fable-5-2','claude-opus-5-5','claude-sonnet-5-5','claude-haiku-5-5',
  'gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-terra','gpt-6.1-sol','gpt-6-astra','gpt-6-sol','gpt-6-luna',
  'gpt-5.6-sol','gpt-5.6-terra','gpt-5.6-luna',
  'gemini-4-neon-high','gemini-4-neon-xhigh','gemini-4-neon-medium','gemini-4-neon-low',
  'gemini-4-carbon-medium','gemini-4-carbon-high','gemini-4-carbon-low',
  'gemini-4-argon-medium','gemini-4-argon-high','gemini-4-argon-low',
  'gemini-4-hydrogen-high','gemini-4-hydrogen-xhigh','gemini-4-hydrogen-medium','gemini-4-hydrogen-low',
  'gemini-pro-orchestrator-neon','gemini-pro-orchestrator','gemini-pro-orchestrator-argon',
  'gemini-3.8-flash-high','gemini-3.8-flash-medium','gemini-3.8-flash-low',
  'claude-opus-5-5-low','claude-opus-5-5-medium','claude-opus-5-5-high',
  'claude-sonnet-5-5-low','claude-sonnet-5-5-medium','claude-sonnet-5-5-high','gpt-oss-120b-medium',
 ]);
 for(const [deskId,agent,provider,model,args,effortArg] of [
  [0,'claude','claude-code','claude-opus-5-5',['--model','claude-opus-5-5','--effort','high'],'high'],
  [1,'codex','codex','gpt-6.2-sol',['-m','gpt-6.2-sol','-c','model_reasoning_effort=high'],'high'],
  [2,'antigravity','antigravity','gemini-4-neon-high',['--model','gemini-4-neon-high','--effort','high'],'high'],
 ] as const){
  const response=await change({kind:'agent',agent,model,effort:'high'});
  assert.equal(response.status,200);
  const updated=await response.json();
  assert.equal(updated.next[agent].modelArg,model);
  assert.equal(updated.next[agent].effortArg,effortArg);
  const terminal=await launch(provider,deskId);
  assert.equal(terminal.launchSettings?.modelArg,model);
  assert.deepEqual(withoutClaudeStatusLineSettings(ptyArgs[deskId]),[
   'existing-arg',...(agent==='claude'?['--session-id',runtime.snapshot().desks[deskId].claudeSessionId]:[]),...args,
  ]);
 }
});
