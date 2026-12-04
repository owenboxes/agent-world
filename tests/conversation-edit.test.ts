import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {mkdtemp,realpath,writeFile,readFile,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RuntimeManager,type PtyHandle} from '../backend/runtime.js';
import {ConversationStoreError} from '../backend/conversation-store.js';
import {createConversationApi} from '../backend/conversation-api.js';
import {defaultDesks,type ProviderId} from '../shared/workplace.js';
import type {Conversation,ConversationItem} from '../shared/conversations.js';
import type {ChatSpawn} from '../backend/header-chat.js';

const uuid=(n:number)=>`00000000-0000-0000-0000-${n.toString(16).padStart(12,'0')}`;
function gate(){let release!:()=>void;const promise=new Promise<void>(resolve=>{release=resolve;});return{promise,release};}
async function fixture(t:TestContext,provider:ProviderId='claude-code',legacy=false){
 const dir=await realpath(await mkdtemp(join(tmpdir(),'conversation-edit-'))),layoutFile=join(dir,'workplace.json'),file=join(dir,'conversations.json');
 const desks=defaultDesks();
 for(const n of [0,1,2,3])Object.assign(desks[n],{provider,projectCwd:dir,...(n===0&&provider==='claude-code'?{header:true}:{}),...(n===0&&legacy?{claudeSessionId:uuid(1)}:{})});
 await writeFile(layoutFile,JSON.stringify({version:2,projects:[],desks}));
 const processes:{child:ReturnType<ChatSpawn>;args:string[];kills:number}[]=[],ptys:{exit:()=>void}[]=[];
 let delayExit=false;
 const runtime=new RuntimeManager({layoutFile,defaultCwd:dir,providers:[{id:provider,name:provider,file:'fixture.exe',args:[]}],
  usageLimits:{spawn:()=>{throw Error('no CLI');}},
  chatSpawn:(_file,args)=>{
   const p={child:null as unknown as ReturnType<ChatSpawn>,args,kills:0};
   p.child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),stdin:new PassThrough(),kill(){p.kills++;if(!delayExit){p.child.emit('exit',0);p.child.emit('close',0);}return true;}});
   processes.push(p);return p.child;
  },
  spawn:()=>{
   let ended:((event:{exitCode:number})=>void)|undefined;
   ptys.push({exit:()=>ended?.({exitCode:0})});
   return{write(){},resize(){},kill(){},onData:()=>({dispose(){}}),onExit(fn){ended=fn;return{dispose(){}};}} satisfies PtyHandle;
  }});
 await runtime.initialize();await runtime.cleanup();
 runtime['claudeTokens'].register=()=>{};runtime['codexTokens'].register=()=>{};
 const writer=runtime['headerConversations']!,store=writer['store'];
 const api=createConversationApi(runtime,{claude:undefined,codex:undefined},{backward:async()=>({status:'not-found',message:'fixture'})});
 const call=async(suffix='',value?:unknown)=>{
  const req=Object.assign(new PassThrough(),{method:value===undefined?'GET':'POST',headers:{host:'fixture','x-agent-world-token':'token',origin:'http://fixture','content-type':'application/json'}}) as unknown as IncomingMessage;
  let status=0,data:any;
  const res={setHeader(){},writeHead(code:number){status=code;},end(text:string){data=JSON.parse(text);}} as unknown as ServerResponse;
  const request=api(req,res,'/api/workplace/conversations'+suffix,new URLSearchParams(),'token');
  if(value!==undefined)req.emit('data',Buffer.from(JSON.stringify(value)));req.emit('end');await request;return{status,data};
 };
 const item=async(id:string):Promise<ConversationItem>=>(await call()).data.items.find((row:ConversationItem)=>row.id===id);
 const saved=async(kind:Conversation['kind']='personal',deskId=1,n=10,projectId:string|null=null)=>{
  const c=await store.create({kind,deskId,projectId,provider,cwd:dir});
  await store.appendSession(c.id,{provider,id:uuid(n),autoStarted:false},{expectedCurrentId:null});return store.conversation(c.id)!;
 };
 const edit=async(id:string,action='delete',extra:Record<string,unknown>={})=>call(`/${id}/${action}`,{expectedState:(await item(id)).stateKey,...extra});
 t.after(async()=>{
  delayExit=false;runtime.close();await runtime.cleanup();
  await Promise.all([...runtime['chats'].values()].map(chat=>chat['usageWrites']));await rm(dir,{recursive:true,force:true});
 });
 return{runtime,writer,store,dir,file,layoutFile,call,item,saved,edit,processes,ptys,delay:()=>{delayExit=true;}};
}

test('stopped personal and header deletion touches only connections and empty file prevents legacy reimport',async t=>{
 const f=await fixture(t,'claude-code',true),personal=await f.saved();
 const cli=join(f.dir,'cli-record.jsonl');await writeFile(cli,'fixture transcript');
 const layout=await readFile(f.layoutFile),transcript=await readFile(cli);
 const header=f.store.snapshot().conversations.find(c=>c.kind==='header')!;
 for(const row of [personal,header]){
  const r=await f.edit(row.id);assert.equal(r.status,200);assert.deepEqual(Object.keys(r.data),['revision']);
  assert.equal((await f.call(`/${row.id}/topic`)).status,404);assert.equal((await f.call(`/${row.id}/history`)).status,404);
 }
 assert.deepEqual(await readFile(f.layoutFile),layout);assert.deepEqual(await readFile(cli),transcript);
 assert.deepEqual(JSON.parse(await readFile(f.file,'utf8')).conversations,[]);
 f.runtime.close();await f.runtime.cleanup();
 const next=new RuntimeManager({layoutFile:f.layoutFile,providers:[],usageLimits:{spawn:()=>{throw Error('no CLI');}}});
 try{await next.initialize();await next.cleanup();assert.equal(next.savedConversations().conversations.length,0);}finally{next.close();await next.cleanup();}
});

for(const provider of ['claude-code','codex','antigravity'] as const)test(`running and stopping ${provider} personal sessions block edits without writes`,async t=>{
 const f=await fixture(t,provider),r=f.runtime,row=await f.saved(),runId=r.snapshot().desks[1].chat!.runId;
 await r.startDeskChat({deskId:1,runId,key:'edit-running-'+provider,conversationId:row.id});
 if(provider!=='claude-code'){
  r.sendDeskChat({deskId:1,runId,text:'fixture',key:'edit-send-fixture-'+provider});
  f.processes.at(-1)!.child.stdout.emit('data',JSON.stringify(provider==='codex'?{type:'thread.started',thread_id:uuid(10)}:{event:'init',conversation_id:uuid(10)})+'\n');
 }
 await r.cleanup();const before=await readFile(f.file);
 assert.equal((await f.edit(row.id)).data.code,'CONVERSATION_BUSY');
 const events=r.terminal(runId).deskChat!.events,emit=events.emit;
 events.emit=function(event,...args){return event==='process-ended'?true:emit.call(this,event,...args);};
 try{f.delay();r.stopDeskChat(1,runId);assert.equal((await f.edit(row.id)).data.code,'CONVERSATION_BUSY');assert.deepEqual(await readFile(f.file),before);}
 finally{events.emit=emit;events.emit('process-ended');}
 f.processes.at(-1)!.child.emit('exit',0);f.processes.at(-1)!.child.emit('close',0);
});

test('header rotations, unsaved header sessions, preparing sessions, creation and stopping PTYs block changes',async t=>{
 const f=await fixture(t),r=f.runtime,row=await f.saved('header',0);
 const before=await readFile(f.file);
 for(const flag of ['creation','session','desk'] as const){
  if(flag==='creation')r['creationBusy']=true;
  if(flag==='session')r['pendingSessions'].add('claude-code:'+uuid(10));
  if(flag==='desk')r['pendingDesks'].add(0);
  assert.equal((await f.edit(row.id)).data.code,'CONVERSATION_BUSY');
  r['creationBusy']=false;r['pendingSessions'].clear();r['pendingDesks'].clear();
 }
 assert.deepEqual(await readFile(f.file),before);
 // Start a fresh header, then model the process gap with the real HeaderChat still alive.
 await r.startChat({deskId:0,key:'edit-header-start-2'});
 await r.cleanup();const current=f.store.conversation(row.id)!;
 const entry=r.terminal(r.snapshot().desks[0].terminalId!),bytes=await readFile(f.file);
 assert.equal((await f.edit(row.id)).data.code,'CONVERSATION_BUSY');entry.info.state='exited';
 assert.equal((await f.edit(row.id)).data.code,'CONVERSATION_BUSY');
 entry.claudeSessionId=uuid(999);r['desks'][0].claudeSessionId=uuid(999);
 assert.equal((await f.edit(row.id)).data.code,'CONVERSATION_BUSY');assert.deepEqual(await readFile(f.file),bytes);
 r.stopChat(0);assert.equal(f.store.conversation(row.id)!.sessions.length,current.sessions.length);
 const ptyRow=await f.saved('personal',1,100);
 r['desks'][2].claudeSessionId=uuid(100);
 const pty=await r.reopen({deskId:2,key:'edit-pty-resume-1',resume:true});
 const ptyBytes=await readFile(f.file);assert.equal((await f.edit(ptyRow.id)).data.code,'CONVERSATION_BUSY');
 r.stop(pty.id);r.terminal(pty.id).stoppingPty=true;
 assert.equal((await f.edit(ptyRow.id)).data.code,'CONVERSATION_BUSY');
 f.ptys.at(-1)!.exit();assert.deepEqual(await readFile(f.file),ptyBytes);
});

test('busy header allows past session deletion, but current and elsewhere running past sessions are refused',async t=>{
 const f=await fixture(t),r=f.runtime,row=await f.saved('header',0);
 await r.startChat({deskId:0,key:'edit-header-session-new'});await r.cleanup();
 let history=(await f.call(`/${row.id}/history`)).data;
 const current=history.sections.at(-1).sessionKey;
 const past=history.sections[0].sessionKey;
 assert.equal((await f.call(`/${row.id}/sessions/delete`,{sessionKey:current})).data.code,'CURRENT_SESSION');
 r['desks'][2].claudeSessionId=uuid(10);
 const pty=await r.reopen({deskId:2,key:'edit-past-running-1',resume:true});
 const before=await readFile(f.file);
 assert.equal((await f.call(`/${row.id}/sessions/delete`,{sessionKey:past})).data.code,'CONVERSATION_BUSY');assert.deepEqual(await readFile(f.file),before);
 r.stop(pty.id);f.ptys.at(-1)!.exit();
 const result=await f.call(`/${row.id}/sessions/delete`,{sessionKey:past});assert.equal(result.status,200);assert.equal(result.data.conversation.sessionCount,1);
 assert.equal(r.terminal(r.snapshot().desks[0].terminalId!).info.state,'running');
});

for(const fails of [false,true])test(`edit reservations block resume and release after ${fails?'failure':'success'}`,async t=>{
 const f=await fixture(t),r=f.runtime,row=await f.saved();
 const entered=gate(),blocked=gate(),remove=f.store.removeConversation.bind(f.store);
 f.store.removeConversation=async(...args)=>{entered.release();await blocked.promise;if(fails)throw new ConversationStoreError('WRITE_FAILED');return remove(...args);};
 const editing=f.edit(row.id);await entered.promise;
 assert.equal(r['pendingSessions'].size,1);
 await assert.rejects(r.startDeskChat({deskId:1,runId:r.snapshot().desks[1].chat!.runId,key:'edit-resume-blocked',conversationId:row.id}),{code:'SESSION_RUNNING'});
 assert.equal(f.processes.length,0);blocked.release();const result=await editing;
 assert.equal(result.status,fails?503:200);assert.equal(r['pendingSessions'].size,0);
 if(fails)await r.startDeskChat({deskId:1,runId:r.snapshot().desks[1].chat!.runId,key:'edit-resume-released',conversationId:row.id});
});

for(const mode of ['run','desk','session','readonly'] as const)test(`last synchronous edit check rejects changed ${mode} without writing`,async t=>{
 const f=await fixture(t),r=f.runtime,row=await f.saved(),entered=gate(),blocked=gate(),rebind=f.store.rebind.bind(f.store);
 f.store.rebind=async(...args)=>{entered.release();await blocked.promise;return rebind(...args);};
 const editing=f.edit(row.id,'rebind',{deskId:2});await entered.promise;
 try{
  if(mode==='run'){
   await r.startDeskChat({deskId:1,runId:r.snapshot().desks[1].chat!.runId,key:'edit-last-check-run',target:{kind:'desk',projectId:null},newConversation:true});
   const entry=r.terminal(r.snapshot().desks[1].terminalId!);entry.personalSessionId=uuid(10);
  }else if(mode==='desk')r['desks'][2].provider='codex';
  else if(mode==='session')await f.store.appendSession(row.id,{id:uuid(11),provider:'claude-code',autoStarted:false},{expectedCurrentId:uuid(10)});
  else r['layoutReadOnly']=true;
  const before=await readFile(f.file);blocked.release();const result=await editing;
  assert.equal(result.data.code,{run:'CONVERSATION_BUSY',desk:'NOT_LINKABLE',session:'CONVERSATION_CHANGED',readonly:'READ_ONLY'}[mode]);assert.deepEqual(await readFile(f.file),before);assert.equal(r['pendingSessions'].size,0);
 }finally{blocked.release();await editing;}
});

test('personal rebind changes only desk, no-op avoids write, target runs survive and old snapshot loses ID',async t=>{
 const f=await fixture(t),r=f.runtime,row=await f.saved();
 const runId=r.snapshot().desks[1].chat!.runId;
 await r.startDeskChat({deskId:1,runId,key:'edit-snapshot-personal',conversationId:row.id});r.stopDeskChat(1,runId);
 assert.equal(r.snapshot().desks[1].conversationId,row.id);
 await r.startDeskChat({deskId:2,runId:r.snapshot().desks[2].chat!.runId,key:'edit-other-personal',target:{kind:'desk',projectId:null},newConversation:true});
 const active=r.snapshot().desks[2].terminalId,before=await readFile(f.file);
 assert.equal((await f.edit(row.id,'rebind',{deskId:1})).status,200);assert.deepEqual(await readFile(f.file),before);
 const result=await f.edit(row.id,'rebind',{deskId:2});assert.equal(result.status,200);
 assert.deepEqual(f.store.conversation(row.id),{...row,deskId:2});assert.equal(r.snapshot().desks[1].conversationId,undefined);
 assert.equal(r.snapshot().desks[2].terminalId,active);assert.equal(r.terminal(active!).info.state,'running');
 await assert.rejects(r.startDeskChat({deskId:1,runId:r.snapshot().desks[1].chat!.runId,key:'edit-old-desk-resume',conversationId:row.id}),/저장된 대화를 확인할 수 없어요/);
 r.stopDeskChat(2,r.snapshot().desks[2].chat!.runId);
 await r.startDeskChat({deskId:2,runId:r.snapshot().desks[2].chat!.runId,key:'edit-new-desk-resume',conversationId:row.id});
});

test('personal targets reject missing, header, project, provider, folder and empty rows before busy',async t=>{
 const f=await fixture(t),r=f.runtime,row=await f.saved();
 const original={...r['desks'][2]},project={id:'project',name:'P',rootCwd:f.dir};r['projects']=[project];
 for(const fields of [{header:true},{projectId:'project'},{provider:'codex' as const},{projectCwd:'/other'},{projectCwd:undefined}]){
  Object.assign(r['desks'][2],fields);const before=await readFile(f.file);r['creationBusy']=true;
  assert.equal((await f.edit(row.id,'rebind',{deskId:2})).data.code,'NOT_LINKABLE');assert.deepEqual(await readFile(f.file),before);r['creationBusy']=false;r['desks'][2]={...original};
 }
 r['desks']=r['desks'].filter(d=>d.id!==3);assert.equal((await f.edit(row.id,'rebind',{deskId:3})).data.code,'NOT_LINKABLE');
 assert.equal((await f.edit(row.id,'rebind',{projectId:'project'})).data.code,'INVALID');
 const empty=await f.store.create({kind:'personal',projectId:null,deskId:1,provider:'claude-code',cwd:f.dir});
 assert.equal((await f.edit(empty.id,'rebind',{deskId:2})).data.code,'NOT_LINKABLE');
});

for(const orphan of [null,'removed-project'])test(`orphan header ${orphan} rebind preserves metadata and next session joins it`,async t=>{
 const f=await fixture(t),r=f.runtime,row=await f.saved('header',3,10,orphan),project={id:uuid(500),name:'P',rootCwd:f.dir};
 r['projects']=[project];Object.assign(r['desks'][0],{projectId:project.id});
 const result=await f.edit(row.id,'rebind',{projectId:project.id});assert.equal(result.status,200);
 assert.deepEqual(f.store.conversation(row.id),{...row,projectId:project.id});
 await r.startChat({deskId:0,key:'edit-rebound-header-new'});await r.cleanup();
 assert.equal(f.store.snapshot().conversations.length,1);assert.equal(f.store.conversation(row.id)!.sessions.length,2);
});

test('header linkage conditions, conflicts and target activity obey precedence; different folders rebind but cannot resume',async t=>{
 const f=await fixture(t),r=f.runtime,row=await f.saved('header',3),project={id:uuid(500),name:'P',rootCwd:f.dir};
 r['projects']=[project];Object.assign(r['desks'][0],{projectId:project.id});
 assert.equal((await f.edit(row.id,'rebind',{projectId:'missing'})).data.code,'NOT_LINKABLE');
 const linked=await f.saved('header',1,11);Object.assign(r['desks'][1],{header:true});
 assert.equal((await f.edit(linked.id,'rebind',{projectId:project.id})).data.code,'NOT_LINKABLE');
 const existing=await f.saved('header',0,12,project.id),bytes=await readFile(f.file);r['creationBusy']=true;
 assert.equal((await f.edit(row.id,'rebind',{projectId:project.id})).data.code,'HEADER_EXISTS');assert.deepEqual(await readFile(f.file),bytes);r['creationBusy']=false;
 assert.equal((await f.edit(existing.id,'rebind',{projectId:project.id})).data.code,'NOT_LINKABLE');
 await f.store.removeConversation(existing.id);
 await r.startChat({deskId:0,key:'edit-target-header-run'});await r.cleanup();
 // Remove the saved target through the store only to reproduce an active unsaved header.
 const target=f.writer.projectHeaderId(project.id)!;await f.store.removeConversation(target);
 assert.equal((await f.edit(row.id,'rebind',{projectId:project.id})).data.code,'CONVERSATION_BUSY');r.stopChat(0);
 const other=join(f.dir,'other');await mkdir(other);r['desks'][0].projectCwd=other;
 assert.equal((await f.edit(row.id,'rebind',{projectId:project.id})).status,200);
 await assert.rejects(r.startChat({deskId:0,key:'edit-rebound-different-cwd',target:{kind:'header',projectId:project.id,runId:r.snapshot().desks[0].terminalId??null},conversationId:row.id}),/작업 폴더/);
});

test('deleting stopped resumed personal removes snapshot ID even with protected store and no full-store copy',async t=>{
 const f=await fixture(t),r=f.runtime,row=await f.saved(),runId=r.snapshot().desks[1].chat!.runId;
 await r.startDeskChat({deskId:1,runId,key:'edit-delete-snapshot',conversationId:row.id});r.stopDeskChat(1,runId);
 assert.equal((await f.edit(row.id)).status,200);r['layoutReadOnly']=true;
 f.store.snapshot=()=>{throw Error('snapshot must only query binding');};
 assert.equal(r.snapshot().desks[1].conversationId,undefined);
});

test('session reservations are all-or-nothing and release only keys owned by the edit',async t=>{
 const f=await fixture(t),row=await f.saved(),r=f.runtime;
 await f.store.appendSession(row.id,{id:uuid(11),provider:'claude-code',autoStarted:false},{expectedCurrentId:uuid(10)});
 const owned='claude-code:'+uuid(11),unrelated='codex:'+uuid(999);r['pendingSessions'].add(owned);
 const before=await readFile(f.file);assert.equal((await f.edit(row.id)).data.code,'CONVERSATION_BUSY');
 assert.deepEqual([...r['pendingSessions']],[owned]);assert.deepEqual(await readFile(f.file),before);r['pendingSessions'].clear();
 const entered=gate(),blocked=gate(),remove=f.store.removeConversation.bind(f.store);
 f.store.removeConversation=async(...args)=>{entered.release();await blocked.promise;return remove(...args);};
 const editing=f.edit(row.id);await entered.promise;r['pendingSessions'].add(unrelated);assert.equal(r['pendingSessions'].size,3);
 blocked.release();assert.equal((await editing).status,200);assert.deepEqual([...r['pendingSessions']],[unrelated]);
});

test('header resume retains conversation ownership when its current session and desk have changed',async t=>{
 const f=await fixture(t),r=f.runtime,row=await f.saved('header',0);
 await r.startChat({deskId:0,key:'edit-header-entry-owner',target:{kind:'header',projectId:null,runId:null},conversationId:row.id});await r.cleanup();
 const entry=r.terminal(r.snapshot().desks[0].terminalId!);assert.equal(entry.conversationId,row.id);
 entry.claudeSessionId=uuid(999);r['desks'][0].header=false;
 const before=await readFile(f.file);assert.equal((await f.edit(row.id)).data.code,'CONVERSATION_BUSY');assert.deepEqual(await readFile(f.file),before);
});
