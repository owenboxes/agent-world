import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdtemp,realpath,writeFile,readFile,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WebSocket} from 'ws';
import {RuntimeManager,ConversationTargetError,type PtyHandle} from '../backend/runtime.js';
import {runtimeRequest,attachRuntimeSockets} from '../backend/workplace-api.js';
import {ConversationStoreError} from '../backend/conversation-store.js';
import {defaultDesks,type ProviderId} from '../shared/workplace.js';
import type {ChatSpawn} from '../backend/header-chat.js';

const uuid=(n:number)=>`00000000-0000-0000-0000-${n.toString(16).padStart(12,'0')}`;
const key=(n:string)=>'conversation-target-'+n;
const changed=(error:unknown)=>error instanceof ConversationTargetError&&error.code==='TARGET_CHANGED';
const running=(error:unknown)=>error instanceof ConversationTargetError&&error.code==='SESSION_RUNNING';
const header=(runId:string|null=null,projectId:string|null=null)=>({kind:'header',projectId,runId});
const personal=(projectId:string|null=null)=>({kind:'desk',projectId});

const prepareExpected=(runtime:RuntimeManager,deskId=1)=>{
 const desk=runtime.snapshot().desks[deskId];
 return {provider:desk.provider??null,cwd:desk.projectCwd??null,projectId:desk.projectId??null,terminalId:desk.terminalId??null,runId:runtime['deskChatRunIds'].get(deskId)??null};
};

for(const field of ['provider','cwd','projectId','terminalId','runId'] as const)test(`prepare rejects stale expected ${field} before and after asynchronous folder checks`,async t=>{
 const f=await fixture(t,'codex'),r=f.runtime;
 const input={deskId:1,provider:'codex',cwd:f.dir,key:key('prepare-stale-'+field),expected:prepareExpected(r)};
 const before=r.snapshot();
 await assert.rejects(r.prepareDeskChat({...input,expected:{...input.expected,[field]:'changed'}}),changed);assert.deepEqual(r.snapshot(),before);
 const pending=r.prepareDeskChat(input);
 if(field==='runId')r['deskChatRunIds'].set(1,'changed');
 else if(field==='cwd')r['desks'][1].projectCwd=f.dir+'-changed';
 else if(field==='provider')r['desks'][1].provider='antigravity';
 else r['desks'][1][field]='changed';
 const concurrent=r.snapshot();await assert.rejects(pending,changed);assert.deepEqual(r.snapshot(),concurrent);
 assert.equal(r['pendingDesks'].has(1),false);assert.equal(f.processes.length,0);assert.equal(f.ptys.length,0);
});

for(const provider of ['codex','claude-code','antigravity'] as const)test(`prepare ${provider} keeps history and defers execution to existing start/send`,async t=>{
 const f=await fixture(t,provider),r=f.runtime;
 const saved=await f.saved('personal',1),oldRun=r.snapshot().desks[1].chat!.runId;
 let changes=0;r.events.on('change',()=>changes++);
 const result=await r.prepareDeskChat({deskId:1,provider,cwd:f.dir,key:key('prepare-history'),expected:prepareExpected(r)});
 assert.equal(changes,1);assert.notEqual(result.runId,oldRun);assert.equal(result.snapshot.desks[1].chat!.runId,result.runId);
 assert.equal(f.ptys.length,0);assert.equal(f.processes.length,0);assert.equal(f.store.snapshot().conversations.length,1);assert.deepEqual(f.store.conversation(saved.id),saved);
 const started=await r.startDeskChat({deskId:1,runId:result.runId,key:key('prepared-start'),newConversation:true,target:personal()});
 assert.equal(started.id,result.runId);assert.equal(f.processes.length,provider==='claude-code'?1:0);
 r.sendDeskChat({deskId:1,runId:result.runId,text:'first message',key:key('prepared-send'),target:personal()});assert.equal(f.processes.length,1);assert.equal(f.processes[0].lines.length,1);
 r.stopDeskChat(1,result.runId);
 await r.cleanup();
 const oldEntry=r.terminal(result.runId),rows=f.store.snapshot().conversations.length,kills=f.processes[0].kills,lines=f.processes[0].lines.length;
 const next=await r.prepareDeskChat({deskId:1,provider,cwd:f.dir,key:key('prepare-ended'),expected:prepareExpected(r)});
 assert.notEqual(next.runId,result.runId);assert.equal(next.snapshot.desks[1].terminalId,undefined);assert.equal(next.snapshot.desks[1].conversationId,undefined);
 assert.equal(r.terminal(result.runId),oldEntry);assert.equal(f.store.snapshot().conversations.length,rows);assert.equal(f.processes.length,1);assert.equal(f.ptys.length,0);assert.equal(f.processes[0].kills,kills);assert.equal(f.processes[0].lines.length,lines);
});

for(const provider of ['codex','claude-code','antigravity'] as const)test(`prepare rejects a live idle ${provider} chat even when its entry says exited`,async t=>{
 const f=await fixture(t,provider),r=f.runtime,runId=r.snapshot().desks[1].chat!.runId;
 await r.startDeskChat({deskId:1,runId,key:key('idle-prepare-start')});
 const entry=r.terminal(runId);assert.equal(entry.deskChat!.snapshot().state,'idle');entry.info.state='exited';
 const input={deskId:1,provider,cwd:f.dir,key:key('idle-prepare-reject'),expected:prepareExpected(r)},before=r.snapshot();
 const kills=f.processes.reduce((sum,p)=>sum+p.kills,0),lines=f.processes.reduce((sum,p)=>sum+p.lines.length,0),processes=f.processes.length;
 await assert.rejects(r.prepareDeskChat(input),/사용 중/);assert.deepEqual(r.snapshot(),before);
 assert.equal(f.processes.length,processes);assert.equal(f.processes.reduce((sum,p)=>sum+p.kills,0),kills);assert.equal(f.processes.reduce((sum,p)=>sum+p.lines.length,0),lines);assert.equal(f.ptys.length,0);
 entry.info.state='running';r.stopDeskChat(1,runId);
});

async function fixture(t:TestContext,provider:ProviderId='claude-code'){
 const dir=await realpath(await mkdtemp(join(tmpdir(),'conversation-target-'))),layoutFile=join(dir,'workplace.json');
 const desks=defaultDesks();
 for(const id of [0,1,2])Object.assign(desks[id],{provider,projectCwd:dir,...(id===0&&provider==='claude-code'?{header:true}:{})});
 await writeFile(layoutFile,JSON.stringify({version:2,projects:[],desks}));
 const processes:{child:ReturnType<ChatSpawn>;args:string[];lines:string[];kills:number}[]=[],ptys:{args:string[];exit:()=>void}[]=[];
 let fail=false,delayExit=false;
 const runtime=new RuntimeManager({layoutFile,defaultCwd:dir,
  usageLimits:{spawn:()=>{throw Error('no limits CLI');}},
  providers:[{id:provider,name:provider,file:'fixture.exe',args:[]}],
  chatSpawn:(_file,args)=>{
   if(fail)throw Error('fake launch failure');
   const lines:string[]=[],stdin=new PassThrough(),p={child:null as unknown as ReturnType<ChatSpawn>,args,lines,kills:0};
   p.child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),stdin,kill(){p.kills++;if(!delayExit){p.child.emit('exit',0);p.child.emit('close',0);}return true;}});
   stdin.on('data',line=>lines.push(line.toString()));processes.push(p);return p.child;
  },
  spawn:(_file,args)=>{
   let ended:((event:{exitCode:number})=>void)|undefined;
   ptys.push({args,exit:()=>ended?.({exitCode:0})});
   return{write(){},resize(){},kill(){},onData:()=>({dispose(){}}),onExit(fn){ended=fn;return{dispose(){}};}} satisfies PtyHandle;
  }});
 await runtime.initialize();await runtime.cleanup();
 // Mock PTYs must never register readers for the user's CLI transcript directory.
 runtime['claudeTokens'].register=()=>{};runtime['codexTokens'].register=()=>{};
 const writer=runtime['headerConversations']!,store=writer['store'];
 let clock=Date.parse('2026-11-30T00:00:00.000Z');Object.defineProperty(store,'now',{value:()=>new Date(clock)});
 t.after(async()=>{
  runtime.close();await runtime.cleanup();
  await Promise.all([...runtime['chats'].values()].map(chat=>chat['usageWrites']));
  await rm(dir,{recursive:true,force:true});
 });
 const line=(value:unknown)=>processes.at(-1)!.child.stdout.emit('data',JSON.stringify(value)+'\n');
 const saved=async(kind:'header'|'personal'='header',deskId=0,sessionId=uuid(1))=>{
  const row=await store.create({kind,projectId:null,deskId,provider,cwd:dir});
  await store.appendSession(row.id,{provider,id:sessionId,autoStarted:false},{expectedCurrentId:null});return store.conversation(row.id)!;
 };
 return{runtime,writer,store,dir,layoutFile,processes,ptys,line,saved,
  tick:()=>{clock+=1000;},fail:()=>{fail=true;},recover:()=>{fail=false;},delayExit:()=>{delayExit=true;}};
}

test('targets reject changed header and personal start/send/stop without input or stop side effects',async t=>{
 const f=await fixture(t),r=f.runtime,runId=r.snapshot().desks[1].chat!.runId;
 for(const target of [header(null,'other-project'),header(uuid(99))])await assert.rejects(r.startChat({deskId:0,key:key('bad-start'),target,newConversation:true}),changed);
 r['desks'][0].header=false;await assert.rejects(r.startChat({deskId:0,key:key('bad-header-kind'),target:header(),newConversation:true}),changed);r['desks'][0].header=true;
 await r.startChat({deskId:0,key:key('header-start'),target:header(),newConversation:true});
 const terminalId=r.snapshot().desks[0].terminalId!,p=f.processes[0];
 for(const target of [header(terminalId,'changed-project'),header(uuid(99))]){
  assert.throws(()=>r.sendChat({deskId:0,text:'x',key:key('bad-send'),target}),changed);
  assert.throws(()=>r.stopChat(0,target),changed);
 }
 r['desks'][0].header=false;
 assert.throws(()=>r.sendChat({deskId:0,text:'x',key:key('kind-send'),target:header(terminalId)}),changed);
 assert.throws(()=>r.stopChat(0,header(terminalId)),changed);r['desks'][0].header=true;
 assert.equal(p.lines.length,0);assert.equal(p.kills,0);
 assert.deepEqual(r.sendChat({deskId:0,text:'accepted',key:key('header-send'),target:header(terminalId)}),{ok:true});
 r.stopChat(0,header(terminalId));assert.equal(p.lines.length,1);assert.equal(p.kills,1);
 for(const target of [personal('other-project')])await assert.rejects(r.startDeskChat({deskId:1,runId,key:key('personal-bad-start'),target,newConversation:true}),changed);
 await assert.rejects(r.startDeskChat({deskId:1,runId:uuid(99),key:key('personal-bad-run'),target:personal(),newConversation:true}),changed);
 r['desks'][1].header=true;
 await assert.rejects(r.startDeskChat({deskId:1,runId,key:key('personal-bad-kind'),target:personal(),newConversation:true}),changed);r['desks'][1].header=false;
 await r.startDeskChat({deskId:1,runId,key:key('personal-start'),target:personal(),newConversation:true});
 const other=f.processes.at(-1)!;
 for(const input of [{target:personal('changed'),runId},{target:personal(),runId:uuid(99)}]){
  assert.throws(()=>r.sendDeskChat({deskId:1,text:'x',key:key('bad-personal-send'),...input}),changed);
  assert.throws(()=>r.stopDeskChat(1,input.runId,input.target),changed);
 }
 r['desks'][1].header=true;
 assert.throws(()=>r.sendDeskChat({deskId:1,runId,text:'x',key:key('bad-personal-kind'),target:personal()}),changed);
 assert.throws(()=>r.stopDeskChat(1,runId,personal()),changed);r['desks'][1].header=false;
 assert.equal(other.lines.length,0);assert.equal(other.kills,0);
 r.sendDeskChat({deskId:1,runId,text:'accepted',key:key('personal-send'),target:personal()});
 r.stopDeskChat(1,runId,personal());assert.equal(other.lines.length,1);assert.equal(other.kills,1);
});

test('new fields validate presence, exact target keys and exactly one explicit start intent',async t=>{
 const f=await fixture(t),r=f.runtime,runId=r.snapshot().desks[1].chat!.runId;
 const malformed=[null,[],{},'header',{kind:'header',projectId:null},{...header(),extra:true},{...header(),projectId:''},{...header(),projectId:'p'.repeat(201)},{...header(),runId:''},{...header(),runId:'r'.repeat(101)}];
 for(const target of malformed)await assert.rejects(r.startChat({deskId:0,key:key('invalid'),target,newConversation:true}),e=>!changed(e));
 for(const fields of [{target:header()},{target:header(),resume:false},{target:header(),newConversation:false},{target:header(),newConversation:null},{target:header(),newConversation:true,resume:true},{target:header(),conversationId:uuid(1),newConversation:true},{target:header(),conversationId:null},{conversationId:uuid(1)},{newConversation:true}]){
  await assert.rejects(r.startChat({deskId:0,key:key('invalid-intent'),...fields}));
 }
 for(const fields of [{target:null,newConversation:true},{target:personal()},{target:{...personal(),runId},newConversation:true},{target:personal(),newConversation:false},{target:personal(),conversationId:uuid(1),newConversation:true},{newConversation:true}]){
  await assert.rejects(r.startDeskChat({deskId:1,runId,key:key('invalid-personal'),...fields}));
 }
 for(const target of [null,header(),{...header(uuid(1)),extra:1}]){
  assert.throws(()=>r.sendChat({deskId:0,text:'x',key:key('invalid-send'),target}));assert.throws(()=>r.stopChat(0,target));
 }
 for(const target of [null,{},[],{...personal(),extra:1},{kind:'desk',projectId:''}]){
  assert.throws(()=>r.sendDeskChat({deskId:1,runId,text:'x',key:key('invalid-desk-send'),target}));assert.throws(()=>r.stopDeskChat(1,runId,target));
 }
 assert.equal(f.processes.length,0);assert.equal(f.ptys.length,0);
});

test('targeted starts return cached results after reassignment and canonicalize target key order',async t=>{
 const f=await fixture(t),r=f.runtime;
 const input={deskId:0,key:key('idempotent'),target:header(),newConversation:true};
 const first=await r.startChat(input);
 r['desks'][0].header=false;r['desks'][0].projectId=uuid(9);
 assert.deepEqual(await r.startChat({...input,target:{runId:null,projectId:null,kind:'header'}}),first);
 await assert.rejects(r.startChat({...input,target:header(null,uuid(9))}),/이미 사용한 실행 키/);
 await assert.rejects(r.startChat({...input,newConversation:undefined,resume:true}),/이미 사용한 실행 키/);
 assert.equal(f.processes.length,1);
 const runId=r.snapshot().desks[1].chat!.runId,personalInput={deskId:1,runId,key:key('personal-idempotent'),target:personal(),newConversation:true};
 const second=await r.startDeskChat(personalInput);r.stopDeskChat(1,runId);r['desks'][1].header=true;
 assert.deepEqual(await r.startDeskChat({...personalInput,target:{projectId:null,kind:'desk'}}),second);
 await assert.rejects(r.startDeskChat({...personalInput,target:personal(uuid(2))}),/이미 사용한 실행 키/);
});

test('legacy requests retain their launch hashes, validation order, args and ignored fields',async t=>{
 const f=await fixture(t),r=f.runtime;
 await r.startChat({deskId:0,key:key('legacy-header')});
 const expected=createHash('sha256').update(JSON.stringify(['chat',0,false,'unknown',undefined])).digest('hex');
 assert.equal(r['launches'].get(key('legacy-header'))!.hash,expected);
 assert.ok(f.processes[0].args.includes('--session-id'));assert.ok(!f.processes[0].args.includes('--resume'));
 const runId=r.snapshot().desks[1].chat!.runId;
 await r.startDeskChat({deskId:1,runId,key:key('legacy-personal')});
 assert.equal(r['launches'].get(key('legacy-personal'))!.hash,createHash('sha256').update(JSON.stringify(['desk-chat',1,runId])).digest('hex'));
 r.stopDeskChat(1,runId);
 await assert.rejects(r.startDeskChat({deskId:1,runId,key:key('legacy-personal')}),/현재 실행 ID/);
});

for(const field of ['header','provider','projectId','projectCwd','terminalId'] as const)test(`header launch rechecks ${field} after async preparation and clears reservations/settings`,async t=>{
 const f=await fixture(t),r=f.runtime;
 r['providers'][0].args=['--dangerously-skip-permissions'];
 const hooks=join(f.dir,'hooks');await mkdir(hooks);const source=join(hooks,'claude-approval.cjs');await writeFile(source,'// fixture');
 r['options'].hookScript=source;r.configureHookUrl('http://127.0.0.1:4310');
 const initialized=r.rotation.initialize.bind(r.rotation);let release!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;}),ready=new Promise<void>(resolve=>{entered=resolve;});
 r.rotation.initialize=async()=>{entered();await gate;return initialized();};
 const before={...r['desks'][0]},starting=r.startChat({deskId:0,key:key('prepare-'+field),target:header(),newConversation:true});
 await ready;assert.equal(r['hookCleanup'].size,1);
 // These ownership fields cannot all be changed through public APIs while pendingDesks is held.
 Object.assign(r['desks'][0],{[field]:field==='header'?false:field==='provider'?'codex':field==='terminalId'?uuid(2):'changed'});
 release();
 await assert.rejects(starting,changed);await r.cleanup();
 assert.equal(f.processes.length,0);assert.equal(r['hookCleanup'].size,0);assert.equal(r['pendingDesks'].size,0);assert.equal(r['pendingSessions'].size,0);
 Object.assign(r['desks'][0],before);for(const name of Object.keys(r['desks'][0]))if(!Object.hasOwn(before,name))delete (r['desks'][0] as unknown as Record<string,unknown>)[name];
 await r.startChat({deskId:0,key:key('prepare-retry-'+field),target:header(),newConversation:true});assert.equal(f.processes.length,1);
});

test('moved project header resumes the stored last session without creating another row or session',async t=>{
 const f=await fixture(t),r=f.runtime,project={id:uuid(900),name:'fixture',rootCwd:f.dir};
 r['projects'].push(project);r['desks'][0].projectId=project.id;
 const row=await f.store.create({kind:'header',projectId:project.id,deskId:0,provider:'claude-code',cwd:f.dir});
 await f.store.appendSession(row.id,{id:uuid(1),provider:'claude-code',autoStarted:false},{expectedCurrentId:null});
 await f.store.appendSession(row.id,{id:uuid(2),provider:'claude-code',autoStarted:true},{expectedCurrentId:uuid(1)});
 r['desks'][1].projectId=project.id;r['desks'][1].claudeSessionId=uuid(99);await r.setHeader(1,project.id);
 await r.startChat({deskId:1,key:key('moved-resume'),target:header(null,project.id),conversationId:row.id.toUpperCase()});await r.cleanup();
 const args=f.processes[0].args;assert.equal(args[args.indexOf('--resume')+1],uuid(2));
 assert.equal(r.snapshot().desks[1].claudeSessionId,uuid(2));assert.equal(r.snapshot().desks[1].conversationId,row.id);
 assert.equal(f.store.snapshot().conversations.length,1);assert.equal(f.store.conversation(row.id)!.sessions.length,2);
});

test('explicit new header conversation appends a fresh session to its existing header row without resume',async t=>{
 const f=await fixture(t),row=await f.saved();
 await f.runtime.startChat({deskId:0,key:key('new-header-session'),target:header(),newConversation:true});await f.runtime.cleanup();
 assert.ok(!f.processes[0].args.includes('--resume'));assert.ok(f.processes[0].args.includes('--session-id'));
 const rows=f.store.snapshot().conversations;assert.equal(rows.length,1);assert.equal(rows[0].id,row.id);assert.equal(rows[0].sessions.length,2);
});

for(const mode of ['missing','personal','project','empty','folder','read-only'] as const)test(`header stored resume refuses ${mode} without spawning`,async t=>{
 const f=await fixture(t),r=f.runtime;
 const row=await f.store.create({kind:mode==='personal'?'personal':'header',projectId:mode==='project'?uuid(999):null,deskId:0,provider:'claude-code',cwd:mode==='folder'?join(f.dir,'other'):f.dir});
 if(mode!=='empty')await f.store.appendSession(row.id,{id:uuid(1),provider:'claude-code',autoStarted:false},{expectedCurrentId:null});
 // A project row also verifies the folder-specific error independently of orphan row selection.
 if(mode==='folder'){r['projects'].push({id:uuid(999),name:'fixture',rootCwd:f.dir});r['desks'][0].projectId=uuid(999);await f.store.rebind(row.id,{projectId:uuid(999)});}
 if(mode==='read-only')r['layoutReadOnly']=true;
 await assert.rejects(r.startChat({deskId:0,key:key('invalid-row-'+mode),target:header(null,r['desks'][0].projectId??null),conversationId:mode==='missing'?uuid(99):row.id}),mode==='folder'?/작업 폴더가 달라졌어요/:/저장된 대화를 확인할 수 없어요/);
 assert.equal(f.processes.length,0);
});

for(const kind of ['header','personal'] as const)for(const field of ['customName','lastUsedAt','sessions','cwd'] as const)test(`${kind} resume compares only binding and last-session identity: ${field}`,async t=>{
 const f=await fixture(t),r=f.runtime,deskId=kind==='header'?0:1,row=await f.saved(kind,deskId);
 const read=f.writer.personal.bind(f.writer);let count=0;
 f.writer.personal=id=>{
  const copy=read(id);
  if(++count===1)queueMicrotask(()=>{
   const live=f.store['value'].conversations[0];
   if(field==='customName')live.customName='renamed';if(field==='lastUsedAt')live.lastUsedAt='2026-11-30T01:00:00.000Z';
   if(field==='sessions')live.sessions.push({id:uuid(2),provider:'claude-code',autoStarted:true});if(field==='cwd')live.cwd=join(f.dir,'changed');
  });return copy;
 };
 const starting=kind==='header'?r.startChat({deskId,key:key('identity'),target:header(),conversationId:row.id}):r.startDeskChat({deskId,runId:r.snapshot().desks[deskId].chat!.runId,key:key('identity'),target:personal(),conversationId:row.id});
 if(field==='sessions'||field==='cwd'){await assert.rejects(starting);assert.equal(f.processes.length,0);}else{await starting;assert.equal(f.processes.length,1);}
});

test('same provider/session is reserved before awaits, released on failure, and blocked across header, personal and PTY',async t=>{
 const f=await fixture(t),r=f.runtime,row=await f.saved();
 r['desks'][1].claudeSessionId=uuid(1);r['desks'][2].claudeSessionId=uuid(1);
 const first=r.startChat({deskId:0,key:key('reserve-first'),target:header(),conversationId:row.id});
 await assert.rejects(r.reopen({deskId:1,key:key('reserve-second'),resume:true}),running);await first;
 await assert.rejects(r.reopen({deskId:0,key:key('same-desk-resume'),resume:true}),running);
 await assert.rejects(r.reopen({deskId:1,key:key('running-header'),resume:true}),running);assert.equal(f.processes.length,1);
 const entry=r.terminal(r.snapshot().desks[0].terminalId!);r.stopChat(0);assert.equal(entry.info.state,'exited');
 await r.reopen({deskId:1,key:key('running-pty-start'),resume:true});assert.equal(f.ptys.length,1);
 await assert.rejects(r.reopen({deskId:2,key:key('running-pty-refuse'),resume:true}),running);
 const pty=r.terminal(r.snapshot().desks[1].terminalId!);pty.info.state='exited';pty.stoppingPty=true;
 await assert.rejects(r.reopen({deskId:2,key:key('stopping-pty-refuse'),resume:true}),running);
 f.ptys[0].exit();await r.reopen({deskId:2,key:key('ended-pty-allow'),resume:true});
 const g=await fixture(t),saved=await g.saved();g.fail();
 await assert.rejects(g.runtime.startChat({deskId:0,key:key('failed-reserve'),target:header(),conversationId:saved.id}));
 assert.equal(g.runtime['pendingSessions'].size,0);g.recover();
 await g.runtime.startChat({deskId:0,key:key('released-reserve'),target:header(),conversationId:saved.id});
});

test('current rotated header ID blocks duplicates while the previous ID and stable target remain usable',async t=>{
 const f=await fixture(t),r=f.runtime;
 await r.startChat({deskId:0,key:key('rotate-start'),target:header(),newConversation:true});
 const target=header(r.snapshot().desks[0].terminalId!),old=r['desks'][0].claudeSessionId!;
 // The runtime rotation callback publishes the current ID on the same desk without changing terminalId.
 const chat=r.chat(0),session={claudeSessionId:uuid(88),previousClaudeSessionIds:[old]};
 await chat['options'].rotation!.persist(session,()=>true,true);
 r['desks'][1].claudeSessionId=uuid(88);
 await assert.rejects(r.reopen({deskId:1,key:key('rotate-current'),resume:true}),running);
 r['desks'][1].claudeSessionId=old;await r.reopen({deskId:1,key:key('rotate-old'),resume:true});
 r.sendChat({deskId:0,text:'same target after rotation',key:key('rotate-send'),target});assert.equal(f.processes[0].lines.length,1);
});

test('a running header holds its session and stopping releases it without a child exit event',async t=>{
 const f=await fixture(t),r=f.runtime;
 await r.startChat({deskId:0,key:key('header-stop-pending'),target:header(),newConversation:true});
 const session=r.snapshot().desks[0].claudeSessionId!;r['desks'][1].claudeSessionId=session;
 await assert.rejects(r.reopen({deskId:1,key:key('header-still-running'),resume:true}),running);
 let exits=0;f.processes[0].child.on('exit',()=>{exits++;});
 f.delayExit();r.stopChat(0);
 assert.equal(exits,0);assert.equal(r.terminal(r.snapshot().desks[0].terminalId!).info.state,'exited');
 await r.reopen({deskId:1,key:key('header-fully-stopped'),resume:true});
 assert.equal(f.ptys.length,1);assert.equal(exits,0);
});

for(const provider of ['claude-code','codex','antigravity'] as const)test(`${provider} resumed personal execution holds its session until process-ended`,async t=>{
 const f=await fixture(t,provider),r=f.runtime,row=await f.saved('personal',1),runId=r.snapshot().desks[1].chat!.runId;
 await r.startDeskChat({deskId:1,runId,key:key('personal-running-'+provider),conversationId:row.id});
 r.sendDeskChat({deskId:1,runId,text:'resume',key:key('personal-running-send-'+provider)});
 if(provider==='codex')f.line({type:'thread.started',thread_id:uuid(1)});
 if(provider==='antigravity')f.line({event:'init',conversation_id:uuid(1)});
 await f.store.rebind(row.id,{deskId:2});const nextRun=r.snapshot().desks[2].chat!.runId;
 await assert.rejects(r.startDeskChat({deskId:2,runId:nextRun,key:key('personal-overlap-'+provider),conversationId:row.id}),running);
 const entry=r.terminal(runId),events=entry.deskChat!.events,emit=events.emit;let ended=false;
 // Delay only the lifecycle event so the runtime's ownership boundary is observable.
 events.emit=function(event,...args){if(event==='process-ended'){ended=true;return true;}return emit.call(this,event,...args);};
 try{
  f.delayExit();r.stopDeskChat(1,runId);assert.equal(ended,true);assert.equal(entry.info.state,'running');
  await assert.rejects(r.startDeskChat({deskId:2,runId:nextRun,key:key('personal-stopping-'+provider),conversationId:row.id}),running);
  assert.equal(f.processes.length,1);
 }finally{events.emit=emit;}
 events.emit('process-ended');assert.equal(entry.info.state,'exited');
 await r.startDeskChat({deskId:2,runId:nextRun,key:key('personal-ended-'+provider),conversationId:row.id});
});

for(const mode of ['write-failed','inactive'] as const)for(const change of ['none','entry','desk'] as const)test(`header rotation ${mode} restores session ownership without overwriting a changed ${change}`,async t=>{
 const f=await fixture(t),r=f.runtime;
 await r.startChat({deskId:0,key:key('restore-start'),target:header(),newConversation:true});await r.cleanup();
 const desk=r['desks'][0],entry=r.terminal(desk.terminalId!),previous=desk.claudeSessionId!,previousEntry=entry.claudeSessionId;
 const session={claudeSessionId:uuid(88),previousClaudeSessionIds:[previous]},persist=r['persist'].bind(r);
 let active=true,calls=0;
 r['persist']=async()=>{
  if(++calls===1){
   if(change==='entry')entry.claudeSessionId=uuid(99);
   if(change==='desk')desk.claudeSessionId=uuid(99);
   if(mode==='write-failed')throw Error('fixture write failure');
   active=false;
  }
 };
 try{
  const saving=r.chat(0)['options'].rotation!.persist(session,()=>active,true);
  if(mode==='write-failed')await assert.rejects(saving,/fixture write failure/);else await saving;
 }finally{r['persist']=persist;}
 assert.equal(desk.claudeSessionId,change==='desk'?uuid(99):previous);
 assert.equal(entry.claudeSessionId,change==='entry'?uuid(99):change==='desk'?session.claudeSessionId:previousEntry);
 if(change==='none'){
  r['desks'][1].claudeSessionId=previous;
  await assert.rejects(r.reopen({deskId:1,key:key('restore-old-owned'),resume:true}),running);
  r['desks'][2].claudeSessionId=session.claudeSessionId;
  await r.reopen({deskId:2,key:key('restore-new-released'),resume:true});assert.equal(f.ptys.length,1);
  assert.ok(f.ptys[0].args.includes(session.claudeSessionId));
 }
});

test('personal targeted preparation rejects reassignment as TARGET_CHANGED and releases the desk',async t=>{
 const f=await fixture(t),r=f.runtime,row=await f.saved('personal',1),read=f.writer.personal.bind(f.writer);
 let first=true;f.writer.personal=id=>{const copy=read(id);if(first){first=false;queueMicrotask(()=>{r['desks'][1].header=true;});}return copy;};
 const runId=r.snapshot().desks[1].chat!.runId;
 await assert.rejects(r.startDeskChat({deskId:1,runId,key:key('personal-prepare'),target:personal(),conversationId:row.id}),changed);
 assert.equal(f.processes.length,0);assert.equal(r['pendingDesks'].size,0);assert.equal(r['pendingSessions'].size,0);
 r['desks'][1].header=false;await r.startDeskChat({deskId:1,runId,key:key('personal-prepare-retry'),target:personal(),conversationId:row.id});
});

test('header snapshot selection matches the writer for projects, orphans and protected stores without cloning all rows',async t=>{
 const f=await fixture(t),r=f.runtime,first=await f.saved('header',0,uuid(1)),last=await f.saved('header',0,uuid(2));
 r['desks'][0].claudeSessionId=uuid(1);
 f.store.snapshot=()=>{throw Error('snapshot must use ID-only lookups');};
 assert.equal(r.snapshot().desks[0].conversationId,first.id);r['desks'][0].claudeSessionId=uuid(99);
 assert.equal(r.snapshot().desks[0].conversationId,last.id);r['layoutReadOnly']=true;
 assert.equal(r.snapshot().desks[0].conversationId,last.id);
 await assert.rejects(r.startChat({deskId:0,key:key('protected-display'),target:header(),conversationId:last.id}),/저장된 대화를 확인할 수 없어요/);
});

for(const provider of ['claude-code','codex','antigravity'] as const)test(`${provider} personal first accepted send touches after confirmed storage and snapshots follow only the shown run`,async t=>{
 const f=await fixture(t,provider),r=f.runtime,deskId=1,runId=r.snapshot().desks[deskId].chat!.runId;
 await r.startDeskChat({deskId,runId,key:key('first-'+provider),target:personal(),newConversation:true});
 assert.equal(r.snapshot().desks[deskId].conversationId,undefined);
 r.sendDeskChat({deskId,runId,text:'first',key:key('send-'+provider),target:personal()});
 const sessionId=provider==='claude-code'?f.processes[0].args.at(f.processes[0].args.indexOf('--session-id')+1)!:uuid(50);
 if(provider==='codex')f.line({type:'thread.started',thread_id:sessionId});if(provider==='antigravity')f.line({event:'init',conversation_id:sessionId});
 const changes:string[]=[];r.events.on('change',()=>{const id=r.snapshot().desks[deskId].conversationId;if(id)changes.push(id);});
 await r.cleanup();const row=f.store.snapshot().conversations[0];
 assert.equal(row.lastUsedAt,'2026-11-30T00:00:00.000Z');assert.equal(r.snapshot().desks[deskId].conversationId,row.id);assert.ok(changes.includes(row.id));
 f.tick();
 if(provider==='claude-code')f.line({type:'result'});
 if(provider==='codex'){f.line({type:'turn.completed'});f.processes.at(-1)!.child.emit('close',0);}
 if(provider==='antigravity'){f.line({event:'result',result:{status:'SUCCESS',conversation_id:sessionId}});f.processes.at(-1)!.child.emit('close',0);}
 r.sendDeskChat({deskId,runId,text:'next',key:key('next-'+provider)});await r.cleanup();
 assert.equal(f.store.conversation(row.id)!.lastUsedAt,'2026-11-30T00:00:01.000Z');
 r.stopDeskChat(deskId,runId,personal());assert.equal(r.snapshot().desks[deskId].conversationId,row.id);
 await r.updateLayout(r.snapshot().desks);assert.ok(!JSON.stringify(JSON.parse(await readFile(f.layoutFile,'utf8'))).includes('conversationId'));
 const next=r.snapshot().desks[deskId].chat!.runId;
 await r.startDeskChat({deskId,runId:next,key:key('next-run-'+provider),target:personal(),newConversation:true});
 assert.equal(r.snapshot().desks[deskId].conversationId,undefined);
});

test('resumed personal IDs remain visible after stop and accepted sends touch without waiting for failed writes',async t=>{
 const f=await fixture(t),r=f.runtime,row=await f.saved('personal',1),runId=r.snapshot().desks[1].chat!.runId;
 await r.startDeskChat({deskId:1,runId,key:key('resume-personal'),target:personal(),conversationId:row.id});
 assert.equal(r.snapshot().desks[1].conversationId,row.id);
 f.store.touch=async()=>{throw new ConversationStoreError('WRITE_FAILED');};
 assert.deepEqual(r.sendDeskChat({deskId:1,runId,text:'accepted',key:key('resume-personal-send')}),{ok:true});
 await r.cleanup();assert.equal(f.store.conversation(row.id)!.lastUsedAt,null);
 r.stopDeskChat(1,runId);assert.equal(r.snapshot().desks[1].conversationId,row.id);
});

test('header touch captures the pre-send session, skips rejected sends, notifications and start/stop, and emits no touch change',async t=>{
 const f=await fixture(t),r=f.runtime;
 await r.startChat({deskId:0,key:key('touch-start'),target:header(),newConversation:true});await r.cleanup();
 const row=f.store.snapshot().conversations[0],id=r['desks'][0].claudeSessionId!;
 assert.equal(row.lastUsedAt,null);r.notifyHeaderChat('app note');await r.cleanup();assert.equal(f.store.conversation(row.id)!.lastUsedAt,null);
 // Finish the application notice before accepting a user turn.
 f.line({type:'result'});
 assert.throws(()=>r.sendChat({deskId:0,text:'',key:key('touch-invalid')}));await r.cleanup();assert.equal(f.store.conversation(row.id)!.lastUsedAt,null);
 let changes=0;r.events.on('change',()=>{changes++;});r.sendChat({deskId:0,text:'user',key:key('touch-user')});const before=changes;
 await r.cleanup();assert.equal(changes,before);assert.equal(f.store.conversation(row.id)!.lastUsedAt,'2026-11-30T00:00:00.000Z');
 assert.equal(f.store.sessionConversationId('claude-code',id),row.id);
 f.tick();r.stopChat(0);await r.cleanup();assert.equal(f.store.conversation(row.id)!.lastUsedAt,'2026-11-30T00:00:00.000Z');
});

test('failed personal saves and project personal chats never expose an unrelated conversation ID',async t=>{
 const f=await fixture(t),r=f.runtime;
 const stale=await f.saved('personal',1);r['desks'][1].claudeSessionId=stale.sessions[0].id;
 f.store.appendSession=async()=>{throw new ConversationStoreError('WRITE_FAILED');};
 let runId=r.snapshot().desks[1].chat!.runId;await r.startDeskChat({deskId:1,runId,key:key('save-fails')});
 r.sendDeskChat({deskId:1,runId,text:'accepted despite storage failure',key:key('save-fails-send')});await r.cleanup();
 assert.equal(r.snapshot().desks[1].conversationId,undefined);r.stopDeskChat(1,runId);
 const project={id:uuid(909),name:'project',rootCwd:f.dir};r['projects'].push(project);r['desks'][1].projectId=project.id;
 runId=r.snapshot().desks[1].chat!.runId;await r.startDeskChat({deskId:1,runId,key:key('project-personal')});
 let touches=0;f.writer.touch=()=>{touches++;};r.sendDeskChat({deskId:1,runId,text:'project',key:key('project-send')});
 assert.equal(touches,0);assert.equal(r.snapshot().desks[1].conversationId,undefined);
});

async function httpFixture(t:TestContext){
 const f=await fixture(t),token='fixture-conversation-target-token';
 const server=createServer((req,res)=>{void runtimeRequest(req,res,new URL(req.url!,'http://localhost').pathname,f.runtime,token);});
 attachRuntimeSockets(server,f.runtime,token);
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
 const post=async(path:string,body:unknown)=>{
  const response=await fetch(base+'/api/workplace/'+path,{method:'POST',headers:{'X-Agent-World-Token':token,Origin:base,'Content-Type':'application/json'},body:JSON.stringify(body)});
  return{status:response.status,body:await response.json()};
 };
 return{...f,server,base,token,post};
}

test('HTTP exposes sanitized 409 codes, preserves 400 and unknown-field behavior, and accepts exact targets',async t=>{
 const f=await httpFixture(t);
 const conflict=await f.post('chat/start',{deskId:0,key:key('http-conflict'),target:header(uuid(99)),newConversation:true});
 assert.deepEqual(conflict,{status:409,body:{error:'대화 대상이 바뀌었어요. 대화 목록을 다시 확인해 주세요.',code:'TARGET_CHANGED'}});
 const personalRun=f.runtime.snapshot().desks[1].chat!.runId;
 for(const [path,body] of [
  ['chat/send',{deskId:0,text:'x',key:key('http-target-send'),target:header(uuid(99))}],
  ['chat/stop',{deskId:0,target:header(uuid(99))}],
  ['desk-chat/start',{deskId:1,runId:personalRun,key:key('http-desk-target-start'),target:personal('other'),newConversation:true}],
  ['desk-chat/send',{deskId:1,runId:uuid(99),text:'x',key:key('http-desk-target-send'),target:personal()}],
  ['desk-chat/stop',{deskId:1,runId:uuid(99),target:personal()}],
 ] as const){const response=await f.post(path,body);assert.equal(response.status,409);assert.equal(response.body.code,'TARGET_CHANGED');}
 assert.equal(f.processes.length,0);assert.equal(f.ptys.length,0);
 for(const target of [null,{...header(),extra:1}]){
  const invalid=await f.post('chat/start',{deskId:0,key:key('http-invalid'),target,newConversation:true});assert.equal(invalid.status,400);assert.deepEqual(Object.keys(invalid.body),['error']);
 }
 assert.equal((await f.post('chat/start',{deskId:0,key:key('http-good'),target:header(),newConversation:true,ignored:true})).status,200);
 const desk=f.runtime.snapshot().desks[0],target=header(desk.terminalId!);
 assert.equal((await f.post('chat/send',{deskId:0,text:'HTTP',key:key('http-send'),target,ignored:true})).status,200);
 const runId=f.runtime.snapshot().desks[1].chat!.runId;
 assert.equal((await f.post('desk-chat/start',{deskId:1,runId,key:key('http-unknown'),newConversation:true,target:personal(),extra:true})).status,400);
 assert.equal((await f.post('chat/stop',{deskId:0,target,ignored:true})).status,200);
 await f.runtime.cleanup();
 f.runtime['desks'][1].claudeSessionId=desk.claudeSessionId;f.runtime['desks'][2].claudeSessionId=desk.claudeSessionId;
 await f.runtime.reopen({deskId:1,key:key('http-session-start'),resume:true});
 const duplicate=await f.post('reopen',{deskId:2,key:key('http-session-duplicate'),resume:true});
 assert.deepEqual(duplicate,{status:409,body:{error:'이 대화가 다른 곳에서 실행 중이에요.',code:'SESSION_RUNNING'}});
 assert.ok(!JSON.stringify([conflict.body,duplicate.body]).includes(desk.claudeSessionId!));assert.ok(!JSON.stringify(duplicate.body).includes(f.dir));
});

test('WebSocket optional runId accepts current or absent, rejects mismatch, duplicate or empty, and keeps an open subscription',async t=>{
 const f=await httpFixture(t);await f.runtime.startChat({deskId:0,key:key('ws-start'),target:header(),newConversation:true});
 const id=f.runtime.snapshot().desks[0].terminalId!;
 for(const [query,accepted] of [['',true],['?runId='+id,true],['?runId='+uuid(99),false],['?runId='+id+'&runId='+id,false],['?runId=',false]] as const){
  const ws=new WebSocket(f.base.replace('http:','ws:')+'/api/workplace/chat/events/0'+query,['agent-world',f.token],{origin:f.base});
  const result=await new Promise<boolean>(resolve=>{ws.once('message',()=>resolve(true));ws.once('error',()=>resolve(false));ws.once('close',()=>resolve(false));});
  assert.equal(result,accepted);if(result){const closed=new Promise<void>(resolve=>ws.once('close',()=>resolve()));ws.close();await closed;}
 }
 const ws=new WebSocket(f.base.replace('http:','ws:')+'/api/workplace/chat/events/0?runId='+id,['agent-world',f.token],{origin:f.base});
 await new Promise<void>(resolve=>ws.once('message',()=>resolve()));
 const next=new Promise<string>(resolve=>ws.once('message',data=>resolve(data.toString())));
 f.runtime['desks'][0].terminalId=uuid(90);f.runtime.chat=()=>{throw Error('open subscriptions must retain their HeaderChat');};
 f.runtime['chats'].get(id)!.note('existing subscription');assert.match(await next,/existing subscription/);
 const closed=new Promise<void>(resolve=>ws.once('close',()=>resolve()));ws.close();await closed;
});
