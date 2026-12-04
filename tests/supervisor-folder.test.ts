import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeManager } from '../backend/runtime.js';
import { createWorldServer } from '../backend/server.js';
import { WorldStore } from '../backend/store.js';
import { defaultDesks } from '../shared/workplace.js';
import { startWorld } from '../backend/lifecycle.js';
import { resolveSupervisorFolder } from '../backend/supervisor-folder.js';

async function folders(t:TestContext) {
  const root=await mkdtemp(join(tmpdir(),'aw-supervisor-folder-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const a=join(root,'a'),b=join(root,'b'),empty=join(root,'empty');
  await mkdir(empty);
  for(const [project,name] of [[a,'alpha'],[b,'beta']]) {
    const dir=join(project,'supervisor-poc');
    await mkdir(join(dir,name),{recursive:true});
    await writeFile(join(dir,name,'task.json'),JSON.stringify({title:name}));
    await writeFile(join(dir,'tasks.jsonl'),JSON.stringify({dir:name,at:'2026-11-16T00:00:00Z'})+'\n');
    await writeFile(join(dir,'dispatch.mjs'),`import {existsSync} from 'node:fs';import {join} from 'node:path';if(process.argv[2]==='verify'){const end=Date.now()+5000;while(!existsSync(join(process.cwd(),'release'))&&Date.now()<end)await new Promise(r=>setTimeout(r,10));}console.log(${JSON.stringify(name)});`);
  }
  return {root,a,b,empty};
}
async function serve(t:TestContext,root:string,bindings:string[],fixed?:string) {
  const layoutFile=join(root,'layout.json'),desks=defaultDesks();
  bindings.forEach((projectCwd,i)=>Object.assign(desks[i],{projectCwd,provider:'codex'}));
  await writeFile(layoutFile,JSON.stringify({desks}));
  const store=new WorldStore(),runtime=new RuntimeManager({layoutFile,providers:[]});
  await runtime.initialize();
  const server=createWorldServer({store,runtime,supervisorDir:fixed,supervisorRequestsFile:join(root,'requests.json'),dashboardActionsFile:join(root,'actions.jsonl')});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  await server.supervisorReady();
  t.after(async()=>{runtime.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const {token}=await (await fetch(base+'/api/bootstrap')).json();
  const get=async(path='/api/supervisor/tasks')=>await (await fetch(base+path,{headers:{'X-Agent-World-Token':token}})).json();
  return {server,runtime,base,get};
}
async function until(check:()=>boolean|Promise<boolean>) {
  for(let i=0;i<300;i++){if(await check())return;await delay(10);}
  assert.fail('Supervisor state did not settle');
}

test('fixed Supervisor ignores all desk folders',async t=>{
  const {root,a,b,empty}=await folders(t),{server,get,runtime}=await serve(t,root,[a,b],join(a,'supervisor-poc'));
  assert.equal(server.supervisorState().supervisorDir,join(a,'supervisor-poc'));
  const actions=server.supervisorActions;
  await runtime.changeDeskFolder({deskId:0,cwd:empty});await runtime.changeDeskFolder({deskId:1,cwd:empty});
  await server.supervisorReady();assert.equal(server.supervisorActions,actions);
  assert.deepEqual((await get()).tasks.map((task:any)=>task.dir),['alpha']);
});
for(const scenario of ['none','missing','one','same','different'] as const) {
  test(`desk Supervisor resolution: ${scenario}`,async t=>{
    const {root,a,b,empty}=await folders(t);
    const bindings={none:[],missing:[empty],one:[a],same:[a,a],different:[a,b]}[scenario];
    const {server,get}=await serve(t,root,bindings);
    const enabled=scenario==='one'||scenario==='same';
    await until(async()=>enabled?(await get()).enabled:(await get()).cause===(scenario==='different'?'PROJECT_FOLDER_AMBIGUOUS':'PROJECT_FOLDER_REQUIRED'));
    if(enabled){assert.equal(server.supervisorState().supervisorDir,await realpath(join(a,'supervisor-poc')));assert.deepEqual((await get()).tasks.map((task:any)=>task.dir),['alpha']);}
    else assert.deepEqual(await get(),{enabled:false,tasks:[],cause:scenario==='different'?'PROJECT_FOLDER_AMBIGUOUS':'PROJECT_FOLDER_REQUIRED'});
    assert.ok(server.supervisorRequests,'memo store exists independently of folder resolution');
    if(!enabled)assert.deepEqual(await get('/api/supervisor/requests'),{error:'Supervisor가 설정되지 않았어요.'});
  });
}
test('startup resolves persisted desks before startWorld returns and exposes live getters',async t=>{
  const {root,a,b}=await folders(t),layoutFile=join(root,'layout.json'),desks=defaultDesks();
  Object.assign(desks[0],{projectCwd:a,provider:'codex'});await writeFile(layoutFile,JSON.stringify({desks}));
  const world=await startWorld({port:0,providers:[],layoutFile,supervisorRequestsFile:join(root,'requests.json')});
  t.after(()=>world.close());
  assert.equal(world.supervisorState().supervisorDir,await realpath(join(a,'supervisor-poc')));
  const old=world.supervisorActions;
  await world.runtime.changeDeskFolder({deskId:0,cwd:b});
  await until(()=>world.supervisorActions!==old);
  assert.equal(world.supervisorActions,world.server.supervisorActions);
});
test('changeDeskFolder switches the feed and sends exactly one Supervisor SSE notification',async t=>{
  const {root,a,b}=await folders(t),{server,runtime,base,get}=await serve(t,root,[a]);
  await until(()=>server.supervisorState().enabled);
  const abort=new AbortController();t.after(()=>abort.abort());
  const stream=await fetch(base+'/api/events',{signal:abort.signal}),reader=stream.body!.getReader();
  let received='';const pumping=(async()=>{try{for(;;){const chunk=await reader.read();if(chunk.done)return;received+=new TextDecoder().decode(chunk.value);}}catch{}})();
  await until(()=>received.includes('data: '));
  await runtime.changeDeskFolder({deskId:0,cwd:b});
  await until(()=>received.includes('event: supervisor\n'));
  assert.deepEqual((await get()).tasks.map((task:any)=>task.dir),['beta']);
  await delay(100);assert.equal(received.match(/event: supervisor\n/g)?.length,1);
  abort.abort();await pumping;
});
test('running action remains readable until deferred folder switch finishes and closes old actions',async t=>{
  const {root,a,b}=await folders(t),{server,runtime,get}=await serve(t,root,[a]);
  await until(()=>server.supervisorState().enabled);
  const old=server.supervisorActions!;
  const reply=await old.submit({command:'verify',dir:'alpha',confirmed:true},'desktop-dialog');
  assert.equal(reply.status,202);const id=(reply.body as {actionId:string}).actionId;
  assert.equal(old.hasRunning(),true);
  await runtime.changeDeskFolder({deskId:0,cwd:b});await delay(100);
  assert.equal(server.supervisorActions,old);assert.equal((await get('/api/supervisor/actions/'+id)).state,'running');
  await writeFile(join(a,'release'),'yes');
  await until(()=>server.supervisorActions!==old);
  assert.equal(old.hasRunning(),false);assert.deepEqual(await get('/api/supervisor/actions/'+id),{error:'실행 기록이 없어요.'});
  assert.equal((await old.submit({command:'list'})).status,503);
  assert.deepEqual((await get()).tasks.map((task:any)=>task.dir),['beta']);
});
test('escaping Supervisor directory junction is rejected by realpath containment',async t=>{
  const {root,a,empty}=await folders(t);
  try{await symlink(join(a,'supervisor-poc'),join(empty,'supervisor-poc'),process.platform==='win32'?'junction':'dir');}
  catch(error){if(process.platform==='win32'&&['EPERM','EACCES'].includes((error as NodeJS.ErrnoException).code!)){t.skip('symlink creation unavailable');return;}throw error;}
  const {get}=await serve(t,root,[empty]);
  assert.deepEqual(await get(),{enabled:false,tasks:[],cause:'PROJECT_FOLDER_REQUIRED'});
});
test('escaping dispatch symlink is rejected even when Supervisor directory is inside project',async t=>{
  const {root,a,empty}=await folders(t);await mkdir(join(empty,'supervisor-poc'));
  try{await symlink(join(a,'supervisor-poc','dispatch.mjs'),join(empty,'supervisor-poc','dispatch.mjs'),'file');}
  catch(error){if(process.platform==='win32'&&['EPERM','EACCES'].includes((error as NodeJS.ErrnoException).code!)){t.skip('file symlinks unavailable; directory junction containment is covered separately');return;}throw error;}
  const {get}=await serve(t,root,[empty]);
  assert.deepEqual(await get(),{enabled:false,tasks:[],cause:'PROJECT_FOLDER_REQUIRED'});
});
test('dispatch must be a regular file; missing candidates do not compete with a valid folder',async t=>{
  const {a,empty}=await folders(t);
  await mkdir(join(empty,'supervisor-poc','dispatch.mjs'),{recursive:true});
  assert.deepEqual(await resolveSupervisorFolder([{projectCwd:empty}]),{enabled:false,cause:'PROJECT_FOLDER_REQUIRED'});
  const result=await resolveSupervisorFolder([{projectCwd:empty},{projectCwd:a}]);
  assert.equal(result.enabled,true);assert.equal(result.supervisorDir,await realpath(join(a,'supervisor-poc')));
});
test('coalesced runtime changes discard stale folder checks',async t=>{
  const {root,a,b}=await folders(t),{runtime,server,get}=await serve(t,root,[]);
  await server.supervisorReady();
  const snapshot=runtime.snapshot();let cwd=a,calls=0;
  t.mock.method(runtime,'snapshot',()=>{calls++;return {...snapshot,desks:snapshot.desks.map((desk,i)=>i===0?{...desk,projectCwd:cwd}:desk)};});
  runtime.events.emit('change');cwd=b;
  for(let i=0;i<20;i++)runtime.events.emit('change');
  await server.supervisorReady();
  assert.equal(calls,2,'concurrent changes should share one pending filesystem evaluation');
  assert.equal(server.supervisorState().supervisorDir,await realpath(join(b,'supervisor-poc')));
  assert.deepEqual((await get()).tasks.map((task:any)=>task.dir),['beta']);
});
test('memo store survives disabling and re-enabling Supervisor while HTTP stays disabled',async t=>{
  const {root,a,empty}=await folders(t),{runtime,server,get}=await serve(t,root,[a]);
  await server.supervisorReady();const requests=server.supervisorRequests!;
  const memo=await requests.add('keep this memo');
  await runtime.changeDeskFolder({deskId:0,cwd:empty});await server.supervisorReady();
  assert.deepEqual(await get('/api/supervisor/requests'),{error:'Supervisor가 설정되지 않았어요.'});
  await runtime.changeDeskFolder({deskId:0,cwd:a});await server.supervisorReady();
  assert.equal(server.supervisorRequests,requests);assert.deepEqual(await get('/api/supervisor/requests'),{requests:[memo]});
});
