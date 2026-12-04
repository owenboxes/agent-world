import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createWorldServer } from '../backend/server.js';
import { WorldStore } from '../backend/store.js';
import { SupervisorFeed } from '../backend/supervisor-feed.js';
import { progressData } from '../backend/supervisor-progress.js';

await import(new URL('../supervisor-poc/next/test/dispatch-close.test.mjs',import.meta.url).href);

const marker = 'PRIVATE-PROMPT-UNIQUE-WP5-91823';
const at = '2026-11-16T01:00:00.000Z';
const event = (name:string, agent:string, timestamp=at) => ({event:name,agent,timestamp});
async function workerFixture(t:TestContext) {
  const root=await mkdtemp(join(tmpdir(),'aw-workers-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(root,'task','run'),{recursive:true});
  const feed=new SupervisorFeed(root,{isPidAlive:pid=>pid===123});
  const lock={pid:123,task:7,dir:join(root,'task'),agent:'codex',at};
  const saveLock=async(value:unknown=lock,name='codex.json')=>{
    await mkdir(join(root,'locks'),{recursive:true});
    await writeFile(join(root,'locks',name),JSON.stringify(value));
  };
  const events=async(rows:unknown[])=>{
    await mkdir(join(root,'task','run'),{recursive:true});
    await writeFile(join(root,'task','run','events.jsonl'),rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
  };
  const row=(name:string,agent='codex',fields={})=>({event:name,agent,task_id:7,timestamp:at,...fields});
  return {root,feed,lock,saveLock,events,row};
}

test('workers use live locks and current execution events without reading the index',async t=>{
  const f=await workerFixture(t),{feed,row}=f;
  const codex=(state:string)=>({agent:'codex',state});
  assert.deepEqual(await feed.workers(),[]);
  await f.saveLock({...f.lock,pid:456});assert.deepEqual(await feed.workers(),[]);
  await f.saveLock();assert.deepEqual(await feed.workers(),[codex('idle')]);
  await f.events([row('agent_started')]);assert.deepEqual(await feed.workers(),[codex('working')]);
  await f.events([row('agent_started'),row('agent_finished'),row('check_started')]);
  assert.deepEqual(await feed.workers(),[codex('idle')]);
  await f.events([row('agent_started'),row('agent_finished'),row('agent_started','antigravity')]);
  assert.deepEqual(await feed.workers(),[codex('idle'),{agent:'agy',state:'working'}]);
  await f.saveLock({...f.lock,agent:'agy'});
  assert.deepEqual(await feed.workers(),[{agent:'agy',state:'working'}]);
  await f.saveLock();
  await f.events([row('agent_started','codex',{timestamp:'2026-11-15T00:00:00Z'}),row('agent_started','codex',{task_id:8}),row('agent_started','other')]);
  assert.deepEqual(await feed.workers(),[codex('idle')]);
  await f.events([row('agent_started'),row('agent_finished'),row('agent_started')]);
  assert.deepEqual(await feed.workers(),[codex('working')]);
  await writeFile(join(f.root,'tasks.jsonl'),'invalid\n'.repeat(10001));
  assert.deepEqual(await feed.workers(),[codex('working')]);
  t.mock.method(feed as any,'index',()=>{throw Error('index must not be read');});
  t.mock.method(feed,'list',()=>{throw Error('list must not be read');});
  t.mock.method(feed as any,'taskData',()=>{throw Error('taskData must not be read');});
  assert.deepEqual(await feed.workers(),[codex('working')]);
  for(const worker of (await feed.workers())!)assert.deepEqual(Object.keys(worker).sort(),['agent','state']);
});

test('workers preserve duplicate lanes and sort by agent then working unknown idle',async t=>{
  const f=await workerFixture(t);
  await f.events([f.row('agent_started'),f.row('agent_started','antigravity')]);
  await f.saveLock();
  await mkdir(join(f.root,'idle','run'),{recursive:true});
  await f.saveLock({...f.lock,dir:join(f.root,'idle')},'idle.json');
  await mkdir(join(f.root,'unknown','run'),{recursive:true});
  await writeFile(join(f.root,'unknown','run','events.jsonl'),'broken');
  await f.saveLock({...f.lock,dir:join(f.root,'unknown')},'unknown.json');
  await f.saveLock({...f.lock,agent:'agy'},'agy.json');
  assert.deepEqual(await f.feed.workers(),[
    {agent:'codex',state:'working'},{agent:'codex',state:'working'},
    {agent:'codex',state:'unknown'},{agent:'codex',state:'idle'},
    {agent:'agy',state:'working'},{agent:'agy',state:'working'},
  ]);
});

test('workers mark incomplete events unknown and omit the other agent',async t=>{
  const f=await workerFixture(t);await f.saveLock();
  await f.events([f.row('agent_started','antigravity')]);
  await appendFile(join(f.root,'task','run','events.jsonl'),'broken');
  assert.deepEqual(await f.feed.workers(),[{agent:'codex',state:'unknown'}]);
  await writeFile(join(f.root,'task','run','events.jsonl'),JSON.stringify(f.row('agent_started','antigravity'))+'\n'+' '.repeat(2*1024*1024));
  assert.deepEqual(await f.feed.workers(),[{agent:'codex',state:'unknown'}]);
  await rm(join(f.root,'task','run','events.jsonl'));
  await mkdir(join(f.root,'task','run','events.jsonl'));
  assert.deepEqual(await f.feed.workers(),[{agent:'codex',state:'unknown'}]);
});

test('workers fail closed for invalid locks and ignore child directories',async t=>{
  const f=await workerFixture(t);
  await mkdir(join(f.root,'locks','child'),{recursive:true});
  assert.deepEqual(await f.feed.workers(),[]);
  for(const value of [null,{...f.lock,pid:0},{...f.lock,pid:'123'},{...f.lock,pid:1.5},
    {...f.lock,agent:undefined},{...f.lock,agent:'claude'},{...f.lock,at:'bad'},
    {...f.lock,dir:join(f.root,'BAD_DIR')},{...f.lock,dir:'task'}]){
    await f.saveLock(value);assert.equal(await f.feed.workers(),null);
  }
  await f.saveLock();await writeFile(join(f.root,'locks','codex.json'),'broken');
  assert.equal(await f.feed.workers(),null);
  await f.saveLock({...f.lock,extra:'x'.repeat(256*1024)});assert.equal(await f.feed.workers(),null);
  await f.saveLock();await f.saveLock(f.lock,'unexpected.txt');assert.equal(await f.feed.workers(),null);
});

test('workers reject escaping task and locks junctions before reading outside events',async t=>{
  const f=await workerFixture(t),outside=await mkdtemp(join(tmpdir(),'aw-workers-outside-'));
  t.after(()=>rm(outside,{recursive:true,force:true}));
  await mkdir(join(outside,'run'));await writeFile(join(outside,'run','events.jsonl'),JSON.stringify(f.row('agent_started')));
  await f.saveLock();
  await rm(join(f.root,'task'),{recursive:true});
  await symlink(outside,join(f.root,'task'),process.platform==='win32'?'junction':'dir');
  const read=(f.feed as any).readEvents;
  let reads=0;
  t.mock.method(f.feed as any,'readEvents',()=>{reads++;throw Error('outside events must not be read');});
  assert.deepEqual(await f.feed.workers(),[{agent:'codex',state:'unknown'}]);
  assert.equal(reads,0);
  t.mock.method(f.feed as any,'readEvents',read);
  await rm(join(f.root,'locks'),{recursive:true});
  await symlink(outside,join(f.root,'locks'),process.platform==='win32'?'junction':'dir');
  assert.equal(await f.feed.workers(),null);
});

test('workers skip a lock removed before opening and contain pid check failures',async t=>{
  const f=await workerFixture(t);await f.saveLock();
  const bytes=(f.feed as any).bytes;
  t.mock.method(f.feed as any,'bytes',async function(this:SupervisorFeed,file:string,...args:unknown[]){
    await rm(join(f.root,'locks','codex.json'));
    return bytes.call(this,file,...args);
  });
  assert.deepEqual(await f.feed.workers(),[]);
  await f.saveLock();
  assert.equal(await new SupervisorFeed(f.root,{isPidAlive:()=>{throw Error('private failure');}}).workers(),null);
});

test('workers do not read events through an escaping run junction',async t=>{
  const f=await workerFixture(t),outside=await mkdtemp(join(tmpdir(),'aw-workers-run-'));
  t.after(()=>rm(outside,{recursive:true,force:true}));
  await writeFile(join(outside,'events.jsonl'),JSON.stringify(f.row('agent_started')));
  await f.saveLock();await rm(join(f.root,'task','run'),{recursive:true});
  await symlink(outside,join(f.root,'task','run'),process.platform==='win32'?'junction':'dir');
  let reads=0;
  t.mock.method(f.feed as any,'readEvents',()=>{reads++;throw Error('outside events must not be read');});
  assert.deepEqual(await f.feed.workers(),[{agent:'codex',state:'unknown'}]);
  assert.equal(reads,0);
});
async function fixture(t:TestContext) {
  const root = await mkdtemp(join(tmpdir(),'aw-supervisor-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dirs = ['running','interrupted','review','needs-user','created'];
  for (const [i,dir] of dirs.entries()) {
    await mkdir(join(root,dir,'run'),{recursive:true});
    await writeFile(join(root,dir,'task.json'),JSON.stringify({id:i+1,title:`Task ${dir}`,agent:dir==='needs-user'?'agy':'codex',prompt:marker,verify:{brief:marker}}));
  }
  await mkdir(join(root,'audit','run'),{recursive:true});
  await writeFile(join(root,'audit','task.json'),JSON.stringify({id:99,title:'Not indexed'}));
  await writeFile(join(root,'tasks.jsonl'), 'invalid\n'+dirs.map((dir,i)=>JSON.stringify({at,task:i+1,dir,action:'new',status:'CREATED'})).join('\n')+'\n'+JSON.stringify({at:'2026-11-16T03:00:00.000Z',dir:'review',action:'approved'})+'\n');
  for (const [dir,status] of [['running','REVIEW_PENDING'],['interrupted','REVIEW_PENDING'],['review','REVIEW_PENDING'],['needs-user','NEEDS_USER']]) {
    await writeFile(join(root,dir,'run','summary.json'),JSON.stringify({status,rework:1,seconds:42,tokens:{codex:{input:10,cached:2,output:3}},checks:[{name:'test',pass:true,count:4,outputTail:'ok'}],qa:{verdict:'PASS'},prompt:marker,verify:{brief:marker}}));
  }
  await writeFile(join(root,'running','run','checkpoint.json'),JSON.stringify({pid:process.pid,stage:'IMPLEMENTING',at}));
  // An out-of-range process id cannot refer to a live fixture process.
  await writeFile(join(root,'interrupted','run','checkpoint.json'),JSON.stringify({pid:2147483647,stage:'VERIFYING',at}));
  await writeFile(join(root,'running','run','events.jsonl'),[event('agent_started','antigravity'),event('agent_finished','antigravity'),event('agent_started','codex','2026-11-16T04:00:00.000Z')].map(e=>JSON.stringify(e)).join('\n')+'\nmalformed\n');
  await writeFile(join(root,'review','run','events.jsonl'),JSON.stringify(event('agent_started','codex'))+'\n');
  await writeFile(join(root,'review','run','review.diff'),'diff example');
  return root;
}
test('Supervisor token totals use the first creation time and latest summary per indexed folder', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aw-supervisor-tokens-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const feed = new SupervisorFeed(root);
  const since = '2026-11-16T02:00:00.000Z';
  const usage = {input: 10, cached: 2, output: 3};
  const agy = {input: 4, cached: 5, output: 6};
  const zero = {input: 0, cached: 0, output: 0};
  const save = async (dir: string, dates: unknown[], tokens?: unknown) => {
    const run = join(root, dir, 'run');
    await mkdir(run, {recursive: true});
    await writeFile(join(run, 'events.jsonl'), [
      event('agent_started', 'codex', since),
      ...dates.map(timestamp => ({event: 'task_created', timestamp})),
    ].map(entry => JSON.stringify(entry)).join('\n') + '\n');
    if (tokens !== undefined) await writeFile(join(run, 'summary.json'), JSON.stringify({tokens, prompt: marker}));
  };
  await save('before', [at, since], {codex: usage});
  await save('rerun', [since, '2026-11-16T03:00:00.000Z'], {codex: usage});
  await save('second', [since], {codex: zero, agy});
  await save('bad-date', ['invalid', since], {codex: usage});
  await save('no-creation', [], {codex: usage});
  await save('no-summary', [since]);
  await save('bad-tokens', [since], [usage]);
  await save('negative', [since], {codex: {...usage, input: -1}, agy});
  await save('nan', [since], {codex: {...usage, cached: NaN}});
  await save('unsafe', [since], {codex: {...usage, output: Number.MAX_SAFE_INTEGER + 1}});
  await save('unindexed', [since], {codex: usage});
  const index = join(root, 'tasks.jsonl');
  const dirs = ['before', 'rerun', 'second', 'bad-date', 'no-creation', 'no-summary', 'bad-tokens', 'negative', 'nan', 'unsafe'];
  await writeFile(index, dirs.map((dir, task) => JSON.stringify({dir, task, action: 'new', at: since})).join('\n') + '\n');
  const codexItem = {source: 'supervisor-codex', model: null, input: 10, output: 3, cacheRead: 2, cacheCreation: null, tasks: 1};
  const agyItem = {source: 'supervisor-agy', model: null, input: 8, output: 12, cacheRead: 10, cacheCreation: null, tasks: 2};
  assert.deepEqual(await feed.tokenTotals(since), [codexItem, agyItem]);

  await writeFile(join(root, 'rerun', 'run', 'summary.json'), JSON.stringify({tokens: {codex: {input: 7, cached: 3, output: 1}, agy: zero}}));
  await appendFile(index, [{dir: 'rerun', action: 'rework'}, {dir: 'rerun', action: 'recheck'}].map(entry => JSON.stringify(entry)).join('\n') + '\n');
  assert.deepEqual(await feed.tokenTotals(since), [{...codexItem, input: 7, output: 1, cacheRead: 3}, agyItem]);
});

test('Supervisor marks closed tasks and reopens them on each execution action',async t=>{
  const root=await fixture(t),feed=new SupervisorFeed(root),index=join(root,'tasks.jsonl');
  const dir='needs-user',reason='Superseded by task 132';
  const append=(action:string,fields={})=>appendFile(index,JSON.stringify({at,dir,action,...fields})+'\n');
  for (const action of ['new','run','rework','verify','recover','recheck']) {
    await append('closed',{status:'NEEDS_USER',reason});
    await append('review',{reason:'Unrelated index entry'});
    const listed=(await feed.list()).tasks.find(task=>task.dir===dir);
    assert.equal(listed?.status,'NEEDS_USER');
    assert.equal(listed?.closed,true);
    assert.equal(listed?.closedReason,reason);
    assert.deepEqual((await feed.detail(dir)).task,listed);
    await append(action,{status:'NEEDS_USER'});
    const {task}=await feed.detail(dir);
    assert.equal(Object.hasOwn(task,'closed'),false);
    assert.equal(Object.hasOwn(task,'closedReason'),false);
  }
});

test('Supervisor excludes closed approval candidates until they are rerun and reviewed',async t=>{
  const root=await fixture(t),feed=new SupervisorFeed(root),index=join(root,'tasks.jsonl');
  const append=(dir:string,action:string,fields={})=>appendFile(index,JSON.stringify({at,dir,action,...fields})+'\n');
  const candidates=async()=>(await feed.approvalCandidates()).map(({dir})=>dir);
  const review={task:4,critical:0,important:0};

  await append('needs-user','run',{status:'VERIFY_PENDING'});
  await append('needs-user','review',review);
  await append('created','run',{status:'REVIEW_PENDING'});
  await append('created','review',{...review,task:5});
  assert.deepEqual(await candidates(),['needs-user','created']);

  await append('needs-user','closed',{reason:''});
  assert.deepEqual(await candidates(),['created']);

  await append('needs-user','rework',{status:'VERIFY_PENDING'});
  assert.deepEqual(await candidates(),['created']);
  await append('needs-user','review',review);
  assert.deepEqual(await candidates(),['needs-user','created']);
});

test('Supervisor allows Important findings but excludes Critical findings until a clean review after rework',async t=>{
  const root=await fixture(t),feed=new SupervisorFeed(root),index=join(root,'tasks.jsonl');
  const dir='needs-user',task=4,status='VERIFY_PENDING';
  const append=(action:string,fields={})=>appendFile(index,JSON.stringify({at,dir,task,action,...fields})+'\n');
  const candidates=async()=>(await feed.approvalCandidates()).map(({dir})=>dir);

  await append('run',{status});
  await append('review',{critical:0,important:1});
  assert.deepEqual(await candidates(),[dir]);
  for(const field of ['critical','important'])for(const value of [-1,0.5,'0',undefined,Number.MAX_SAFE_INTEGER+1]){
    await append('review',{critical:0,important:0,[field]:value});
    assert.deepEqual(await candidates(),[],`${field}: ${value}`);
  }
  await append('review',{critical:1,important:0});
  assert.deepEqual(await candidates(),[]);
  await append('rework',{status});
  assert.deepEqual(await candidates(),[]);
  await append('review',{critical:0,important:0});
  assert.deepEqual(await candidates(),[dir]);
});

test('Supervisor approval candidates follow live, stale and removed task locks',async t=>{
  const root=await fixture(t),index=join(root,'tasks.jsonl'),locks=join(root,'locks');
  let alive=true;
  const feed=new SupervisorFeed(root,{isPidAlive:()=>alive});
  const candidates=async()=>(await feed.approvalCandidates()).map(({dir})=>dir);
  for (const [dir,task] of [['needs-user',4],['created',5]] as const) {
    await appendFile(index,[
      {at,dir,task,action:'run',status:'VERIFY_PENDING'},
      {at,dir,task,action:'review',critical:0,important:0},
    ].map(entry=>JSON.stringify(entry)).join('\n')+'\n');
  }
  assert.deepEqual(await candidates(),['needs-user','created']);
  await mkdir(locks);
  const lock=join(locks,'project.json');
  await writeFile(lock,JSON.stringify({pid:123,dir:join(root,'needs-user')}));
  assert.deepEqual(await candidates(),['created']);
  alive=false;
  assert.deepEqual(await candidates(),['needs-user','created']);
  alive=true;
  await rm(lock);
  assert.deepEqual(await candidates(),['needs-user','created']);
});

test('Supervisor fails closed on unreadable approval locks and ignores lock subdirectories',async t=>{
  const root=await fixture(t),feed=new SupervisorFeed(root),locks=join(root,'locks');
  const dir='needs-user',task=4,index=join(root,'tasks.jsonl');
  await appendFile(index,[
    {at,dir,task,action:'run',status:'VERIFY_PENDING'},
    {at,dir,task,action:'review',critical:0,important:0},
  ].map(entry=>JSON.stringify(entry)).join('\n')+'\n');
  const candidates=async()=>(await feed.approvalCandidates()).map(({dir})=>dir);

  await mkdir(join(locks,'nested.json'),{recursive:true});
  assert.deepEqual(await candidates(),[dir]);
  for (const [name,contents] of [
    ['project.json','{'],
    ['project.json',JSON.stringify({dir:join(root,dir)})],
    ['project.json',JSON.stringify({pid:1.5,dir:join(root,dir)})],
    ['project.json',JSON.stringify({pid:process.pid,dir:4})],
    ['project.txt',JSON.stringify({pid:process.pid,dir:join(root,'created')})],
  ]) {
    const lock=join(locks,name);
    await writeFile(lock,contents);
    assert.deepEqual(await candidates(),[],name+' '+contents);
    await rm(lock);
  }
  await rm(locks,{recursive:true});
  await writeFile(locks,'not a directory');
  assert.deepEqual(await candidates(),[]);
});

test('Supervisor queue hides only running and QA-delegated approval cards',async t=>{
  const root=await fixture(t),feed=new SupervisorFeed(root),index=join(root,'tasks.jsonl');
  const queue=join(root,'queue.json');
  for(const [dir,task,status] of [
    ['needs-user',4,'VERIFY_PENDING'],['created',5,'REVIEW_PENDING'],
    ['running',1,'REVIEW_PENDING'],['interrupted',2,'QA_DELEGATED'],
  ] as const){
    await appendFile(index,[
      {at,dir,task,action:'run',status},
      {at,dir,task,action:'review',critical:0,important:0},
    ].map(entry=>JSON.stringify(entry)).join('\n')+'\n');
  }
  const candidates=async()=>(await feed.approvalCandidates()).map(({dir})=>dir).sort();
  assert.deepEqual(await candidates(),['created','needs-user','running']);
  await writeFile(queue,JSON.stringify({items:[],running:[{id:4,dir:'needs-user'}],blocked:[
    {task:5,dir:'created',reason:'QA_DELEGATED'},
    {task:1,dir:'running',reason:'NEEDS_USER'},
  ]}));
  assert.deepEqual(await candidates(),['running']);
  await writeFile(queue,'{');
  assert.deepEqual(await candidates(),[]);
  await rm(queue);
  assert.deepEqual(await candidates(),['created','needs-user','running']);
});

async function serve(t:TestContext, supervisorDir?:string) {
  const store=new WorldStore();
  const server=createWorldServer({store,...{supervisorDir}});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  const port=(server.address() as {port:number}).port,base=`http://127.0.0.1:${port}`;
  const {token}=await (await fetch(base+'/api/bootstrap')).json();
  const get=async(path:string,secret=token)=>{
    // Raw HTTP preserves invalid dot segments so the server must reject them itself.
    return new Promise<{status:number,body:any,text:string}>((accept,reject)=>{
      const req=request({hostname:'127.0.0.1',port,path,headers:{'X-Agent-World-Token':secret}},res=>{
        let text='';res.setEncoding('utf8');res.on('data',c=>text+=c);res.on('end',()=>{try{accept({status:res.statusCode!,body:JSON.parse(text),text});}catch(e){reject(e);}});
      });req.on('error',reject);req.end();
    });
  };
  return {server,store,base,get,token};
}

test('Supervisor fingerprint failures preserve snapshot streaming and polling recovers', {timeout:12000},async t=>{
  let attempts=0;
  t.mock.method(SupervisorFeed.prototype,'fingerprints',async()=>{
    if(++attempts<=2)throw Object.assign(new Error('temporarily unreadable'),{code:'EACCES'});
    return new Map([['review',attempts===3?'before':'after']]);
  });
  const {base,store}=await serve(t,'unused'),abort=new AbortController();
  t.after(()=>abort.abort());
  const response=await fetch(base+'/api/events',{signal:abort.signal});
  assert.equal(response.status,200);
  const reader=response.body!.getReader(),decoder=new TextDecoder();let pending='';
  const frame=async()=>{
    while(!pending.includes('\n\n')){
      const chunk=await reader.read();assert.equal(chunk.done,false,'snapshot stream must stay connected');
      pending+=decoder.decode(chunk.value,{stream:true});
    }
    const end=pending.indexOf('\n\n'),value=pending.slice(0,end);pending=pending.slice(end+2);return value;
  };
  const first=await frame();assert.ok(first.startsWith('data: '));JSON.parse(first.slice(6));
  store.changed();assert.ok((await frame()).startsWith('data: '));
  let notification='';while(!notification.startsWith('event: supervisor\n'))notification=await frame();
  assert.deepEqual(JSON.parse(notification.split('\ndata: ')[1]).dirs,['review']);
  assert.ok(attempts>=4,'failed baseline must be retried before watching later changes');
  abort.abort();
});

test('Supervisor pending fingerprints never delay the first snapshot or subsequent world updates', {timeout:5000},async t=>{
  let release!:(value:Map<string,string>)=>void;
  const pending=new Promise<Map<string,string>>(resolve=>{release=resolve;});
  t.mock.method(SupervisorFeed.prototype,'fingerprints',()=>pending);
  t.after(()=>release(new Map()));
  const {base,store}=await serve(t,'unused'),abort=new AbortController();
  t.after(()=>abort.abort());
  try{
    const response=await fetch(base+'/api/events',{signal:abort.signal}),reader=response.body!.getReader();
    const first=await reader.read();assert.equal(first.done,false);
    assert.ok(new TextDecoder().decode(first.value).startsWith('data: '));
    store.changed();const next=await reader.read();assert.equal(next.done,false);
    assert.ok(new TextDecoder().decode(next.value).startsWith('data: '));
  }finally{release(new Map());abort.abort();}
});

test('Supervisor lists only indexed tasks, uses checkpoint evidence, and never exposes prompts',async t=>{
  const root=await fixture(t),{get}=await serve(t,root);
  const response=await get('/api/supervisor/tasks');
  assert.equal(response.status,200);assert.equal(response.body.enabled,true);
  const tasks=response.body.tasks;
  assert.deepEqual(tasks.map((x:any)=>x.dir),['running','review','interrupted','needs-user','created']);
  const byDir=Object.fromEntries(tasks.map((x:any)=>[x.dir,x]));
  assert.deepEqual(tasks.map((x:any)=>x.status),['RUNNING','REVIEW_PENDING','INTERRUPTED','NEEDS_USER','CREATED']);
  assert.equal(byDir.running.stage,'IMPLEMENTING');assert.equal(byDir.running.active,'codex');
  assert.equal(byDir.review.active,null);assert.equal(byDir.interrupted.active,null);
  assert.equal(byDir.review.approved,true);assert.equal(byDir.running.approved,false);
  assert.equal(byDir.running.id,1);assert.equal(byDir.running.title,'Task running');assert.equal(byDir['needs-user'].agent,'agy');
  assert.equal(byDir.running.rework,1);assert.equal(byDir.running.seconds,42);
  assert.deepEqual(byDir.running.tokens,{codex:{input:10,cached:2,output:3}});
  assert.equal(byDir.running.lastEventAt,'2026-11-16T04:00:00.000Z');
  assert.ok(!response.text.includes(marker));
  for(const task of tasks){
    const detail=await get('/api/supervisor/tasks/'+task.dir),diff=await get('/api/supervisor/tasks/'+task.dir+'/diff');
    assert.equal(detail.status,200);assert.equal(diff.status,200);
    assert.ok(!detail.text.includes(marker));assert.ok(!diff.text.includes(marker));
  }
  const detail=(await get('/api/supervisor/tasks/review')).body;
  assert.equal(detail.task.dir,'review');assert.equal(detail.summary.status,'REVIEW_PENDING');
  assert.deepEqual(detail.events,[event('agent_started','codex')]);
  assert.deepEqual(detail.checks,[{name:'test',pass:true,count:4,outputTail:'ok'}]);
  assert.deepEqual(detail.qa,{verdict:'PASS'});assert.equal(detail.reviewDiffBytes,12);
});

test('Supervisor enforces token, raw directory syntax, index membership, Host and Origin',async t=>{
  const root=await fixture(t),{get,base,token}=await serve(t,root);
  for(const suffix of ['', '/review','/review/diff'])assert.equal((await get('/api/supervisor/tasks'+suffix,'')).status,403);
  for(const dir of ['../x','A','a/b','%2e%2e%2fx','a%2fb','a'.repeat(65)]) {
    assert.equal((await get('/api/supervisor/tasks/'+dir)).status,400,dir);
    assert.equal((await get('/api/supervisor/tasks/'+dir+'/diff')).status,400,dir);
  }
  for(const dir of ['unknown','audit'])assert.equal((await get('/api/supervisor/tasks/'+dir)).status,404);
  const badHost=await new Promise<number>((accept,reject)=>{
    const req=request(base+'/api/supervisor/tasks',{headers:{'X-Agent-World-Token':token,Host:'evil.test'}},res=>{res.resume();accept(res.statusCode!);});
    req.on('error',reject);req.end();
  });
  assert.equal(badHost,403);
  assert.equal((await fetch(base+'/api/supervisor/tasks',{headers:{'X-Agent-World-Token':token,Origin:'https://evil.test'}})).status,403);
});

test('Supervisor is disabled without a configured folder',async t=>{
  const {get}=await serve(t);
  assert.deepEqual((await get('/api/supervisor/tasks')).body,{enabled:false,tasks:[],cause:'PROJECT_FOLDER_REQUIRED'});
  assert.equal((await get('/api/supervisor/tasks/review')).status,404);
  assert.equal((await get('/api/supervisor/tasks/review/diff')).status,404);
});

test('Supervisor diff is capped in bytes and event reads stop at 2 MiB',async t=>{
  const root=await fixture(t),{get}=await serve(t,root);
  await writeFile(join(root,'review','run','review.diff'),'x'.repeat(512*1024+7));
  const diff=(await get('/api/supervisor/tasks/review/diff')).body;
  assert.equal(diff.bytes,512*1024+7);assert.equal(diff.truncated,true);assert.equal(Buffer.byteLength(diff.text),512*1024);
  const line=JSON.stringify(event('agent_started','codex'))+'\n';
  await writeFile(join(root,'review','run','events.jsonl'),line+' '.repeat(2*1024*1024-line.length)+'\n'+JSON.stringify(event('agent_finished','codex'))+'\n');
  assert.deepEqual((await get('/api/supervisor/tasks/review')).body.events,[event('agent_started','codex')]);
});

test('Supervisor rejects task and nested file junction escapes',async t=>{
  const root=await fixture(t),outside=await mkdtemp(join(tmpdir(),'aw-outside-'));
  t.after(()=>rm(outside,{recursive:true,force:true}));
  await mkdir(join(outside,'run'));await writeFile(join(outside,'run','summary.json'),JSON.stringify({status:'SECRET'}));
  await symlink(outside,join(root,'escape'),process.platform==='win32'?'junction':'dir');
  await appendFile(join(root,'tasks.jsonl'),JSON.stringify({dir:'escape',at})+'\n');
  const {get}=await serve(t,root);
  assert.equal((await get('/api/supervisor/tasks/escape')).status,403);
  assert.equal((await get('/api/supervisor/tasks/escape/diff')).status,403);
  assert.ok(!(await get('/api/supervisor/tasks')).text.includes('SECRET'));
  await rm(join(root,'review','run'),{recursive:true});
  await symlink(join(outside,'run'),join(root,'review','run'),process.platform==='win32'?'junction':'dir');
  assert.equal((await get('/api/supervisor/tasks/review')).status,403);
});

test('Supervisor named SSE notification follows a summary change without replacing snapshots', {timeout:12000},async t=>{
  const fingerprints=SupervisorFeed.prototype.fingerprints;
  let ready!:()=>void;
  const baselineReady=new Promise<void>(resolve=>{ready=resolve;});
  t.mock.method(SupervisorFeed.prototype,'fingerprints',async function(this:SupervisorFeed){
    const baseline=await fingerprints.call(this);ready();return baseline;
  });
  const root=await fixture(t),{base}=await serve(t,root),abort=new AbortController();
  t.after(()=>abort.abort());
  const response=await fetch(base+'/api/events',{signal:abort.signal}),reader=response.body!.getReader();
  const decoder=new TextDecoder();let text='';
  while(!text.includes('\n\n'))text+=decoder.decode((await reader.read()).value,{stream:true});
  assert.ok(text.startsWith('data: '));
  // The first world snapshot no longer waits for optional Supervisor baseline reads.
  await baselineReady;
  await writeFile(join(root,'review','run','summary.json'),JSON.stringify({status:'NEEDS_USER',seconds:999}));
  while(!text.includes('event: supervisor\n'))text+=decoder.decode((await reader.read()).value,{stream:true});
  const frame=text.split('\n\n').find(x=>x.startsWith('event: supervisor\n'))!;
  const data=JSON.parse(frame.split('\ndata: ')[1]);
  assert.deepEqual(data.dirs,['review']);assert.ok(Number.isFinite(Date.parse(data.at)));
  abort.abort();
});

test('Supervisor treats EPERM as alive and finishes only the matching active agent',async t=>{
  const root=await fixture(t),{get}=await serve(t,root);
  const kill=t.mock.method(process,'kill',()=>{throw Object.assign(new Error('denied'),{code:'EPERM'});});
  await writeFile(join(root,'running','run','events.jsonl'),[
    event('agent_started','codex'),event('agent_started','antigravity'),event('agent_finished','codex')
  ].map(e=>JSON.stringify(e)).join('\n'));
  const response=(await get('/api/supervisor/tasks/running')).body;
  assert.equal(response.task.status,'RUNNING');assert.equal(response.task.active,'antigravity');
  assert.equal(kill.mock.calls[0].arguments[1],0);
  await appendFile(join(root,'running','run','events.jsonl'),'\n'+JSON.stringify(event('agent_finished','antigravity'))+'\n');
  assert.equal((await get('/api/supervisor/tasks/running')).body.task.active,null);
});

test('Supervisor caps the index at 10000 lines including malformed records',async t=>{
  const root=await fixture(t),{get}=await serve(t,root);
  await writeFile(join(root,'tasks.jsonl'),JSON.stringify({dir:'review',at})+'\n'+'malformed\n'.repeat(9999)+JSON.stringify({dir:'needs-user',at})+'\n');
  assert.deepEqual((await get('/api/supervisor/tasks')).body.tasks.map((task:any)=>task.dir),['review']);
  assert.equal((await get('/api/supervisor/tasks/needs-user')).status,404);
});

async function progressFixture(t: TestContext, agent = 'codex') {
  const root = await fixture(t), dir = 'running', run = join(root, dir, 'run');
  const feed = new SupervisorFeed(root);
  const row = (name: string, fields: object = {}, trace = 'first', timestamp = at) =>
    ({event: name, timestamp, task_id: 1, trace_id: trace, ...fields});
  const events = (...rows: object[]) => writeFile(join(run, 'events.jsonl'), rows.map(value => JSON.stringify(value)).join('\n') + '\n');
  const append = (action: string, timestamp: string) => appendFile(join(root, 'tasks.jsonl'), JSON.stringify({dir, task: 1, action, at: timestamp}) + '\n');
  const checkpoint = (pid: number) => writeFile(join(run, 'checkpoint.json'), JSON.stringify({pid, stage: 'checking', at}));
  const implementation = row('agent_started', {agent, state: agent === 'codex' ? 'IMPLEMENTING' : 'WORKING'});
  const implemented = row('agent_finished', {agent, state: agent === 'codex' ? 'IMPLEMENTED' : 'DONE'});
  const check = (name: string, state = 'CHECKING', baseline = false, index = 1, trace = 'first') =>
    row(state === 'CHECKING' ? 'check_started' : 'check_finished', {agent: 'supervisor', state, baseline, check: name, index, total: 2}, trace);
  const detail = () => feed.detail(dir);
  const progress = async () => (await detail()).task.progress!;
  return {root, dir, run, feed, row, events, append, checkpoint, implementation, implemented, check, detail, progress};
}

test('Supervisor progress tracks baseline, implementation, check pairs, and same-trace rework', async t => {
  const f = await progressFixture(t);
  const baseline = f.check('baseline', 'CHECKING', true);
  await f.events(baseline);
  assert.deepEqual(await f.progress(), {phase: null, phaseLabel: '기준 검사', state: 'running', checkName: 'baseline', checkIndex: 1, checkTotal: 2, startedAt: at});
  await f.events(baseline, f.check('baseline', 'PASS', true), f.implementation);
  assert.equal((await f.progress()).phase, 1);
  const first = [f.implementation, f.implemented, f.check('tests'), f.check('tests', 'FAIL'), f.check('build', 'CHECKING', false, 2)];
  await f.events(...first);
  const {phase, checkName, checkIndex, checkTotal, startedAt, lastCompleted, failedChecks} = await f.progress();
  assert.deepEqual({phase, checkName, checkIndex, checkTotal, startedAt, lastCompleted, failedChecks}, {
    phase: 2, checkName: 'build', checkIndex: 2, checkTotal: 2, startedAt: at,
    lastCompleted: {phase: 1, label: '구현', at}, failedChecks: ['tests'],
  });
  const retry = f.row('agent_started', {agent: 'codex', state: 'REWORK'});
  await f.events(...first, retry, f.implemented, f.check('tests'), f.check('tests', 'PASS'));
  assert.equal((await f.progress()).checkName, undefined);
  assert.equal((await f.progress()).failedChecks, undefined);
  assert.equal((await f.progress()).lastCompleted?.phase, 1);
  assert.ok((await f.detail()).timeline?.some(row => row.state === 'failed' && row.check === 'tests'));
  await f.events(...first, f.check('fresh'), f.check('build', 'PASS', false, 2), f.check('fresh', 'PASS', true));
  assert.equal((await f.progress()).checkName, 'fresh');
  await f.events(f.check('fresh'), f.check('build', 'CHECKING', false, 2), f.check('build', 'CHECKING', false, 2),
    f.check('build', 'PASS', false, 2));
  assert.equal((await f.progress()).checkName, 'build');
});

test('Supervisor progress and timeline match direct synthesis for list and detail', async t => {
  const f = await progressFixture(t);
  const events = [
    f.check('baseline', 'CHECKING', true), f.check('baseline', 'PASS', true),
    f.implementation, f.implemented, f.check('tests'), f.check('tests', 'FAIL'),
    f.check('build', 'CHECKING', false, 2),
    f.row('agent_started', {agent: 'codex', state: 'REWORK'}), f.implemented,
    f.check('tests'), f.check('tests', 'PASS'),
  ];
  await f.events(...events);
  const detail = await f.detail();
  const listed = (await f.feed.list()).tasks.find(task => task.dir === f.dir);
  assert.ok(listed);

  const spec = {id: 1, title: 'Task running', agent: 'codex', prompt: marker, verify: {brief: marker}};
  const checkpoint = {pid: process.pid, stage: 'IMPLEMENTING', at};
  const latest = {at, task: 1, dir: f.dir, action: 'new', status: 'CREATED'};
  const entry = {latest, approved: false, at, progressRun: latest};
  const inputs = [detail.task, spec, checkpoint, true, entry, events, false] as const;
  assert.deepEqual({progress: listed.progress}, progressData(...inputs, false));
  assert.equal('timeline' in listed, false);
  assert.deepEqual({progress: detail.task.progress, timeline: detail.timeline}, progressData(...inputs, true));

  assert.deepEqual(detail.timeline, [
    {at, phase: null, label: '기준 검사', state: 'running', check: 'baseline', source: 'events'},
    {at, phase: null, label: '기준 검사', state: 'completed', check: 'baseline', source: 'events'},
    {at, phase: 1, label: '구현', state: 'running', source: 'events'},
    {at, phase: 1, label: '구현', state: 'completed', source: 'events'},
    {at, phase: 2, label: 'Supervisor 검사', state: 'running', check: 'tests', source: 'events'},
    {at, phase: 2, label: 'Supervisor 검사', state: 'failed', check: 'tests', source: 'events'},
    {at, phase: 2, label: 'Supervisor 검사', state: 'incomplete', check: 'build', source: 'events'},
    {at, phase: 1, label: '구현', state: 'running', source: 'events'},
    {at, phase: 1, label: '구현', state: 'completed', source: 'events'},
    {at, phase: 2, label: 'Supervisor 검사', state: 'running', check: 'tests', source: 'events'},
    {at, phase: 2, label: 'Supervisor 검사', state: 'completed', check: 'tests', source: 'events'},
  ]);
});

test('Supervisor progress uses AGY verdict and run-scoped review and approval evidence', async t => {
  const f = await progressFixture(t);
  const start = f.row('agent_started', {agent: 'antigravity', state: 'VERIFYING', session_id: marker, launch: marker});
  const end = f.row('agent_finished', {agent: 'antigravity', state: 'DONE', concise_summary: marker});
  const passed = f.row('verification_passed', {agent: 'antigravity', state: 'PASS'});
  const failed = f.row('verification_failed', {agent: 'antigravity', state: 'SCRIPT_ERROR'});
  const handoff = f.row('agent_handoff', {agent: 'claude', state: 'REVIEW_PENDING'}, 'first', '2026-11-16T02:00:00.000Z');
  const checks = [f.implementation, f.implemented, f.check('tests'), f.check('tests', 'PASS'), f.check('build', 'CHECKING', false, 2), f.check('build', 'PASS', false, 2)];
  await f.events(...checks, start, end);
  assert.equal((await f.progress()).phase, 3);
  assert.equal((await f.progress()).checkName, undefined);
  assert.equal((await f.progress()).lastCompleted?.phase, 2);
  await f.events(...checks, start, end, failed);
  assert.equal((await f.progress()).lastCompleted?.phase, 2);
  assert.equal((await f.detail()).timeline?.at(-1)?.state, 'failed');
  await f.events(...checks, start, end, f.row('verification_failed', {agent: 'antigravity', state: 'PASS'}));
  assert.equal((await f.detail()).timeline?.at(-1)?.state, 'failed');
  await rm(join(f.run, 'checkpoint.json'));
  await f.events(...checks, start, end, passed, handoff);
  await f.append('review', at);
  assert.deepEqual((await f.progress()).nextActions, ['review']);
  assert.equal((await f.progress()).phase, 4);
  assert.equal((await f.progress()).phaseLabel, '리뷰 대기');
  const detail = await f.detail();
  assert.equal(detail.timeline?.at(-1)?.source, 'index');
  assert.equal(detail.task.progress?.lastCompleted?.phase, 3);
  assert.doesNotMatch(JSON.stringify([detail.timeline, detail.task.progress]), /concise_summary|session_id|launch|PRIVATE-PROMPT/);
  await f.append('review', '2026-11-16T03:00:00.000Z');
  assert.equal((await f.progress()).phaseLabel, '리뷰 기록');
  assert.deepEqual((await f.progress()).nextActions, ['approve']);
  await f.append('closed', '2026-11-16T03:01:00.000Z');
  assert.equal((await f.detail()).task.progress, undefined);
  await f.append('approved', '2026-11-16T04:00:00.000Z');
  assert.equal((await f.detail()).task.progress, undefined);
  assert.deepEqual((await f.detail()).timeline?.at(-1), {at: '2026-11-16T04:00:00.000Z', phase: 5, label: '승인 완료', state: 'completed', source: 'index'});
  await f.events(...checks, start, end, passed, handoff, f.row('agent_started', {agent: 'codex', state: 'REWORK'}, 'second', '2026-11-16T05:00:00.000Z'));
  assert.ok(!(await f.detail()).timeline?.some(row => row.phase === 5));
});

test('Supervisor progress keeps interruption and recovery evidence without leaking an earlier open check', async t => {
  const f = await progressFixture(t);
  const failed = [f.implementation, f.implemented, f.check('tests'), f.check('tests', 'TIMED_OUT'), f.check('build', 'CHECKING', false, 2)];
  await f.events(...failed);
  await f.checkpoint(2147483647);
  const interrupted = await f.progress();
  assert.equal(interrupted.state, 'interrupted');
  assert.equal(interrupted.lastCompleted?.phase, 1);
  assert.deepEqual(interrupted.failedChecks, ['tests']);
  assert.deepEqual(interrupted.nextActions, ['recover']);
  assert.equal(interrupted.checkName, undefined);
  assert.ok((await f.detail()).timeline?.some(row => row.check === 'build' && row.state === 'interrupted'));
  await rm(join(f.run, 'checkpoint.json'));
  await writeFile(join(f.run, 'summary.json'), JSON.stringify({task: 1, status: 'INTERRUPTED'}));
  const later = '2026-11-16T02:00:00.000Z';
  const recovered = f.row('task_interrupted', {state: 'INTERRUPTED'}, 'recovery', later);
  await f.events(...failed, recovered);
  assert.deepEqual((await f.progress()).nextActions, ['recheck']);
  const history = (await f.detail()).timeline!;
  assert.ok(history.some(row => row.check === 'tests' && row.state === 'failed'));
  assert.ok(history.some(row => row.phase === 1 && row.state === 'completed'));
  await f.events(f.implementation, f.implemented, f.check('tests'), recovered);
  assert.deepEqual((await f.progress()).nextActions, ['recheck']);
  await f.events(f.implementation, f.implemented, f.check('tests'), f.check('tests', 'PASS'), f.check('build', 'CHECKING', false, 2), f.check('build', 'PASS', false, 2), recovered);
  assert.deepEqual((await f.progress()).nextActions, ['verify']);
  await writeFile(join(f.root, f.dir, 'task.json'), JSON.stringify({id: 1}));
  assert.deepEqual((await f.progress()).nextActions, ['recheck']);
  await f.checkpoint(process.pid);
  await f.events(...failed, recovered, f.row('agent_started', {agent: 'antigravity', state: 'VERIFYING'}, 'resumed', later));
  assert.equal((await f.progress()).checkName, undefined);
  assert.equal((await f.progress()).startedAt, later);
  await f.events(...failed, f.check('build', 'CHECKING', false, 2, 'resumed'), f.check('build', 'PASS', false, 2));
  assert.equal((await f.progress()).checkName, 'build');
});

test('Supervisor progress handles AGY-only work, invalid rows, event cutoff and JSON limits', async t => {
  const f = await progressFixture(t, 'antigravity');
  await f.events(f.implementation, f.implemented);
  await writeFile(join(f.root, f.dir, 'task.json'), JSON.stringify({id: 1, agent: 'agy'}));
  assert.equal((await f.progress()).phase, 1);
  await f.events(f.implementation, f.row('check_started', {task_id: 2, check: 'another task'}), f.check('x'.repeat(121)),
    f.row('agent_started', {agent: 'antigravity', state: 'VERIFYING'}, 'other', 'yesterday'));
  let progress = await f.progress();
  assert.equal(progress.phase, null);
  assert.equal(progress.checkName, undefined);
  assert.equal(progress.incomplete, true);
  assert.deepEqual((await f.detail()).timeline?.map(row => row.phase), [1]);
  await f.events(f.check('tests'));
  await appendFile(join(f.run, 'events.jsonl'), ' '.repeat(2 * 1024 * 1024) + '\n');
  progress = await f.progress();
  assert.equal(progress.incomplete, true);
  assert.equal(progress.phase, null);
  assert.equal(progress.checkName, undefined);
  assert.equal(progress.startedAt, undefined);
  assert.equal((await f.detail()).timeline?.at(-1)?.state, 'incomplete');
  await f.events(f.implementation);
  await writeFile(join(f.run, 'checkpoint.json'), JSON.stringify({pid: 0, stage: 'checking', at}));
  assert.equal((await f.progress()).nextActions, undefined);
  for (const file of [join(f.root, f.dir, 'task.json'), join(f.run, 'summary.json'), join(f.run, 'checkpoint.json')]) {
    await writeFile(file, JSON.stringify({id: 1, status: 'REVIEW_PENDING', pid: process.pid, data: 'x'.repeat(256 * 1024)}));
    assert.equal((await f.detail()).task.progress, undefined);
    await writeFile(file, JSON.stringify({id: 1, status: 'REVIEW_PENDING', pid: process.pid}));
  }
});

test('Supervisor progress rejects same-root links and keeps existing endpoint authentication', async t => {
  const f = await progressFixture(t), {get, base} = await serve(t, f.root);
  await f.events(f.implementation);
  for (const suffix of ['', '/running']) {
    assert.equal((await fetch(base + '/api/supervisor/tasks' + suffix)).status, 403);
  }
  const listed = (await get('/api/supervisor/tasks')).body.tasks.find((task: {dir: string}) => task.dir === f.dir);
  assert.equal(listed.progress.phase, 1);
  const target = join(f.root, 'review', 'run');
  await writeFile(join(target, 'events.jsonl'), JSON.stringify(f.check('foreign check')) + '\n');
  await rm(join(f.run, 'events.jsonl'));
  try {
    await symlink(join(target, 'events.jsonl'), join(f.run, 'events.jsonl'), 'file');
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      t.diagnostic('Windows file symlinks unavailable');
    } else throw error;
  }
  assert.equal((await f.detail()).timeline?.some(row => row.check === 'foreign check') ?? false, false);
  await rm(f.run, {recursive: true});
  const linkDir = async (from: string, to: string) => {
    try {
      await symlink(from, to, process.platform === 'win32' ? 'junction' : 'dir');
      return true;
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      t.skip('Windows directory links unavailable');
      return false;
    }
  };
  if (!await linkDir(target, f.run)) return;
  assert.equal((await f.detail()).task.progress, undefined);
  assert.equal((await f.detail()).timeline, undefined);
  await appendFile(join(f.root, 'tasks.jsonl'), JSON.stringify({dir: 'alias', task: 1, action: 'new', at}) + '\n');
  if (!await linkDir(join(f.root, f.dir), join(f.root, 'alias'))) return;
  assert.equal((await f.feed.detail('alias')).timeline, undefined);
});
