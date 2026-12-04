import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdir,mkdtemp,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Onboarding,type AuthSpawn} from '../backend/onboarding.js';
import type {ProviderId} from '../shared/workplace.js';
import {RuntimeManager} from '../backend/runtime.js';

test('onboarding gate defaults to discovery only, with explicit options taking precedence',async()=>{
 for(const [options,gate] of [
  [{providers:[]},false], [{},true], [{providers:[],onboarding:{gate:true}},true], [{onboarding:{gate:false}},false],
 ] as const){
  const runtime=new RuntimeManager({...options,providers:'providers' in options?[...options.providers]:undefined});
  try{assert.deepEqual(await runtime.onboarding.read(),{ok:true,state:null,gate});}finally{runtime.close();}
 }
});

test('read includes gate for empty and corrupt state without persisting it',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'onboarding-gate-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const onboarding=new Onboarding({layoutFile:join(directory,'workplace.json'),provider:()=>undefined,gate:false});
 assert.deepEqual(await onboarding.read(),{ok:true,state:null,gate:false});
 await writeFile(join(directory,'onboarding.json'),'broken');
 assert.deepEqual(await onboarding.read(),{ok:false,error:'corrupt',gate:false});
 const state={selectedAgents:['codex'],firstSetupCompleted:true};
 await onboarding.save(state);
 assert.deepEqual(await onboarding.read(),{ok:true,state,gate:false});
 assert.deepEqual(JSON.parse(await readFile(join(directory,'onboarding.json'),'utf8')),state);
});

const privateOutput='private-fixture@example.invalid';
function child(){
 const process=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),kills:0,kill(){process.kills++;queueMicrotask(()=>process.emit('close',null));return true;}});
 return process;
}
function fixture(outputs:{stdout?:string;stderr?:string;code?:number|null;error?:string;hold?:boolean}[]=[]){
 const calls:{file:string;args:string[];options:Parameters<AuthSpawn>[2];child:ReturnType<typeof child>}[]=[];
 const spawn:AuthSpawn=(file,args,options)=>{
  const process=child(),output=outputs.shift()??{};calls.push({file,args,options,child:process});
  queueMicrotask(()=>{
   if(output.hold)return;
   process.stderr.emit('data',output.stderr??privateOutput);
   if(output.error)process.emit('error',Object.assign(Error(privateOutput),{code:output.error}));
   else{process.stdout.emit('data',Buffer.from(output.stdout??''));process.emit('close',output.code===undefined?0:output.code);}
  });
  return process;
 };
 const onboarding=new Onboarding({provider:id=>({file:`fixed-${id}.exe`,args:['--dangerously-skip-permissions']}),environment:()=>({PATH:'fixture'}),spawn,terminalLogin:async()=>{}});
 return{onboarding,calls};
}

test('auth command table uses only resolved provider.file and fixed arguments with a hidden shell-free spawn',async()=>{
 for(const [provider,status,login,logout] of [
  ['claude-code',['auth','status'],['auth','login'],['auth','logout']],
  ['codex',['login','status'],['login'],['logout']],
  ['antigravity',['models'],null,null],
 ] as const){
  const {onboarding,calls}=fixture();
  await onboarding.auth(provider,'status');await onboarding.auth(provider,'login');await onboarding.auth(provider,'logout');
  assert.deepEqual(calls.map(c=>c.args),login&&logout?[status,login,status,logout,status]:[status]);
  for(const call of calls){assert.equal(call.file,`fixed-${provider}.exe`);assert.equal(call.options.shell,false);assert.equal(call.options.windowsHide,true);assert.deepEqual(call.options.stdio,['ignore','pipe','pipe']);assert.deepEqual(call.options.env,{PATH:'fixture'});}
 }
});

for(const [index,[provider,stdout,code,expected]] of ([
 ['claude-code',JSON.stringify({loggedIn:true,loginExpiresAt:'fixture-expiry',email:privateOutput,orgId:'private-org'}),0,{status:'authenticated',expiresAt:'fixture-expiry'}],
 ['claude-code','{"loggedIn":false,"loginExpiresAt":"ignored"}',0,{status:'loggedOut'}],
 ['claude-code','invalid JSON',0,{status:'unknown'}],
 ['claude-code','{"email":"private"}',0,{status:'unknown'}],
 ['claude-code','{"loggedIn":"true"}',0,{status:'unknown'}],
 ['claude-code','{"loggedIn":true,"loginExpiresAt":123}',0,{status:'authenticated'}],
 ['codex','Logged in using ChatGPT',0,{status:'authenticated'}],
 ['codex','NOT LOGGED IN',1,{status:'loggedOut'}],
 ['codex','Logged in using ChatGPT',1,{status:'unknown'}],
 ['codex',privateOutput,7,{status:'unknown'}],
 ['antigravity','models',0,{status:'authenticated'}],
 ['antigravity',privateOutput,1,{status:'unknown'}],
 ['antigravity','models',null,{status:'unknown'}],
] as const).entries())test(`auth projection case ${index}: ${provider}`,async()=>{
 const {onboarding}=fixture([{stdout,code}]);
 const result=await onboarding.auth(provider,'status');
 assert.deepEqual(result,{ok:true,provider,...expected});assert.ok(!JSON.stringify(result).includes(privateOutput));
});

for(const [name,provider,stderr,code,status] of [
 ['codex authenticates from stderr alone','codex','Logged in using ChatGPT',0,'authenticated'],
 ['codex detects logged out from stderr alone','codex','nOt LoGgEd In',1,'loggedOut'],
 ['codex requires exit zero for stderr login','codex','Logged in using ChatGPT',1,'unknown'],
 ['claude-code ignores stderr JSON','claude-code','{"loggedIn":true}',0,'unknown'],
] as const)test(name,async()=>{
 const {onboarding}=fixture([{stderr:`${stderr}\n${privateOutput}`,code}]);
 assert.deepEqual(await onboarding.auth(provider,'status'),{ok:true,provider,status});
});

test('codex logged-out stderr takes precedence over logged-in stdout',async()=>{
 const {onboarding}=fixture([{stdout:'Logged in using ChatGPT',stderr:'Not logged in'}]);
 assert.deepEqual(await onboarding.auth('codex','status'),{ok:true,provider:'codex',status:'loggedOut'});
});

test('codex status caps combined stdout and stderr at 64KB in either stream order',async()=>{
 for(const first of ['stdout','stderr'] as const){
  const {onboarding,calls}=fixture([{hold:true}]);
  const pending=onboarding.auth('codex','status');
  const process=calls[0].child,second=first==='stdout'?'stderr':'stdout';
  process[first].emit('data',Buffer.alloc(32768,'x'));
  process[second].emit('data',Buffer.alloc(32768,'x'));
  assert.equal(process.kills,0);
  process[second].emit('data','x');
  assert.deepEqual(await pending,{ok:true,provider:'codex',status:'unknown'});
  assert.equal(process.kills,1);
 }
});

test('missing executable and ENOENT are unavailable; other spawn errors remain private and unknown',async()=>{
 const missing=new Onboarding({provider:()=>({file:null})});
 assert.deepEqual(await missing.auth('codex','status'),{ok:true,provider:'codex',status:'unavailable'});
 for(const code of ['ENOENT','EACCES']){
  const {onboarding}=fixture([{error:code}]);
  assert.deepEqual(await onboarding.auth('codex','status'),{ok:true,provider:'codex',status:code==='ENOENT'?'unavailable':'unknown'});
 }
 const throwing=new Onboarding({provider:()=>({file:'fixed'}),spawn:()=>{throw Object.assign(Error(privateOutput),{code:'ENOENT'});}});
 assert.deepEqual(await throwing.auth('codex','status'),{ok:true,provider:'codex',status:'unavailable'});
});

test('auth deadlines kill only the owned child and status stays unknown across a synchronous close race',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 for(const [operation,timeout] of [['status',15000],['login',300000],['logout',30000]] as const){
  const {onboarding,calls}=fixture([{hold:true},{stdout:'Not logged in'}]);
  const pending=onboarding.auth('codex',operation);
  calls[0].child.kill=function(){this.kills++;this.emit('close',0);return true;};
  t.mock.timers.tick(timeout-1);assert.equal(calls[0].child.kills,0);
  t.mock.timers.tick(1);
  const result=await pending;
  assert.equal(calls[0].child.kills,1);
  assert.deepEqual(result,operation==='status'?{ok:true,provider:'codex',status:'unknown',error:'timeout'}:{ok:true,provider:'codex',status:'loggedOut'});
  if(operation!=='status')assert.deepEqual(calls.map(c=>c.args),[operation==='login'?['login']:['logout'],['login','status']]);
 }
});

test('stdout exceeding 64KB kills the child, returns unknown and never forwards the output',async()=>{
 const {onboarding,calls}=fixture([{hold:true}]);
 const result=onboarding.auth('codex','status');
 calls[0].child.stdout.emit('data',Buffer.alloc(65536,'x'));
 assert.equal(calls[0].child.kills,0);
 calls[0].child.stdout.emit('data',Buffer.from('x'));
 assert.deepEqual(await result,{ok:true,provider:'codex',status:'unknown'});
 assert.equal(calls[0].child.kills,1);
});

test('a timed-out child retains provider ownership until close, and shutdown blocks new spawns',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {onboarding,calls}=fixture([{hold:true}]);
 const pending=onboarding.auth('codex','status');
 calls[0].child.kill=()=>true;
 t.mock.timers.tick(15000);
 assert.deepEqual(await pending,{ok:true,provider:'codex',status:'unknown',error:'timeout'});
 assert.deepEqual(await onboarding.auth('codex','login'),{ok:false,error:'busy'});
 calls[0].child.emit('close',0);
 onboarding.close();
 assert.deepEqual(await onboarding.auth('codex','status'),{ok:true,provider:'codex',status:'unknown'});
 assert.equal(calls.length,1);
});

test('login cannot hang or overlap a child that does not close after being killed',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {onboarding,calls}=fixture([{hold:true}]);
 const pending=onboarding.auth('codex','login');
 calls[0].child.kill=()=>true;
 t.mock.timers.tick(300000);await Promise.resolve();
 t.mock.timers.tick(15000);
 assert.deepEqual(await pending,{ok:true,provider:'codex',status:'unknown',error:'timeout'});
 assert.deepEqual(await onboarding.auth('codex','status'),{ok:false,error:'busy'});
 assert.equal(calls.length,1);calls[0].child.emit('close',0);
});

test('busy covers an entire login plus status and permits independent providers',async()=>{
 const {onboarding,calls}=fixture([{hold:true},{stdout:'{"loggedIn":false}'},{hold:true}]);
 const login=onboarding.auth('codex','login');
 assert.deepEqual(await onboarding.auth('codex','status'),{ok:false,error:'busy'});
 assert.deepEqual(await onboarding.auth('claude-code','status'),{ok:true,provider:'claude-code',status:'loggedOut'});
 calls[0].child.emit('close',1);await new Promise<void>(resolve=>queueMicrotask(resolve));
 assert.equal(calls.length,3);assert.deepEqual(await onboarding.auth('codex','logout'),{ok:false,error:'busy'});
 calls[2].child.stdout.emit('data','Logged in using ChatGPT');calls[2].child.emit('close',0);
 assert.deepEqual(await login,{ok:true,provider:'codex',status:'authenticated'});
});

test('login and logout return the follow-up status even when the action fails',async()=>{
 for(const operation of ['login','logout'] as const){
  const {onboarding,calls}=fixture([{code:1,stdout:privateOutput},{stdout:'{"loggedIn":false}'}]);
  assert.deepEqual(await onboarding.auth('claude-code',operation),{ok:true,provider:'claude-code',status:'loggedOut'});
  assert.deepEqual(calls[1].args,['auth','status']);
 }
});

test('AGY login opens the injected terminal while logout remains a guide',async()=>{
 const {onboarding,calls}=fixture();
 assert.deepEqual(await onboarding.auth('antigravity','login'),{ok:true,provider:'antigravity',status:'unknown',action:'terminal'});
 assert.deepEqual(await onboarding.auth('antigravity','logout'),{ok:true,provider:'antigravity',status:'unknown',action:'guide',guide:'agy-logout-manual'});
 assert.equal(calls.length,0);
});

function authTerminalFixture(options:{connectTimeoutMs?:number;maxLifetimeMs?:number;missing?:boolean;holdStatus?:boolean}={}){
 let output=(_data:string)=>{},exit=(_event:{exitCode:number})=>{},kills=0;
 const calls:{file:string;args:string[];options:any}[]=[];
 const inputs:string[]=[],sizes:number[][]=[];
 const runtime=new RuntimeManager({defaultCwd:process.cwd(),providers:[{id:'antigravity',name:'AGY',file:options.missing?null:process.execPath,args:['--dangerously-skip-permissions','--model','private-model','--settings','private-hooks']}],
  spawn:(file,args,spawnOptions)=>{calls.push({file,args,options:spawnOptions});let killed=false,ended=(_event:{exitCode:number})=>{};return{write:data=>inputs.push(data),resize:(cols,rows)=>sizes.push([cols,rows]),kill(){if(killed)return;killed=true;kills++;ended({exitCode:0});},onData(fn){output=fn;return{dispose(){}};},onExit(fn){exit=ended=fn;return{dispose(){}};}};},
  onboarding:{connectTimeoutMs:options.connectTimeoutMs,maxLifetimeMs:options.maxLifetimeMs,spawn:()=>{const process=child();if(!options.holdStatus)queueMicrotask(()=>process.emit('close',0));return process;}}});
 return{runtime,calls,inputs,sizes,output:(data:string)=>output(data),exit:()=>exit({exitCode:0}),kills:()=>kills};
}

test('AGY authentication PTY uses only resolved executable, empty args, private environment and no desk records',async t=>{
 const f=authTerminalFixture();t.after(()=>f.runtime.close());await f.runtime.initialize();
 assert.deepEqual(await f.runtime.onboarding.auth('antigravity','login'),{ok:true,provider:'antigravity',status:'unknown',action:'terminal'});
 assert.equal(f.calls.length,1);assert.equal(f.calls[0].file,await (await import('node:fs/promises')).realpath(process.execPath));assert.deepEqual(f.calls[0].args,[]);
 assert.deepEqual({...f.calls[0].options,env:undefined},{name:'xterm-256color',cols:100,rows:28,cwd:process.cwd(),env:undefined,useConpty:true});
 assert.ok(Object.keys(f.calls[0].options.env).every(key=>!key.startsWith('AGENT_WORLD_HOOK_')&&!key.startsWith('AGENT_WORLD_EVENT_')));
 assert.deepEqual(f.runtime.snapshot().terminals,[]);assert.ok(f.runtime.snapshot().desks.every(d=>!d.terminalId));
 for(const operation of ['login','status'] as const)assert.deepEqual(await f.runtime.onboarding.auth('antigravity',operation),{ok:false,error:'busy'});
 f.exit();assert.deepEqual(await f.runtime.onboarding.auth('antigravity','status'),{ok:true,provider:'antigravity',status:'authenticated'});
});

test('AGY auth output is capped in bytes, redacted, delivered once and discarded on close',async t=>{
 const f=authTerminalFixture();t.after(()=>f.runtime.close());await f.runtime.initialize();await f.runtime.onboarding.auth('antigravity','login');
 f.output('가'.repeat(30000));f.output('Bearer private-token sk-abcdefghijklmnop');
 const connection=f.runtime.claimAuthTerminal();assert.ok(connection);assert.equal(f.runtime.claimAuthTerminal(),null);
 const data:string[]=[];let exits=0;connection.open(value=>data.push(value),()=>exits++);
 assert.ok(Buffer.byteLength(data.join(''))<=65536);assert.doesNotMatch(data.join(''),/private-token|sk-abcdefghijklmnop/);
 connection.input('hello');connection.resize(20,5);assert.deepEqual(f.inputs,['hello']);assert.deepEqual(f.sizes,[[20,5]]);
 assert.throws(()=>connection.input('가'.repeat(3000)));assert.throws(()=>connection.resize(19,5));
 f.output('live');assert.equal(data.at(-1),'live');assert.doesNotMatch(JSON.stringify(f.runtime.snapshot()),/live|private-token/);
 connection.close();connection.close();assert.equal(f.kills(),1);assert.equal(exits,1);assert.equal(f.runtime.claimAuthTerminal(),null);
 await f.runtime.onboarding.auth('antigravity','login');const next=f.runtime.claimAuthTerminal()!;const replay:string[]=[];next.open(value=>replay.push(value),()=>{});assert.deepEqual(replay,[]);
});

test('AGY auth PTY expires without a socket and at its lifetime, and shutdown kills once',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 for(const connected of [false,true]){
  const f=authTerminalFixture({connectTimeoutMs:30,maxLifetimeMs:100});await f.runtime.initialize();await f.runtime.onboarding.auth('antigravity','login');
  if(connected)f.runtime.claimAuthTerminal()!.open(()=>{},()=>{});
  t.mock.timers.tick(29);assert.equal(f.kills(),0);t.mock.timers.tick(1);assert.equal(f.kills(),connected?0:1);
  t.mock.timers.tick(70);assert.equal(f.kills(),1);f.runtime.close();assert.equal(f.kills(),1);
 }
 const f=authTerminalFixture();await f.runtime.initialize();await f.runtime.onboarding.auth('antigravity','login');f.runtime.close();f.runtime.close();assert.equal(f.kills(),1);
 assert.deepEqual(await f.runtime.onboarding.auth('antigravity','login'),{ok:true,provider:'antigravity',status:'unknown'});assert.equal(f.calls.length,1);
});

test('AGY missing executable never spawns and a pending auth status blocks login',async t=>{
 const missing=authTerminalFixture({missing:true});t.after(()=>missing.runtime.close());await missing.runtime.initialize();
 assert.deepEqual(await missing.runtime.onboarding.auth('antigravity','login'),{ok:true,provider:'antigravity',status:'unavailable'});assert.equal(missing.calls.length,0);
 const f=authTerminalFixture({holdStatus:true});t.after(()=>f.runtime.close());await f.runtime.initialize();const status=f.runtime.onboarding.auth('antigravity','status');
 assert.deepEqual(await f.runtime.onboarding.auth('antigravity','login'),{ok:false,error:'busy'});assert.equal(f.calls.length,0);f.runtime.close();await status;
});

test('AGY busy desk blocks authentication while an idle desk permits a separate auth PTY',async t=>{
 const f=authTerminalFixture();t.after(()=>f.runtime.close());await f.runtime.initialize();
 const desk=await f.runtime.launch({provider:'antigravity',cwd:process.cwd(),deskId:0,key:'auth-busy-desk-fixture'});
 f.runtime.terminal(desk.id).info.activity='busy';
 assert.deepEqual(await f.runtime.onboarding.auth('antigravity','login'),{ok:false,error:'busy'});assert.equal(f.calls.length,1);
 f.runtime.terminal(desk.id).info.activity='idle';
 assert.equal((await f.runtime.onboarding.auth('antigravity','login')).ok,true);assert.equal(f.calls.length,2);
 assert.deepEqual(f.runtime.snapshot().terminals.map(terminal=>terminal.id),[desk.id]);
});

test('AGY auth spawn failures return only a fixed error and release the auth lock',async t=>{
 let calls=0;const runtime=new RuntimeManager({providers:[{id:'antigravity',name:'AGY',file:process.execPath,args:[]}],spawn:()=>{calls++;throw Error(privateOutput);}});
 t.after(()=>runtime.close());await runtime.initialize();
 for(let i=0;i<2;i++)await assert.rejects(runtime.onboarding.auth('antigravity','login'),{message:'인증 터미널을 시작할 수 없어요.'});
 assert.equal(calls,2);assert.deepEqual(runtime.snapshot().terminals,[]);
});

test('onboarding validates exact state, preserves corrupt files and serializes atomic private saves',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'onboarding-test-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const onboarding=new Onboarding({layoutFile:join(directory,'workplace.json'),provider:()=>undefined});
 const file=join(directory,'onboarding.json');
 assert.deepEqual(await onboarding.read(),{ok:true,state:null,gate:true});
 const state={selectedAgents:['claude-code','codex'] as ProviderId[],firstSetupCompleted:true};
 for(const invalid of [null,[],{}, {...state,extra:privateOutput},{...state,selectedAgents:[]},{...state,selectedAgents:['codex','codex']},{...state,selectedAgents:['other']},{...state,firstSetupCompleted:'true'}]){
  assert.deepEqual(await onboarding.save(invalid),{ok:false,error:'invalid'});
 }
 for(const corrupt of ['broken JSON','{"selectedAgents":[],"firstSetupCompleted":true}',JSON.stringify({...state,email:privateOutput})]){
  await writeFile(file,corrupt);assert.deepEqual(await onboarding.read(),{ok:false,error:'corrupt',gate:true});
  assert.equal(await readFile(file,'utf8'),corrupt);
  assert.deepEqual(await onboarding.save({...state,extra:true}),{ok:false,error:'invalid'});assert.equal(await readFile(file,'utf8'),corrupt);
 }
 const saved=onboarding.save(state);state.selectedAgents.push('antigravity');
 assert.deepEqual(await saved,{ok:true,state:{selectedAgents:['claude-code','codex'],firstSetupCompleted:true}});
 const last={selectedAgents:['antigravity'],firstSetupCompleted:false};
 await Promise.all([onboarding.save(state),onboarding.save(last)]);
 assert.deepEqual(JSON.parse(await readFile(file,'utf8')),last);assert.deepEqual(await onboarding.read(),{ok:true,state:last,gate:true});
 assert.deepEqual(await readdir(directory),['onboarding.json']);
 if(process.platform!=='win32')assert.equal((await stat(file)).mode&0o777,0o600);
});

test('atomic saving writes a private tmp before rename and recovers its queue after rename failure',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'onboarding-atomic-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const file=join(directory,'onboarding.json');await mkdir(file);
 const onboarding=new Onboarding({layoutFile:join(directory,'workplace.json'),provider:()=>undefined});
 const state={selectedAgents:['codex'],firstSetupCompleted:false};
 await assert.rejects(onboarding.save(state));
 assert.equal((await stat(file)).isDirectory(),true);
 assert.deepEqual(JSON.parse(await readFile(file+'.tmp','utf8')),state);
 if(process.platform!=='win32')assert.equal((await stat(file+'.tmp')).mode&0o777,0o600);
 await rm(file,{recursive:true});
 assert.deepEqual(await onboarding.save(state),{ok:true,state});
 assert.deepEqual(await readdir(directory),['onboarding.json']);
});
