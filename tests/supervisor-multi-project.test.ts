import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath,appendFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as delay,setImmediate as nextTurn} from 'node:timers/promises';
import {RuntimeManager} from '../backend/runtime.js';
import {createWorldServer} from '../backend/server.js';
import {WorldStore} from '../backend/store.js';
import {SupervisorFeed} from '../backend/supervisor-feed.js';
import {SupervisorActions} from '../backend/supervisor-actions.js';
import {defaultDesks, type Project} from '../shared/workplace.js';

const A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
async function fixture(t:TestContext,legacy=false,fixed=false){
  const root=await mkdtemp(join(tmpdir(),'aw-multi-supervisor-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const projects:Project[]=[];
  for(const [id,name] of [[A,'alpha'],[B,'beta']]){
    const rootCwd=join(root,name),dir=join(rootCwd,'supervisor-poc');
    await mkdir(join(dir,name,'run'),{recursive:true});
    await writeFile(join(dir,'dispatch.mjs'),`import {existsSync} from 'node:fs';import {join} from 'node:path';if(process.argv[2]==='verify'){const end=Date.now()+5000;while(!existsSync(join(process.cwd(),'release'))&&Date.now()<end)await new Promise(r=>setTimeout(r,10));}console.log('${name}');`);
    await writeFile(join(dir,name,'task.json'),JSON.stringify({title:name,prompt:'RISK: high — test'}));
    await writeFile(join(rootCwd,'file.txt'),name);
    await writeFile(join(dir,name,'run','summary.json'),JSON.stringify({changedFiles:['file.txt'],fileHashes:{'file.txt':createHash('sha256').update(name).digest('hex')},checks:[],qa:{verdict:'PASS'}}));
    await writeFile(join(dir,'tasks.jsonl'),[{action:'new',task:1,dir:name,status:'REVIEW_PENDING'},{action:'review',task:1,dir:name,critical:0,important:0}].map(x=>JSON.stringify(x)).join('\n')+'\n');
    projects.push({id,name,rootCwd});
  }
  const desks=defaultDesks();
  if(legacy)Object.assign(desks[0],{projectCwd:projects[0].rootCwd,provider:'codex'});
  const layoutFile=join(root,'layout.json');
  await writeFile(layoutFile,JSON.stringify({version:2,projects,desks}));
  const runtime=new RuntimeManager({layoutFile,providers:[]});await runtime.initialize();
  let snapshot=runtime.snapshot();
  t.mock.method(runtime,'snapshot',()=>structuredClone(snapshot));
  const store=new WorldStore();
  const server=createWorldServer({store,runtime,supervisorDir:fixed?join(projects[0].rootCwd,'supervisor-poc'):undefined,projectRoot:projects[0].rootCwd,supervisorRequestsFile:join(root,'requests.json'),dashboardActionsFile:join(root,'actions.jsonl')});
  await server.supervisorReady();await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{runtime.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,{token}=await (await fetch(base+'/api/bootstrap')).json();
  const request=(path:string,id?:string,method='GET',body?:unknown)=>fetch(base+path+(id===undefined?'':'?projectId='+encodeURIComponent(id)),{method,headers:{'X-Agent-World-Token':token,'Content-Type':'application/json',Origin:base},body:body===undefined?undefined:JSON.stringify(body)});
  const change=async(next:typeof snapshot)=>{snapshot=next;runtime.events.emit('change');await server.supervisorReady();};
  return {root,projects,runtime,server,store,base,request,change,snapshot};
}

test('project workers are isolated, private and omitted for disabled projects',async t=>{
  const f=await fixture(t),dir=join(f.projects[0].rootCwd,'supervisor-poc');
  const taskDir=join(dir,'alpha'),at='2026-11-30T00:00:00.000Z',session='PRIVATE-WORKER-SESSION';
  await mkdir(join(dir,'locks'));
  await writeFile(join(dir,'locks','codex.json'),JSON.stringify({pid:process.pid,task:1,dir:taskDir,agent:'codex',at}));
  await writeFile(join(taskDir,'run','events.jsonl'),JSON.stringify({event:'agent_started',agent:'codex',task_id:1,timestamp:at,session_id:session}));
  const read=async()=>{
    const response=await f.request('/api/supervisor/projects');assert.equal(response.status,200);
    const data=await response.json(),text=JSON.stringify(data);
    for(const value of [f.root,taskDir,session])assert.equal(text.includes(JSON.stringify(value).slice(1,-1)),false);
    for(const project of data){
      assert.equal(Object.hasOwn(project,'pid'),false);
      for(const worker of project.workers??[]){
        assert.deepEqual(Object.keys(worker).sort(),['agent','state']);
        assert.equal(Object.values(worker).includes(process.pid),false);
      }
    }
    return data;
  };
  let data=await read();
  assert.deepEqual(data.find((x:any)=>x.projectId===A).workers,[{agent:'codex',state:'working'}]);
  assert.deepEqual(data.find((x:any)=>x.projectId===B).workers,[]);
  const bDir=join(f.projects[1].rootCwd,'supervisor-poc');await mkdir(join(bDir,'locks'));
  await writeFile(join(bDir,'locks','agy.json'),'broken');
  data=await read();assert.equal(data.find((x:any)=>x.projectId===B).workers,null);
  assert.deepEqual(data.find((x:any)=>x.projectId===A).workers,[{agent:'codex',state:'working'}]);
  await mkdir(join(f.root,'empty'));
  await f.change({...f.snapshot,projects:[f.projects[0],{...f.projects[1],rootCwd:join(f.root,'empty')}]});
  data=await read();assert.equal(Object.hasOwn(data.find((x:any)=>x.projectId===B),'workers'),false);
});

test('project tasks, summaries, compatibility fallback and invalid scope guards',async t=>{
  const f=await fixture(t);
  for(const [id,name] of [[A,'alpha'],[B,'beta']])assert.deepEqual((await (await f.request('/api/supervisor/tasks',id)).json()).tasks.map((x:any)=>x.dir),[name]);
  const summaries=await (await f.request('/api/supervisor/projects')).json();
  assert.deepEqual(summaries.map((x:any)=>({projectId:x.projectId,name:x.name,enabled:x.enabled,pendingApprovals:x.pendingApprovals,pendingChoices:x.pendingChoices})),[{projectId:A,name:'alpha',enabled:true,pendingApprovals:1,pendingChoices:0},{projectId:B,name:'beta',enabled:true,pendingApprovals:1,pendingChoices:0}]);
  assert.ok(!JSON.stringify(summaries).includes(f.root));
  assert.deepEqual(await (await f.request('/api/supervisor/tasks')).json(),{enabled:false,tasks:[],cause:'PROJECT_FOLDER_AMBIGUOUS'});
  for(const path of ['/api/supervisor/actions','/api/supervisor/requests','/api/supervisor/user-approval/verify','/api/supervisor/user-choice/verify'])assert.equal((await f.request(path,undefined,'POST',{})).status,409);
  let fingerprints=0,submissions=0,reads=0;
  t.mock.method(SupervisorFeed.prototype,'fingerprints',async()=>{fingerprints++;return new Map();});
  const list=SupervisorFeed.prototype.list;
  t.mock.method(SupervisorFeed.prototype,'list',function(this:SupervisorFeed){reads++;return list.call(this);});
  t.mock.method(SupervisorActions.prototype,'submit',async()=>{submissions++;throw Error('invalid scope reached execution');});
  for(const [id,status] of [['bad',400],['../alpha',400],[A+'\n',400],['cccccccc-cccc-4ccc-8ccc-cccccccccccc',404]] as const){
    for(const path of ['/api/supervisor/tasks','/api/supervisor/approvals','/api/supervisor/actions','/api/supervisor/projects','/api/events'])assert.equal((await f.request(path,id)).status,status);
    assert.equal((await f.request('/api/supervisor/actions',id,'POST',{command:'list'})).status,status);
  }
  assert.equal(fingerprints,0);assert.equal(submissions,0);assert.equal(reads,0);
  await f.change({...f.snapshot,projects:[f.projects[0]]});
  assert.deepEqual((await (await f.request('/api/supervisor/tasks')).json()).tasks.map((x:any)=>x.dir),['alpha']);
});

test('legacy null scope wins, and a fixed folder shares actions and decisions with its project',async t=>{
  const f=await fixture(t,true,true),a=f.server.supervisorFor(A)!,legacy=f.server.supervisorFor(null)!;
  assert.equal(a.actions,legacy.actions);assert.equal(a.userApproval,legacy.userApproval);assert.equal(a.userChoice,legacy.userChoice);
  assert.equal(f.server.supervisorActions,legacy.actions);
  assert.deepEqual((await (await f.request('/api/supervisor/tasks')).json()).tasks.map((x:any)=>x.dir),['alpha']);
  assert.equal((await (await f.request('/api/supervisor/projects')).json()).length,3);
});

test('approval records and verification never cross project slots with equal task numbers',async t=>{
  const f=await fixture(t),a=f.server.supervisorFor(A)!,b=f.server.supervisorFor(B)!;
  assert.equal(Object.hasOwn((await a.userApproval.pending())[0],'projectId'),false);
  const itemsA=await (await f.request('/api/supervisor/approvals',A)).json();assert.equal(itemsA.items[0].projectId,A);
  assert.deepEqual(await b.userApproval.approve([1],'button'),[{task:1,ok:true}]);
  await assert.rejects(readFile(join(f.projects[0].rootCwd,'data','user-approvals.jsonl')),{code:'ENOENT'});
  const input={task:1,dir:'beta',hashDigest:createHash('sha256').update(JSON.stringify({'file.txt':createHash('sha256').update('beta').digest('hex')})).digest('hex')};
  assert.equal((await (await f.request('/api/supervisor/user-approval/verify',B,'POST',input)).json()).ok,true);
  assert.equal((await (await f.request('/api/supervisor/user-approval/verify',A,'POST',input)).json()).ok,false);
  await a.userApproval.pending();
  await f.change({...f.snapshot,projects:[{...f.projects[0],rootCwd:f.projects[1].rootCwd},f.projects[1]]});
  assert.equal((await a.userApproval.approve([1],'button'))[0].ok,false);
});

test('a retained legacy approval object follows compatibility without approving a stale project list',async t=>{
  const f=await fixture(t),retained=f.server.userApproval;
  await f.change({...f.snapshot,projects:[f.projects[0]]});
  assert.equal((await retained.pending())[0].dir,'alpha');
  assert.deepEqual(await (await f.request('/api/supervisor/approvals')).json(),{items:await retained.pending()});
  await f.change({...f.snapshot,projects:[f.projects[1]]});
  assert.equal((await retained.approve([1],'button'))[0].ok,false);
  await assert.rejects(readFile(join(f.projects[1].rootCwd,'data','user-approvals.jsonl')),{code:'ENOENT'});
  assert.equal((await retained.pending())[0].dir,'beta');
  assert.deepEqual(await retained.approve([1],'button'),[{task:1,ok:true}]);
  assert.equal((await f.server.supervisorFor(B)!.userApproval.pending()).length,0);
});

test('requests and automatic approval settings are isolated; null scope keeps its original file',async t=>{
  const f=await fixture(t,true),a=f.server.supervisorFor(A)!,b=f.server.supervisorFor(B)!;
  await a.requests!.add('only A');await b.requests!.add('only B');await f.server.supervisorFor(null)!.requests!.add('legacy');
  for(const [id,text] of [[A,'only A'],[B,'only B']])assert.equal(JSON.parse(await readFile(join(f.root,'projects',id,'requests.json'),'utf8')).requests[0].text,text);
  assert.equal(JSON.parse(await readFile(join(f.root,'requests.json'),'utf8')).requests[0].text,'legacy');
  assert.equal((await f.request('/api/workplace/auto-approve',A,'POST',{enabled:true})).status,200);
  assert.equal((await (await f.request('/api/workplace/auto-approve',B)).json()).enabled,false);
  assert.equal((await (await f.request('/api/workplace/auto-approve',A)).json()).enabled,true);
});

test('missing Supervisor is disabled without affecting installed projects',async t=>{
  const f=await fixture(t);await mkdir(join(f.root,'empty'));
  await f.change({...f.snapshot,projects:[f.projects[0],{...f.projects[1],rootCwd:join(f.root,'empty')}]});
  assert.deepEqual(await (await f.request('/api/supervisor/tasks',B)).json(),{enabled:false,tasks:[],cause:'PROJECT_FOLDER_REQUIRED'});
  assert.equal((await (await f.request('/api/supervisor/tasks',A)).json()).enabled,true);
});

async function until(check:()=>boolean|Promise<boolean>){
  for(let i=0;i<300;i++){if(await check())return;await delay(10);}
  assert.fail('Supervisor did not settle');
}
async function addChoice(project:Project){
  const dir=join(project.rootCwd,'supervisor-poc','pick');
  await mkdir(join(dir,'run'),{recursive:true});
  await writeFile(join(dir,'task.json'),JSON.stringify({id:2,kind:'choice',agent:'claude',title:project.name,options:['Left','Right']}));
  await writeFile(join(dir,'run','summary.json'),JSON.stringify({task:2,kind:'choice',status:'CHOICE_PENDING'}));
  await appendFile(join(project.rootCwd,'supervisor-poc','tasks.jsonl'),JSON.stringify({task:2,dir:'pick',status:'CHOICE_PENDING',action:'choice-asked'})+'\n');
}

test('equal choice numbers cannot write or verify a choice in another project',async t=>{
  const f=await fixture(t);await Promise.all(f.projects.map(addChoice));
  const a=f.server.supervisorFor(A)!,b=f.server.supervisorFor(B)!;
  const [itemA]=await a.userChoice.pending(),[itemB]=await b.userChoice.pending();
  assert.equal(Object.hasOwn(itemA,'projectId'),false);assert.equal(Object.hasOwn(itemB,'projectId'),false);
  for(const [id,item] of [[A,itemA],[B,itemB]] as const)assert.deepEqual(await (await f.request('/api/supervisor/choices',id)).json(),{items:[{...item,projectId:id}]});
  assert.deepEqual(await b.userChoice.choose(2,1,()=>{},itemA.optionsDigest),{ok:false,reason:'QUESTION_CHANGED'});
  assert.deepEqual(await b.userChoice.choose(2,1,()=>{},itemB.optionsDigest),{ok:true});
  await assert.rejects(readFile(join(f.projects[0].rootCwd,'data','user-choices.jsonl')),{code:'ENOENT'});
  assert.equal((await a.userChoice.verify({task:2,dir:'pick',optionsDigest:itemB.optionsDigest})).ok,false);
  assert.equal((await b.userChoice.verify({task:2,dir:'pick',optionsDigest:itemB.optionsDigest})).ok,true);
  await f.change({...f.snapshot,projects:[f.projects[0]]});
  assert.deepEqual(await (await f.request('/api/supervisor/choices')).json(),{items:[itemA]});
});

test('root replacement during approval validation fails closed before writing its record',async t=>{
  const f=await fixture(t),a=f.server.supervisorFor(A)!;
  let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(r=>entered=r),wait=new Promise<void>(r=>release=r);
  const original=SupervisorFeed.prototype.approvalCandidates;
  t.mock.method(SupervisorFeed.prototype,'approvalCandidates',async function(this:SupervisorFeed){
    const items=await original.call(this);entered();await wait;return items;
  });
  const approving=a.userApproval.approve([1],'button');await started;
  try{await f.change({...f.snapshot,projects:[{...f.projects[0],rootCwd:f.projects[1].rootCwd},f.projects[1]]});}finally{release();}
  assert.equal((await approving)[0].ok,false);
  await assert.rejects(readFile(join(f.projects[0].rootCwd,'data','user-approvals.jsonl')),{code:'ENOENT'});
  await assert.rejects(readFile(join(f.projects[1].rootCwd,'data','user-approvals.jsonl')),{code:'ENOENT'});
});

test('running commands defer only their own slot replacement and deletion until idle',async t=>{
  const f=await fixture(t),a=f.server.supervisorFor(A)!,b=f.server.supervisorFor(B)!;
  const reply=await a.actions!.submit({command:'verify',dir:'alpha',confirmed:true},'desktop-dialog');
  assert.equal(reply.status,202);assert.equal(a.actions!.hasRunning(),true);
  await f.change({...f.snapshot,projects:[f.projects[1]]});
  assert.equal(f.server.supervisorFor(A),null);
  assert.equal(a.actions!.hasRunning(),true);assert.equal(f.server.supervisorFor(B)!.actions,b.actions);
  await writeFile(join(f.projects[0].rootCwd,'release'),'yes');
  await until(()=>!a.actions!.hasRunning());await f.server.supervisorReady();
  assert.equal((await a.actions!.submit({command:'list'})).status,503);
  assert.equal((await (await f.request('/api/supervisor/tasks',B)).json()).enabled,true);
  assert.match(await readFile(join(f.root,'projects',A,'actions.jsonl'),'utf8'),/verify/);
  await assert.rejects(readFile(join(f.root,'projects',B,'actions.jsonl')),{code:'ENOENT'});
});

test('root replacement waits for that slot command and then reuses the destination folder instances',async t=>{
  const f=await fixture(t),a=f.server.supervisorFor(A)!,b=f.server.supervisorFor(B)!;
  assert.equal((await a.actions!.submit({command:'verify',dir:'alpha',confirmed:true},'desktop-dialog')).status,202);
  await f.change({...f.snapshot,projects:[{...f.projects[0],rootCwd:f.projects[1].rootCwd},f.projects[1]]});
  assert.equal(f.server.supervisorFor(A)!.actions,a.actions);assert.equal(f.server.supervisorFor(B)!.actions,b.actions);
  await writeFile(join(f.projects[0].rootCwd,'release'),'yes');
  await until(()=>f.server.supervisorFor(A)!.actions===b.actions);
  assert.equal((await a.actions!.submit({command:'list'})).status,503);
  const switched=f.server.supervisorFor(A)!;
  assert.equal(switched.userApproval,b.userApproval);assert.equal(switched.userChoice,b.userChoice);
  assert.deepEqual((await (await f.request('/api/supervisor/tasks',A)).json()).tasks.map((x:any)=>x.dir),['beta']);
});

test('choice verification rejects a root change while it reads the listed candidate',async t=>{
  const f=await fixture(t);await Promise.all(f.projects.map(addChoice));
  const a=f.server.supervisorFor(A)!,[item]=await a.userChoice.pending();
  assert.deepEqual(await a.userChoice.choose(2,1),{ok:true});
  let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(r=>entered=r),wait=new Promise<void>(r=>release=r);
  const original=SupervisorFeed.prototype.choiceCandidates;
  t.mock.method(SupervisorFeed.prototype,'choiceCandidates',async function(this:SupervisorFeed){const items=await original.call(this);entered();await wait;return items;});
  const verifying=a.userChoice.verify({task:2,dir:'pick',optionsDigest:item.optionsDigest});await started;
  try{await f.change({...f.snapshot,projects:[{...f.projects[0],rootCwd:f.projects[1].rootCwd},f.projects[1]]});}finally{release();}
  assert.deepEqual(await verifying,{ok:false,reason:'PROJECT_CHANGED'});
});

test('pending decisions and header chat bindings use their exact project scope',async t=>{
  const f=await fixture(t);
  await writeFile(join(f.projects[0].rootCwd,'supervisor-poc','tasks.jsonl'),'');
  const pending=(f.runtime as unknown as {pendingDecisions:(id:string|null)=>Promise<boolean>}).pendingDecisions;
  assert.equal(await pending(A),false);assert.equal(await pending(B),true);assert.equal(await pending(null),false);
  const bindings=new Map<number,()=>Promise<string|undefined>>();
  t.mock.method(f.runtime,'chat',(id:number)=>({setSupervisorDir:(callback:()=>Promise<string|undefined>)=>bindings.set(id,callback)}) as unknown as ReturnType<RuntimeManager['chat']>);
  const desks=f.snapshot.desks.map((desk,i)=>i<2?{...desk,header:true,terminalId:'header-'+i,projectId:i===0?A:B}:desk);
  await f.change({...f.snapshot,desks});
  assert.equal(bindings.size,2);
  for(const [i,project] of f.projects.entries())assert.equal(await bindings.get(i)!(),await realpath(join(project.rootCwd,'supervisor-poc')));
});

test('SSE polls only subscribed folders and sends only matching project frames', {timeout:12000},async t=>{
  const f=await fixture(t,true),original=SupervisorFeed.prototype.fingerprints;
  assert.equal(f.server.supervisorFor(null)!.state.enabled,true,'legacy desk binding must survive layout recovery');
  assert.equal(f.server.supervisorFor(null)!.actions,f.server.supervisorFor(A)!.actions,'legacy SSE and project A must share the same folder');
  t.mock.timers.enable({apis:['setInterval']});
  const calls=new Map<string,number>(),completed=new Map<string,number>();
  const aDir=await realpath(join(f.projects[0].rootCwd,'supervisor-poc')),bDir=await realpath(join(f.projects[1].rootCwd,'supervisor-poc'));
  let releaseBaseline!:()=>void;
  const baselineGate=new Promise<void>(r=>releaseBaseline=r);
  t.mock.method(SupervisorFeed.prototype,'fingerprints',async function(this:SupervisorFeed){
    const folder=(this as unknown as {folder:string}).folder,count=(calls.get(folder)??0)+1;
    calls.set(folder,count);
    const fingerprints=await original.call(this);
    if(folder===aDir&&count===1)await baselineGate;
    completed.set(folder,count);return fingerprints;
  });
  const settled=async(folder:string,count:number)=>{
    await until(()=>completed.get(folder)===count);
    await nextTurn(); // Let pollSupervisor install the returned baseline before changing files or ticking again.
  };
  const streams:{abort:AbortController;pumping:Promise<void>}[]=[];
  const open=async(id?:string)=>{
    const abort=new AbortController();t.after(()=>abort.abort());
    const response=await fetch(f.base+'/api/events'+(id?'?projectId='+id:''),{signal:abort.signal});
    const reader=response.body!.getReader();let data='';
    const pumping=(async()=>{try{for(;;){const chunk=await reader.read();if(chunk.done)return;data+=new TextDecoder().decode(chunk.value);}}catch{}})();
    streams.push({abort,pumping});
    return {abort,pumping,data:()=>data};
  };
  try{
    const a=await open(A),legacy=await open();await until(()=>calls.has(aDir));
    assert.equal(calls.get(aDir),1,'same folder aliases share one in-flight baseline poll');assert.equal(calls.has(bDir),false);
    // Starting a read is not baseline completion; an early append would become part of that baseline.
    releaseBaseline();await settled(aDir,1);
    await appendFile(join(aDir,'tasks.jsonl'),JSON.stringify({dir:'alpha',task:1,action:'closed'})+'\n');
    t.mock.timers.tick(2000);await settled(aDir,2);
    await until(()=>a.data().includes('event: supervisor\n')&&legacy.data().includes('event: supervisor\n'));
    const frame=(data:string)=>JSON.parse(data.split('event: supervisor\ndata: ')[1].split('\n\n')[0]);
    assert.equal(frame(a.data()).projectId,A);assert.equal(frame(legacy.data()).projectId,null);
    assert.equal(calls.has(bDir),false);
    const b=await open(B);await settled(bDir,1);
    const beforeA=a.data().match(/event: supervisor/g)?.length??0;
    await appendFile(join(bDir,'tasks.jsonl'),JSON.stringify({dir:'beta',task:1,action:'closed'})+'\n');
    t.mock.timers.tick(2000);await Promise.all([settled(aDir,3),settled(bDir,2)]);
    await until(()=>b.data().includes('event: supervisor\n'));
    assert.equal(frame(b.data()).projectId,B);assert.equal(a.data().match(/event: supervisor/g)?.length??0,beforeA);
    legacy.abort.abort();await legacy.pumping;
    await until(()=>f.store.changes.listenerCount('change')===2);
    await f.change({...f.snapshot,projects:[f.projects[1]]});
    const aCalls=calls.get(aDir),bCalls=calls.get(bDir)!;
    t.mock.timers.tick(2000);await settled(bDir,bCalls+1);
    assert.equal(calls.get(aDir),aCalls,'deleting the last subscribed alias stops its folder poll');assert.equal(calls.get(bDir),bCalls+1);
  }finally{
    try{
      releaseBaseline();for(const stream of streams)stream.abort.abort();
      await Promise.all(streams.map(stream=>stream.pumping));
      await until(()=>f.store.changes.listenerCount('change')===0);
    }finally{t.mock.timers.reset();}
  }
});
