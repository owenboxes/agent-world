import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HeaderConversations,type HeaderConnection} from '../backend/header-conversations.js';
import {ConversationStore,ConversationStoreError} from '../backend/conversation-store.js';
import {RuntimeManager} from '../backend/runtime.js';
import type {HeaderChat} from '../backend/header-chat.js';
import {defaultDesks,type Desk} from '../shared/workplace.js';
import type {Conversation} from '../shared/conversations.js';

const id=(n:number)=>`00000000-0000-0000-0000-${n.toString(16).padStart(12,'0')}`;
const connection=(n:number,fields:Partial<HeaderConnection>={}):HeaderConnection=>({projectId:id(9000),deskId:0,cwd:'/fixture',sessionId:id(n),autoStarted:false,...fields});
const desk=(n:number,fields:Partial<Desk>={}):Desk=>({id:n,x:0,z:0,provider:'claude-code',header:true,projectCwd:'/fixture',claudeSessionId:id(3),previousClaudeSessionIds:[id(1),id(2)],...fields});
const row=(n:number,fields:Partial<Conversation>={}):Conversation=>({id:id(n),kind:'header',projectId:null,deskId:0,provider:'claude-code',cwd:'/fixture',sessions:[],customName:null,lastUsedAt:null,...fields});

function gate(){let release!:()=>void;const promise=new Promise<void>(resolve=>{release=resolve;});return{promise,release};}

test('touch drains after import and header/personal records, including historical sessions',async t=>{
 const f=await fixture(t),order:string[]=[],importing=f.store.importHeaders.bind(f.store),append=f.store.appendSession.bind(f.store),touch=f.store.touch.bind(f.store);
 f.store.importHeaders=async(...args)=>{order.push('import');return importing(...args);};
 f.store.appendSession=async(...args)=>{order.push('append');return append(...args);};
 f.store.touch=async(...args)=>{order.push('touch');return touch(...args);};
 const opening=f.writer.open([desk(0,{projectId:id(9000)})],[]);
 f.writer.touch('claude-code',id(1));f.writer.record(connection(4));
 f.writer.recordPersonal({deskId:1,provider:'codex',cwd:'/fixture',sessionId:id(5)},{exitedState:false,note(){}});f.writer.touch('codex',id(5));
 await opening;await f.writer.cleanup();
 assert.deepEqual(order,['import','append','append','touch','touch']);
 assert.ok(f.store.snapshot().conversations.every(c=>c.lastUsedAt!==null));
 assert.equal(f.store.snapshot().conversations[0].sessions.at(-1)!.id,id(4));
});

test('touches coalesce pending keys but preserve a request arriving during an in-flight touch and cleanup waits',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);await f.record(1);
 const blocked=gate(),entered=gate(),touch=f.store.touch.bind(f.store);let calls=0;
 f.store.touch=async(...args)=>{calls++;if(calls===1){entered.release();await blocked.promise;}return touch(...args);};
 f.writer.touch('claude-code',id(1));f.writer.touch('claude-code',id(1));await entered.promise;
 f.writer.touch('claude-code',id(1));f.writer.touch('claude-code',id(1));
 let cleaned=false;const cleaning=f.writer.cleanup().then(()=>{cleaned=true;});await Promise.resolve();assert.equal(cleaned,false);
 blocked.release();await cleaning;assert.equal(calls,2);assert.equal(f.writer['touches'].size,0);
});

test('touch overflow drops oldest keys independently from pending connection records',async t=>{
 const f=await fixture(t),blocked=gate(),entered=gate();await f.writer.open([],[]);
 f.store.create=async()=>{entered.release();await blocked.promise;throw new ConversationStoreError('WRITE_FAILED');};
 f.writer.record(connection(1));await entered.promise;
 for(let n=1;n<=1001;n++)f.writer.touch('claude-code',id(n));
 assert.equal(f.writer['touches'].size,1000);assert.equal(f.writer['pending'].length,1);
 assert.equal(f.writer['touches'].has('claude-code:'+id(1)),false);
 assert.equal(f.writer['touches'].has('claude-code:'+id(1001)),true);
 blocked.release();await f.writer.cleanup();assert.equal(f.writer['pending'].length,1);assert.equal(f.writer['touches'].size,1000);
});

test('touch failure is dropped and logged once, without notes or blocking later recordPersonal/record/rename',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);await f.record(1);f.attach();
 f.store.touch=async()=>{throw new ConversationStoreError('WRITE_FAILED');};
 f.writer.touch('claude-code',id(1));await f.writer.cleanup();f.writer.touch('claude-code',id(1));await f.writer.cleanup();
 assert.equal(f.logs.filter(line=>line.endsWith(':WRITE_FAILED')).length,1);assert.equal(f.notes.length,0);assert.equal(f.writer['touches'].size,0);
 f.writer.record(connection(2));f.writer.recordPersonal({deskId:1,provider:'codex',cwd:'/fixture',sessionId:id(3)},{exitedState:false,note(){}});
 await f.writer.cleanup();const rows=f.store.snapshot().conversations;
 assert.equal(rows.length,2);assert.equal(rows[0].sessions.at(-1)!.id,id(2));
 await f.writer.rename(rows[0].id,'still writable');assert.equal(f.store.conversation(rows[0].id)!.customName,'still writable');
});

test('a failed pending connection blocks touches until another save opportunity, at most once per wake',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);await f.record(1);
 const append=f.store.appendSession.bind(f.store);let attempts=0,touches=0;
 f.store.appendSession=async()=>{attempts++;throw new ConversationStoreError('WRITE_FAILED');};
 const touch=f.store.touch.bind(f.store);f.store.touch=async(...args)=>{touches++;return touch(...args);};
 f.writer.record(connection(2));await f.writer.cleanup();assert.equal(attempts,1);
 f.writer.touch('claude-code',id(1));await f.writer.cleanup();assert.equal(attempts,2);assert.equal(touches,0);
 f.store.appendSession=append;f.writer.record(connection(3));await f.writer.cleanup();assert.equal(touches,1);
 assert.deepEqual(f.store.snapshot().conversations[0].sessions.map(s=>s.id),[id(1),id(2),id(3)]);
});

test('missing touch targets do not write and late historical session touches use monotonic store time',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);await f.record(1);const row=f.store.snapshot().conversations[0];
 const bytes=await fs.readFile(f.file);f.writer.touch('codex',id(99));await f.writer.cleanup();assert.deepEqual(await fs.readFile(f.file),bytes);
 await f.record(2);Object.defineProperty(f.store,'now',{value:()=>new Date('2026-11-30T01:00:00.000Z')});
 f.writer.touch('claude-code',id(1));await f.writer.cleanup();assert.equal(f.store.conversation(row.id)!.lastUsedAt,'2026-11-30T01:00:00.000Z');
 Object.defineProperty(f.store,'now',{value:()=>new Date('2026-11-30T00:00:00.000Z')});
 const before=await fs.readFile(f.file);f.writer.touch('claude-code',id(1));await f.writer.cleanup();assert.deepEqual(await fs.readFile(f.file),before);
});

test('external changes during touch disable storage and clear touches through existing notifications',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);await f.record(1);f.attach();await fs.writeFile(f.file,'external');
 f.writer.touch('claude-code',id(1));f.writer.touch('claude-code',id(2));await f.writer.cleanup();
 assert.equal(f.writer.saved().readOnly,true);assert.equal(f.writer['touches'].size,0);assert.ok(f.notes.length);
 assert.equal(await fs.readFile(f.file,'utf8'),'external');f.writer.touch('claude-code',id(1));assert.equal(f.writer['touches'].size,0);
});

test('readOnly and close reject queued touches, while cleanup waits for an already running failure',async t=>{
 for(const mode of ['read-only','closed'] as const){
  const f=await fixture(t);await f.writer.open([],[]);await f.record(1);const before=await fs.readFile(f.file);
  if(mode==='read-only')f.readonly();else f.writer.close();
  f.writer.touch('claude-code',id(1));await f.writer.cleanup();assert.deepEqual(await fs.readFile(f.file),before);assert.equal(f.writer['touches'].size,0);
 }
 const f=await fixture(t);await f.writer.open([],[]);await f.record(1);const entered=gate(),blocked=gate();
 f.store.touch=async()=>{entered.release();await blocked.promise;throw new ConversationStoreError('WRITE_FAILED');};
 f.writer.touch('claude-code',id(1));await entered.promise;f.writer.close();
 let done=false;const cleanup=f.writer.cleanup().then(()=>{done=true;});await Promise.resolve();assert.equal(done,false);
 blocked.release();await cleanup;assert.equal(done,true);
});

test('change callback observes open/import/record/personal/rename, skips touch/no-op/close, and cannot poison the queue',async t=>{
 const f=await fixture(t);let changes=0;f.writer['options'].onChange=()=>{changes++;throw Error('callback failure');};
 await f.seed([row(10,{projectId:id(9000),sessions:[{id:id(1),provider:'claude-code',autoStarted:false}]})]);
 await f.writer.open([],[]);await f.writer.cleanup();assert.equal(changes,1);
 await f.record(2);assert.equal(changes,2);await f.record(2);assert.equal(changes,2);
 f.writer.recordPersonal({deskId:1,provider:'codex',cwd:'/fixture',sessionId:id(3)},{exitedState:false,note(){}});await f.writer.cleanup();assert.equal(changes,3);
 await f.writer.rename(id(10),'renamed');assert.equal(changes,4);await f.writer.rename(id(10),'renamed');assert.equal(changes,4);
 f.writer.touch('claude-code',id(2));await f.writer.cleanup();assert.equal(changes,4);
 f.writer.close();f.writer.record(connection(4));await f.writer.cleanup();assert.equal(changes,4);
 const migrated=await fixture(t);let imports=0;migrated.writer['options'].onChange=()=>{imports++;};
 await migrated.writer.open([desk(0)],[]);await migrated.writer.cleanup();assert.ok(imports>=1);
 assert.equal(migrated.writer.headerId(desk(0)),migrated.store.snapshot().conversations[0].id);
});

test('saved rows are detached and rename observes readiness, layout protection and close',async t=>{
 const f=await fixture(t);await f.seed([row(10)]);
 assert.equal(f.writer.saved().readOnly,true);
 await assert.rejects(f.writer.rename(id(10),'early'),{code:'READ_ONLY'});
 await f.writer.open([],[]);await f.writer.cleanup();
 assert.equal(f.writer.saved().readOnly,false);
 const copy=f.writer.saved();copy.conversations[0].sessions.push({id:id(99),provider:'codex',autoStarted:false});copy.conversations[0].customName='changed';
 assert.deepEqual(f.writer.saved().conversations,[row(10)]);
 await f.writer.rename(id(10),'name',{expectedCustomName:null});
 f.readonly();await assert.rejects(f.writer.rename(id(10),'blocked'),{code:'READ_ONLY'});
 assert.equal(f.writer.saved().conversations[0].customName,'name');
 f.writer.close();await assert.rejects(f.writer.rename(id(10),'closed'),{code:'READ_ONLY'});
});

test('rename external changes disable storage while retaining the last healthy list',async t=>{
 const f=await fixture(t);await f.seed([row(10)]);f.attach();await f.writer.open([],[]);await f.writer.cleanup();
 await fs.writeFile(f.file,'external');
 await assert.rejects(f.writer.rename(id(10),'name'),{code:'EXTERNAL_CHANGE'});
 assert.equal(f.writer.saved().readOnly,true);assert.deepEqual(f.writer.saved().conversations,[row(10)]);
 assert.ok(f.notes.length);assert.equal(await fs.readFile(f.file,'utf8'),'external');
});

test('rename waits for header writes and cleanup waits for a failed in-flight rename',async t=>{
 const f=await fixture(t);await f.seed([row(10,{projectId:id(9000)})]);await f.writer.open([],[]);await f.writer.cleanup();
 f.writer.record(connection(1));await f.writer.rename(id(10),'kept');await f.writer.cleanup();
 assert.equal(f.store.snapshot().conversations[0].customName,'kept');assert.equal(f.store.snapshot().conversations[0].sessions[0].id,id(1));
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 f.store.rename=async()=>{await gate;throw new ConversationStoreError('WRITE_FAILED');};
 const naming=f.writer.rename(id(10),'fails');const rejected=assert.rejects(naming,{code:'WRITE_FAILED'});
 let cleaned=false;const cleaning=f.writer.cleanup().then(()=>{cleaned=true;});
 try{await Promise.resolve();await Promise.resolve();assert.equal(cleaned,false);}finally{release();}
 await rejected;await cleaning;assert.equal(f.writer.saved().readOnly,false);
});

test('migration failures and disabled stores never accept rename',async t=>{
 const f=await fixture(t);f.store.importHeaders=async()=>{throw new ConversationStoreError('WRITE_FAILED');};
 await f.writer.open([desk(0)],[]);await f.writer.cleanup();
 assert.equal(f.writer.saved().readOnly,true);await assert.rejects(f.writer.rename(id(10),'blocked'),{code:'READ_ONLY'});
 f.readonly();f.writer.record(connection(3));await f.writer.cleanup();
 assert.equal(f.writer.saved().readOnly,true);await assert.rejects(f.writer.rename(id(10),'blocked'),{code:'READ_ONLY'});
});

test('pending migration rejects rename and runtime without a layout exposes an empty protected list',async t=>{
 const f=await fixture(t);let release!:()=>void,started!:()=>void;
 const entered=new Promise<void>(resolve=>{started=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
 const importing=f.store.importHeaders.bind(f.store);
 f.store.importHeaders=async(...args)=>{started();await gate;return importing(...args);};
 await f.writer.open([desk(0)],[]);await entered;
 try{assert.equal(f.writer.saved().readOnly,true);await assert.rejects(f.writer.rename(id(10),'blocked'),{code:'READ_ONLY'});}finally{release();}
 await f.writer.cleanup();assert.equal(f.writer.saved().readOnly,false);
 const runtime=new RuntimeManager({providers:[]});
 try{
  assert.deepEqual(runtime.savedConversations(),{revision:0,readOnly:true,conversations:[]});
  await assert.rejects(runtime.renameConversation(id(1),'name',{}),{code:'READ_ONLY'});
 }finally{runtime.close();await runtime.cleanup();}
});

test('queued names recheck layout protection and a healthy closed writer does not write',async t=>{
 const f=await fixture(t);await f.seed([row(10)]);await f.writer.open([],[]);await f.writer.cleanup();
 const original=f.store.rename.bind(f.store);let release!:()=>void,started!:()=>void,calls=0;
 const entered=new Promise<void>(resolve=>{started=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
 f.store.rename=async(...args)=>{calls++;const result=await original(...args);started();await gate;return result;};
 const first=f.writer.rename(id(10),'first');await entered;
 const second=f.writer.rename(id(10),'blocked'),rejected=assert.rejects(second,{code:'READ_ONLY'});
 f.readonly();release();await first;await rejected;await f.writer.cleanup();assert.equal(calls,1);
 const healthy=await fixture(t);await healthy.seed([row(10)]);await healthy.writer.open([],[]);await healthy.writer.cleanup();
 const bytes=await fs.readFile(healthy.file);healthy.writer.close();await assert.rejects(healthy.writer.rename(id(10),'closed'),{code:'READ_ONLY'});
 assert.deepEqual(await fs.readFile(healthy.file),bytes);
});
test('personal requests share the migration queue, preserve distinct runs and return detached rows',async t=>{
 const f=await fixture(t);await f.writer.open([desk(0,{projectId:id(9000)})],[]);
 const chat={exitedState:false,note:(text:string)=>f.notes.push(text)};
 f.writer.record(connection(4));
 f.writer.recordPersonal({deskId:1,provider:'codex',cwd:'/fixture',sessionId:id(5)},chat);
 f.writer.recordPersonal({deskId:1,provider:'codex',cwd:'/fixture',sessionId:id(6)},chat);
 await f.writer.cleanup();
 const rows=f.store.snapshot().conversations;
 assert.deepEqual(rows.map(c=>c.kind),['header','personal','personal']);
 assert.deepEqual(rows[0].sessions.map(s=>s.id),[id(1),id(2),id(3),id(4)]);
 const copy=f.writer.personal(rows[1].id);copy.sessions.length=0;
 assert.equal(f.writer.personal(rows[1].id).sessions.length,1);
 assert.equal(rows[1].projectId,null);assert.equal(rows[1].sessions[0].autoStarted,false);
 f.readonly();assert.throws(()=>f.writer.personal(rows[1].id),/저장된 대화를 확인할 수 없어요/);
});

test('personal append retries reuse only their own row and duplicate IDs create no empty rows',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);
 const notes:string[]=[],chat={exitedState:false,note:(text:string)=>notes.push(text)},append=f.store.appendSession.bind(f.store);let attempts=0;
 f.store.appendSession=async(...args)=>{if(++attempts===1)throw new ConversationStoreError('WRITE_FAILED');return append(...args);};
 const input={deskId:1,provider:'codex' as const,cwd:'/fixture',sessionId:id(5)};
 f.writer.recordPersonal(input,chat);await f.writer.cleanup();assert.equal(f.store.snapshot().conversations.length,1);
 assert.deepEqual(f.store.snapshot().conversations[0].sessions,[]);
 f.writer.recordPersonal({...input,sessionId:id(6)},chat);await f.writer.cleanup();
 assert.equal(f.store.snapshot().conversations.length,2);assert.equal(notes.length,1);
 f.writer.recordPersonal(input,{exitedState:false,note:(text:string)=>notes.push(text)});await f.writer.cleanup();
 assert.equal(f.store.snapshot().conversations.length,2);assert.equal(notes.length,2);
 assert.ok(notes.every(text=>text.includes('대화는 계속되지만 앱을 다시 켜면 이어갈 수 없을 수 있어요')));
});

test('repeated personal append errors remove only the row made by the same request',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);
 const other=await f.store.create({kind:'personal',projectId:null,deskId:1,provider:'codex',cwd:'/fixture'});
 f.store.appendSession=async()=>{throw new ConversationStoreError('FILE_LIMIT');};
 const chat={exitedState:false,note:()=>{}};
 f.writer.recordPersonal({deskId:1,provider:'codex',cwd:'/fixture',sessionId:id(5)},chat);await f.writer.cleanup();
 f.writer.record(connection(6));await f.writer.cleanup();
 assert.ok(f.store.snapshot().conversations.some(c=>c.id===other.id));
 assert.equal(f.store.snapshot().conversations.filter(c=>c.kind==='personal').length,1);
 f.writer.close();await f.writer.cleanup();
});

test('three personal append WRITE_FAILED errors retain the original row and retry in request order',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);
 const append=f.store.appendSession.bind(f.store),chat={exitedState:false,note:()=>{}};let attempts=0,removals=0;
 const remove=f.store.removeConversation.bind(f.store);f.store.removeConversation=async(...args)=>{removals++;return remove(...args);};
 f.store.appendSession=async(...args)=>{if(++attempts<=3)throw new ConversationStoreError('WRITE_FAILED');return append(...args);};
 const input={deskId:1,provider:'codex' as const,cwd:'/fixture',sessionId:id(5)};
 f.writer.recordPersonal(input,chat);await f.writer.cleanup();const original=f.store.snapshot().conversations[0].id;
 for(const session of [6,7]){f.writer.recordPersonal({...input,sessionId:id(session)},chat);await f.writer.cleanup();}
 assert.equal(attempts,3);assert.equal(removals,0);assert.equal(f.store.snapshot().conversations.length,1);
 assert.equal(f.writer['pending'][0].deskId,1);assert.equal(f.store.snapshot().conversations[0].id,original);
 f.writer.recordPersonal({...input,sessionId:id(8)},chat);await f.writer.cleanup();
 const rows=f.store.snapshot().conversations;
 assert.equal(rows[0].id,original);assert.deepEqual(rows.map(row=>row.sessions[0].id),[5,6,7,8].map(id));
 assert.equal(rows.filter(row=>row.sessions.some(session=>session.id===id(5))).length,1);assert.equal(removals,0);
});

for(const mode of ['migration','full','corrupt','external','write'] as const)test(`personal ${mode} failures notify only that run without deleting existing rows`,async t=>{
 const f=await fixture(t);const notes:string[]=[],headerNotes:string[]=[];
 const chat={exitedState:false,note:(text:string)=>notes.push(text)};
 f.writer.attach(0,{exitedState:false,note:(text:string)=>{headerNotes.push(text);}} as unknown as HeaderChat);
 if(mode==='full')await f.seed(Array.from({length:512},(_,n)=>row(n+100,{kind:'personal',deskId:1,provider:'codex'})));
 if(mode==='corrupt')await fs.writeFile(f.file,'{private-corrupt');
 if(mode==='migration')f.store.importHeaders=async()=>{throw new ConversationStoreError('WRITE_FAILED');};
 await f.writer.open(mode==='migration'?[desk(0)]:[],[]);await f.writer.cleanup();f.writer.attachPersonal(chat);
 if(mode==='external')await fs.writeFile(f.file,'{private-external');
 if(mode==='write')f.store.create=async()=>{throw Error('private-error /private/path '+id(999));};
 f.writer.recordPersonal({deskId:1,provider:'codex',cwd:'/private/path',sessionId:id(5)},chat);await f.writer.cleanup();
 assert.equal(notes.length,1);assert.match(notes[0],/대화는 계속되지만 앱을 다시 켜면 이어갈 수 없을 수 있어요/);
 assert.doesNotMatch(notes.join('')+f.logs.join(''),/private|00000000/);
 if(mode==='full'){assert.equal(f.store.snapshot().conversations.length,512);assert.match(notes[0],/가득/);assert.equal(headerNotes.length,0);}
 if(mode==='migration')assert.equal(f.store.snapshot().conversations.length,0);
 if(mode==='external')assert.equal(await fs.readFile(f.file,'utf8'),'{private-external');
 if(mode==='corrupt')assert.equal(await fs.readFile(f.file,'utf8'),'{private-corrupt');
 const nextNotes:string[]=[],next={exitedState:false,note:(text:string)=>nextNotes.push(text)};f.writer.attachPersonal(next);
 f.writer.recordPersonal({deskId:1,provider:'codex',cwd:'/fixture',sessionId:id(6)},next);await f.writer.cleanup();
 assert.equal(nextNotes.length,1);assert.equal(notes.length,1);
 if(mode==='write'){assert.equal(f.writer['pending'].length,2);assert.equal(headerNotes.length,0);}
 f.writer.close();await f.writer.cleanup();
});

test('personal queue overflow targets the dropped conversation and disabled storage refuses lookup',async t=>{
 const f=await fixture(t);assert.throws(()=>f.writer.personal(id(1)),/확인할 수 없어요/);await f.writer.open([],[]);
 f.store.create=async()=>{throw new ConversationStoreError('WRITE_FAILED');};
 const notes:string[][]=Array.from({length:1002},()=>[]);
 for(let n=0;n<notes.length;n++)f.writer.recordPersonal({deskId:1,provider:'codex',cwd:'/fixture',sessionId:id(n+1)},{exitedState:false,note:text=>notes[n].push(text)});
 await f.writer.cleanup();assert.equal(f.writer['pending'].length,1000);assert.equal(notes[0].length,1);
 f.readonly();assert.throws(()=>f.writer.personal(id(1)),/확인할 수 없어요/);
});
async function fixture(t:TestContext){
 const dir=await fs.mkdtemp(join(tmpdir(),'header-conversations-')),file=join(dir,'conversations.json');
 const store=new ConversationStore(file),logs:string[]=[],notes:string[]=[];
 let readOnly=false;
 const writer=new HeaderConversations(file,{store,readOnly:()=>readOnly,errorLog:(kind,code)=>logs.push(kind+':'+code)});
 const chats:{exitedState:boolean;note(text:string):void}[]=[];
 const attach=(deskId=0)=>{const chat={exitedState:false,note:(text:string)=>{notes.push(text);}};chats.push(chat);writer.attach(deskId,chat as unknown as HeaderChat);return chat;};
 t.after(async()=>{writer.close();await writer.cleanup();await fs.rm(dir,{recursive:true,force:true});});
 return{dir,file,store,writer,notes,logs,attach,readonly:()=>{readOnly=true;},
  seed:async(rows:Conversation[])=>fs.writeFile(file,JSON.stringify({version:1,revision:0,conversations:rows})),
  record:async(n:number,fields:Partial<HeaderConnection>={})=>{writer.record(connection(n,fields));await writer.cleanup();}};
}

test('legacy headers preserve order, skip other desks and import once without changing workplace bytes or launching CLI',async t=>{
 const f=await fixture(t),layoutFile=join(f.dir,'workplace.json'),desks=defaultDesks(),project={id:id(9000),name:'project',rootCwd:f.dir};
 Object.assign(desks[0],desk(0,{projectId:project.id,projectCwd:f.dir,previousClaudeSessionIds:[id(1),id(3),id(2)]}));
 Object.assign(desks[1],desk(1,{projectCwd:f.dir}));
 Object.assign(desks[2],desk(2,{header:false,projectCwd:f.dir,claudeSessionId:id(20),previousClaudeSessionIds:[]}));
 Object.assign(desks[3],desk(3,{provider:'codex',projectCwd:f.dir,claudeSessionId:id(30),previousClaudeSessionIds:[]}));
 // Distinct owners; current is moved after previous IDs.
 desks[1].claudeSessionId=id(6);desks[1].previousClaudeSessionIds=[id(4),id(5)];
 const bytes=Buffer.from(JSON.stringify({version:2,projects:[project],desks},null,2));await fs.writeFile(layoutFile,bytes);
 const runtime=new RuntimeManager({layoutFile,providers:[],spawn:()=>{throw Error('must not launch');},chatSpawn:()=>{throw Error('must not launch');}});
 try{
  const first=runtime.initialize();assert.equal(runtime.initialize(),first);await first;await runtime.cleanup();
  assert.deepEqual(await fs.readFile(layoutFile),bytes);
  const saved=JSON.parse(await fs.readFile(f.file,'utf8'));
  assert.equal(saved.conversations.length,2);
  assert.deepEqual(saved.conversations[0].sessions.map((s:{id:string})=>s.id),[id(1),id(2),id(3)]);
  assert.equal(saved.conversations[0].projectId,project.id);assert.equal(saved.conversations[1].projectId,null);
  assert.ok(saved.conversations.every((c:Conversation)=>c.sessions.every(s=>s.autoStarted===null)));
  runtime.close();await runtime.cleanup();
  const before=await fs.readFile(f.file),second=new RuntimeManager({layoutFile,providers:[]});
  try{await second.initialize();await second.cleanup();assert.deepEqual(await fs.readFile(f.file),before);}finally{second.close();await second.cleanup();}
 }finally{runtime.close();await runtime.cleanup();}
});

for(const mode of ['no-ids','missing','reset','read-only'] as const)test(`startup ${mode} does not create conversations`,async t=>{
 const f=await fixture(t),layoutFile=join(f.dir,'workplace.json');
 if(mode!=='missing')await fs.writeFile(layoutFile,mode==='reset'?'{broken':JSON.stringify({version:2,projects:[],desks:mode==='read-only'?[desk(0,{projectCwd:f.dir})]:defaultDesks()}));
 const runtime=new RuntimeManager({layoutFile,providers:[]});if(mode==='read-only')runtime['layoutReadOnly']=true;
 try{await runtime.initialize();await runtime.cleanup();await assert.rejects(fs.stat(f.file),{code:'ENOENT'});}finally{runtime.close();await runtime.cleanup();}
});

for(const fields of [{claudeSessionId:undefined,previousClaudeSessionIds:[]},{claudeSessionId:'invalid',previousClaudeSessionIds:['invalid']}] as const)
 test('headers with no valid legacy IDs do not create a file',async t=>{
  const f=await fixture(t);await f.writer.open([desk(0,{...fields,previousClaudeSessionIds:[...fields.previousClaudeSessionIds]})],[]);await f.writer.cleanup();
  await assert.rejects(fs.stat(f.file),{code:'ENOENT'});
 });

test('legacy cwd uses registered root fallback, invalid roots are skipped and notes contain no private values',async t=>{
 const f=await fixture(t);f.attach();
 await f.writer.open([desk(0,{projectId:id(9000),projectCwd:'relative'}),desk(1,{projectCwd:'private-relative',claudeSessionId:id(99)})],[{id:id(9000),name:'a',rootCwd:'/fallback'}]);
 await f.writer.cleanup();f.attach(1);
 assert.equal(f.store.snapshot().conversations[0].cwd,'/fallback');assert.equal(f.store.snapshot().conversations.length,1);
 assert.equal(f.notes.length,1);assert.ok(!f.notes.join('').includes('private-relative'));assert.ok(!f.notes.join('').includes(id(99)));
});

test('failed legacy write retries before new IDs and immutable captures survive caller edits',async t=>{
 const f=await fixture(t);let failures=1;
 const original=f.store.importHeaders.bind(f.store);f.store.importHeaders=async(...args)=>{if(failures-->0)throw new ConversationStoreError('WRITE_FAILED');return original(...args);};
 const legacy=desk(0,{projectId:id(9000)});await f.writer.open([legacy],[]);await f.writer.cleanup();
 legacy.previousClaudeSessionIds!.length=0;legacy.claudeSessionId=id(99);
 const request=connection(4);f.writer.record(request);Object.assign(request,{sessionId:id(98),cwd:'/changed',deskId:9,projectId:null,autoStarted:true});
 await f.writer.cleanup();
 const saved=f.store.snapshot().conversations[0];assert.deepEqual(saved.sessions.map(s=>s.id),[1,2,3,4].map(id));
 assert.equal(saved.deskId,0);assert.equal(saved.cwd,'/fixture');assert.equal(saved.sessions.at(-1)!.autoStarted,false);
});

test('1000 sessions notify before dropping, then silently drop one oldest connection per request',async t=>{
 const f=await fixture(t),events:string[]=[];
 await f.seed([row(8000,{projectId:id(9000),sessions:Array.from({length:1000},(_,i)=>({id:id(i+1),provider:'claude-code',autoStarted:null}))})]);
 await f.writer.open([],[]);f.writer.attach(0,{exitedState:false,note:(text:string)=>{events.push('note');f.notes.push(text);}} as HeaderChat);
 const append=f.store.appendSession.bind(f.store);
 f.store.appendSession=async(...args)=>{if(args[2].dropOldest)events.push('drop');return append(...args);};
 await f.record(1001);assert.deepEqual(events,['note','drop']);
 assert.deepEqual(f.store.snapshot().conversations[0].sessions.map(s=>s.id),Array.from({length:1000},(_,i)=>id(i+2)));
 await f.record(1002);assert.deepEqual(events,['note','drop','drop']);assert.match(f.notes[0],/CLI 원본 기록은 지우지/);
});

for(const mode of ['limit','duplicate','external','corrupt'] as const)test(`${mode} reports a note and preserves original file without an empty row`,async t=>{
 const f=await fixture(t);f.attach();
 if(mode==='corrupt')await fs.writeFile(f.file,'{private corrupt');
 else await f.seed(mode==='limit'?Array.from({length:64},(_,i)=>row(100+i,{projectId:id(100+i)})):
  [row(100,{projectId:id(100),sessions:[{id:id(1),provider:'claude-code',autoStarted:null}]})]);
 await f.writer.open([],[]);
 if(mode==='external')await fs.appendFile(f.file,' ');
 const bytes=await fs.readFile(f.file);await f.record(mode==='external'?2:1,{projectId:mode==='external'?id(100):id(9000)});assert.deepEqual(await fs.readFile(f.file),bytes);
 assert.equal(f.notes.length,1);assert.ok(f.logs.every(log=>/^header-conversations\.store:[A-Z_]+$/.test(log)));
 assert.ok(!f.notes.join('').includes(f.file));assert.ok(!f.notes.join('').includes(id(1)));assert.ok(!f.notes.join('').includes('private'));
 if(mode==='external'||mode==='corrupt')assert.match(f.notes[0],/다시 켜야 저장 상태/);
});

test('two failed writes retain three requests in FIFO order and reuse the successfully created empty row',async t=>{
 const f=await fixture(t);f.attach();await f.writer.open([],[]);let failures=2;
 const append=f.store.appendSession.bind(f.store);
 f.store.appendSession=async(...args)=>{if(failures-->0)throw new ConversationStoreError('WRITE_FAILED');return append(...args);};
 await f.record(1);await f.record(2);assert.equal(f.store.snapshot().conversations.length,1);assert.equal(f.notes.length,1);
 await f.record(3);assert.deepEqual(f.store.snapshot().conversations[0].sessions.map(s=>s.id),[1,2,3].map(id));
 assert.equal(f.store.snapshot().conversations.length,1);
 failures=1;await f.record(4);assert.equal(f.notes.length,2);
 f.writer.close();await f.writer.cleanup();f.writer.record(connection(5));assert.equal(f.store.snapshot().conversations[0].sessions.length,3);
});

test('old IDs move to last with provenance, last IDs do not revise and desk rebind keeps project row separate from orphans',async t=>{
 const f=await fixture(t);await f.seed([
  row(8000,{projectId:id(9000),sessions:[{id:id(1),provider:'claude-code',autoStarted:true},{id:id(2),provider:'claude-code',autoStarted:null}]}),
  row(8001,{sessions:[{id:id(3),provider:'claude-code',autoStarted:null}]})]);
 await f.writer.open([],[]);await f.record(1);
 assert.deepEqual(f.store.snapshot().conversations[0].sessions.map(s=>[s.id,s.autoStarted]),[[id(2),null],[id(1),true]]);
 const revision=f.store.snapshot().revision;await f.record(1);assert.equal(f.store.snapshot().revision,revision);
 await f.record(1,{deskId:1});assert.equal(f.store.snapshot().conversations[0].deskId,1);
 await f.record(4,{projectId:null});assert.equal(f.store.snapshot().conversations.length,2);assert.equal(f.store.snapshot().conversations[1].sessions.at(-1)!.id,id(4));
 await f.record(3);assert.equal(f.store.snapshot().conversations[0].sessions.length,2);assert.equal(f.store.snapshot().conversations.length,2);
});

test('orphan selection prefers matching last ID then the last file row and does not merge another project',async t=>{
 const f=await fixture(t);await f.seed([row(8000,{sessions:[{id:id(1),provider:'claude-code',autoStarted:null}]}),row(8001),row(8002,{projectId:id(9000)})]);
 await f.writer.open([],[]);await f.record(1,{projectId:null,cwd:'/fixture/'});
 assert.equal(f.store.snapshot().conversations[0].cwd,'/fixture/');assert.equal(f.store.snapshot().conversations[1].sessions.length,0);
 await f.record(2,{projectId:null});assert.equal(f.store.snapshot().conversations[1].sessions.at(-1)!.id,id(2));
});

test('CURRENT_CHANGED retries once with freshly read last ID, persistent failure drops only that request',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);f.attach();const append=f.store.appendSession.bind(f.store);let failures=1;
 f.store.appendSession=async(...args)=>{
  if(failures-->0){await append(args[0],{id:id(90),provider:'claude-code',autoStarted:null},args[2]);throw new ConversationStoreError('CURRENT_CHANGED');}
  assert.equal(args[2].expectedCurrentId,id(90));return append(...args);
 };
 await f.record(1);assert.deepEqual(f.store.snapshot().conversations[0].sessions.map(s=>s.id),[id(90),id(1)]);
 failures=2;f.store.appendSession=async(...args)=>{if(failures-->0)throw new ConversationStoreError('CURRENT_CHANGED');return append(...args);};
 await f.record(2);await f.record(3);assert.deepEqual(f.store.snapshot().conversations[0].sessions.map(s=>s.id),[id(90),id(1),id(3)]);assert.equal(f.notes.length,1);
});

test('layout read-only, permanent import errors and directory failure never block cleanup',async t=>{
 const f=await fixture(t);f.attach();await f.writer.open([],[]);f.readonly();await f.record(1);await assert.rejects(fs.stat(f.file),{code:'ENOENT'});assert.equal(f.notes.length,1);
 const other=join(f.dir,'nested','conversations.json'),store=new ConversationStore(other),writer=new HeaderConversations(other,{store,readOnly:()=>false,mkdir:async()=>{throw Error('private path');}});
 try{await writer.open([],[]);writer.record(connection(1));await writer.cleanup();await assert.rejects(fs.stat(other),{code:'ENOENT'});}finally{writer.close();await writer.cleanup();}
 const permanent=new HeaderConversations(f.file,{store:new ConversationStore(f.file),readOnly:()=>false});
 permanent['store'].importHeaders=async()=>{throw new ConversationStoreError('INVALID');};
 await permanent.open([desk(0)],[]);await permanent.cleanup();permanent.record(connection(2));await permanent.cleanup();await assert.rejects(fs.stat(f.file),{code:'ENOENT'});permanent.close();
});

test('legacy import reports only skipped and conflict counts and never sends IDs to the screen',async t=>{
 const f=await fixture(t);f.attach();
 await f.writer.open([desk(0,{projectId:id(9000),previousClaudeSessionIds:[id(1),'private-invalid-id']}),desk(1,{previousClaudeSessionIds:[id(1)],claudeSessionId:id(4)})],[]);
 await f.writer.cleanup();
 assert.deepEqual(f.store.snapshot().conversations.map(c=>c.sessions.map(s=>s.id)),[[id(3)],[id(4)]]);
 assert.deepEqual(f.notes,['이전 대화 연결 중 제외 1개, 충돌 1개가 있어요.']);
});

for(const code of ['INVALID','FILE_LIMIT','CONVERSATION_LIMIT','DUPLICATE_SESSION'] as const)test(`permanent ${code} drops just its request and continues`,async t=>{
 const f=await fixture(t);await f.writer.open([],[]);f.attach();const append=f.store.appendSession.bind(f.store);let first=true;
 f.store.appendSession=async(...args)=>{if(first){first=false;throw new ConversationStoreError(code);}return append(...args);};
 f.writer.record(connection(1));f.writer.record(connection(2));await f.writer.cleanup();
 assert.deepEqual(f.store.snapshot().conversations[0].sessions.map(s=>s.id),[id(2)]);assert.equal(f.notes.length,1);
});

test('read-only during queued work discards requests and makes no later writes',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);await f.record(1);f.attach();const bytes=await fs.readFile(f.file);
 f.readonly();f.writer.record(connection(2));f.writer.record(connection(3));await f.writer.cleanup();
 assert.deepEqual(await fs.readFile(f.file),bytes);assert.equal(f.writer['pending'].length,0);assert.equal(f.notes.length,1);
});

test('pending writes finish after close while later requests are ignored',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);const append=f.store.appendSession.bind(f.store);let release!:()=>void;
 const wait=new Promise<void>(resolve=>{release=resolve;});f.store.appendSession=async(...args)=>{await wait;return append(...args);};
 f.writer.record(connection(1));f.writer.record(connection(2));f.writer.close();f.writer.record(connection(3));
 let done=false;const cleanup=f.writer.cleanup().then(()=>{done=true;});await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(done,false);
 release();await cleanup;assert.deepEqual(f.store.snapshot().conversations[0].sessions.map(s=>s.id),[id(1),id(2)]);
});

test('notes wait for a live chat on the same desk, app notes go once and queues stay bounded',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);f.store.create=async()=>{throw Error('private error body');};
 const exited=f.attach();exited.exitedState=true;await f.record(1);assert.equal(f.notes.length,0);f.attach(1);assert.equal(f.notes.length,0);f.attach();assert.equal(f.notes.length,1);
 for(let n=2;n<=1002;n++)f.writer.record(connection(n));await f.writer.cleanup();
 assert.equal(f.writer['pending'].length,1000);assert.equal(f.notes.filter(text=>text.includes('너무 많아')).length,1);
 for(let n=0;n<60;n++)f.writer['notify'](9,'안내 '+n);
 assert.equal(f.writer['notes'].length,50);assert.equal(f.writer['notes'][0].text,'안내 10');
});
test('edits wait for whole personal create/append and header writes, then serialize records, touch and rename',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);await f.writer.cleanup();
 const target=await f.store.create({kind:'personal',projectId:null,deskId:1,provider:'codex',cwd:'/fixture'});
 const entered=gate(),blocked=gate(),create=f.store.create.bind(f.store),append=f.store.appendSession.bind(f.store),remove=f.store.removeConversation.bind(f.store),order:string[]=[];
 f.store.create=async(...args)=>{const row=await create(...args);order.push('create');entered.release();await blocked.promise;return row;};
 f.store.appendSession=async(...args)=>{order.push('append');return append(...args);};
 f.store.removeConversation=async(...args)=>{order.push('delete');return remove(...args);};
 f.writer.recordPersonal({deskId:2,provider:'codex',cwd:'/fixture',sessionId:id(20)},{exitedState:false,note(){}});
 await entered.promise;
 const editing=f.writer.edit(target.id,{action:'delete'},()=>{});
 blocked.release();await editing;assert.deepEqual(order,['create','append','delete']);
 const header=f.store.snapshot().conversations[0];
 const deleting=gate(),release=gate();
 f.store.removeConversation=async(...args)=>{order.push('delete-start');deleting.release();await release.promise;return remove(...args);};
 const deletion=f.writer.edit(header.id,{action:'delete'},()=>{});await deleting.promise;
 f.writer.record(connection(30));f.writer.touch('claude-code',id(30));
 const naming=f.writer.rename(header.id,'late');
 let done=false;const cleaning=f.writer.cleanup().then(()=>{done=true;});await Promise.resolve();assert.equal(done,false);
 release.release();await assert.rejects(deletion,{code:'CONVERSATION_BUSY'});await naming;
 // The failed edit leaves the row, so the queued name can still apply.
 await cleaning;
 assert.equal(f.store.snapshot().conversations.some(c=>c.sessions.some(s=>s.id===id(30))),true);
 assert.equal(f.store.conversation(header.id)!.customName,'late');
 assert.ok(f.store.snapshot().conversations.find(c=>c.kind==='header')!.lastUsedAt);assert.equal(f.writer['pending'].length,0);
});

for(const recovers of [true,false])test(`edit retries an earlier WRITE_FAILED once and ${recovers?'succeeds':'refuses without mutation'}`,async t=>{
 const f=await fixture(t);await f.writer.open([],[]);await f.record(1);
 const target=f.store.snapshot().conversations[0],append=f.store.appendSession.bind(f.store);let calls=0;
 f.store.appendSession=async(...args)=>{calls++;if(calls===1||!recovers)throw new ConversationStoreError('WRITE_FAILED');return append(...args);};
 f.writer.record(connection(2));await f.writer.cleanup();assert.equal(calls,1);
 const before=await fs.readFile(f.file),notes=f.notes.length;
 const editing=f.writer.edit(target.id,{action:'delete'},()=>{});
 if(recovers){await editing;assert.equal(f.store.conversation(target.id),undefined);}
 else{await assert.rejects(editing,{code:'WRITE_FAILED'});assert.deepEqual(await fs.readFile(f.file),before);assert.equal(f.notes.length,notes);}
 await f.writer.cleanup();assert.equal(calls,2);
 f.store.appendSession=append;f.writer.record(connection(3));await f.writer.cleanup();assert.equal(f.writer['pending'].length,0);
});

test('a record arriving during bounded pre-edit draining rejects promptly, survives and resumes after failure',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);await f.record(1);
 const target=f.store.snapshot().conversations[0],entered=gate(),blocked=gate(),append=f.store.appendSession.bind(f.store);
 f.store.appendSession=async(...args)=>{entered.release();await blocked.promise;return append(...args);};
 f.writer.record(connection(2));await entered.promise;
 const edit=f.writer.edit(target.id,{action:'delete'},()=>{});f.writer.record(connection(3));blocked.release();
 await assert.rejects(edit,{code:'CONVERSATION_BUSY'});await f.writer.cleanup();
 assert.deepEqual(f.store.conversation(target.id)!.sessions.map(s=>s.id),[id(1),id(2),id(3)]);
 assert.equal(f.writer['paused'],0);assert.equal(f.writer['running'],undefined);
});

test('discarded capacity failures do not block cleanup edits, and successful edits emit change exactly once',async t=>{
 const f=await fixture(t);
 await f.seed(Array.from({length:512},(_,n)=>row(1000+n,{kind:'personal',provider:'codex',deskId:1})));
 await f.writer.open([],[]);await f.writer.cleanup();let changes=0;f.writer['options'].onChange=()=>{changes++;};
 f.writer.recordPersonal({deskId:1,provider:'codex',cwd:'/fixture',sessionId:id(20)},{exitedState:false,note(){}});
 await f.writer.cleanup();assert.equal(f.writer['pending'].length,0);
 await f.writer.edit(id(1000),{action:'delete'},()=>{});assert.equal(changes,1);
 await f.writer.edit(id(1001),{action:'rebind',deskId:1},()=>{});assert.equal(changes,1);
 await assert.rejects(f.writer.edit(id(1001),{action:'delete'},()=>{throw new ConversationStoreError('CONVERSATION_BUSY');}),{code:'CONVERSATION_BUSY'});
 assert.equal(changes,1);assert.equal(f.writer.saved().readOnly,false);
});

test('edits reject unopened, migration failure, external changes and close; cleanup swallows edit failure',async t=>{
 const f=await fixture(t);await f.seed([row(10)]);
 await assert.rejects(f.writer.edit(id(10),{action:'delete'},()=>{}),{code:'READ_ONLY'});
 await f.writer.open([],[]);await f.writer.cleanup();
 const entered=gate(),blocked=gate(),remove=f.store.removeConversation.bind(f.store);
 f.store.removeConversation=async(...args)=>{entered.release();await blocked.promise;return remove(...args);};
 const edit=f.writer.edit(id(10),{action:'delete'},()=>{});await entered.promise;f.writer.close();
 const rejected=assert.rejects(edit,{code:'READ_ONLY'}),cleaning=f.writer.cleanup();blocked.release();await rejected;await cleaning;
 const external=await fixture(t);await external.seed([row(10)]);await external.writer.open([],[]);await external.writer.cleanup();await fs.writeFile(external.file,'changed');
 await assert.rejects(external.writer.edit(id(10),{action:'delete'},()=>{}),{code:'EXTERNAL_CHANGE'});assert.equal(external.writer.saved().readOnly,true);
 const migration=await fixture(t);migration.store.importHeaders=async()=>{throw new ConversationStoreError('WRITE_FAILED');};
 await migration.writer.open([desk(0)],[]);await migration.writer.cleanup();
 await assert.rejects(migration.writer.edit(id(10),{action:'delete'},()=>{}),{code:'READ_ONLY'});
});

test('close rejects the blocked edit while preserving records accepted before close',async t=>{
 const f=await fixture(t);await f.writer.open([],[]);await f.record(1);
 const target=await f.store.create({kind:'personal',projectId:null,deskId:1,provider:'codex',cwd:'/fixture'});
 const entered=gate(),blocked=gate(),remove=f.store.removeConversation.bind(f.store);
 f.store.removeConversation=async(...args)=>{entered.release();await blocked.promise;return remove(...args);};
 const edit=f.writer.edit(target.id,{action:'delete'},()=>{});await entered.promise;
 f.writer.record(connection(2));f.writer.close();const rejected=assert.rejects(edit,{code:'READ_ONLY'});
 blocked.release();await rejected;await f.writer.cleanup();
 assert.ok(f.store.conversation(target.id));assert.equal(f.store.snapshot().conversations[0].sessions.at(-1)!.id,id(2));
});
