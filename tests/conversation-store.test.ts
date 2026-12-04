import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ConversationStore,ConversationStoreError,type ConversationStoreFs} from '../backend/conversation-store.js';
import {validateConversations,CONVERSATION_FILE_LIMIT,type Conversation,type ConversationFile} from '../shared/conversations.js';

const uuid=(n:number)=>`00000000-0000-0000-0000-${n.toString(16).padStart(12,'0')}`;
const input={kind:'header' as const,projectId:null,deskId:0,provider:'claude-code' as const,cwd:'/fixture'};
const session=(n:number)=>({id:uuid(n),provider:'claude-code' as const,autoStarted:null});
const row=(n=1):Conversation=>({...input,id:uuid(n),sessions:[],customName:null,lastUsedAt:null});
const state=(conversations:Conversation[]=[]):ConversationFile=>({version:1,revision:0,conversations});
const code=(expected:string)=>(error:unknown)=>error instanceof ConversationStoreError&&error.code===expected&&!error.message.includes('fixture');

test('ID lookups share header selection, find historical sessions, and never copy or write the store',async t=>{
 const {store,file}=await fixture(t);await store.open();
 const first=await store.create(input);await store.appendSession(first.id,session(1),{expectedCurrentId:null});
 const last=await store.create(input);await store.appendSession(last.id,session(2),{expectedCurrentId:null});
 await store.appendSession(last.id,session(3),{expectedCurrentId:uuid(2)});
 const bytes=await fs.readFile(file);
 store.snapshot=()=>{throw Error('lookup must not copy the whole file');};
 assert.equal(store.headerId({projectId:null,deskId:0,cwd:'/fixture/',sessionId:uuid(1)}),first.id);
 assert.equal(store.headerId({projectId:null,deskId:0,cwd:'/fixture',sessionId:uuid(99)}),last.id);
 assert.equal(store.sessionConversationId('claude-code',uuid(2)),last.id);
 assert.equal(store.sessionConversationId('claude-code',uuid(2),true),undefined);
 const copy=store.conversation(last.id)!;copy.sessions.length=0;copy.cwd='/changed';
 assert.equal(store.conversation(last.id)!.sessions.length,2);
 assert.deepEqual(await fs.readFile(file),bytes);
});

test('rename expectedCustomName compares inside the queue and leaves rejected writes untouched',async t=>{
 const {store,file}=await fixture(t);await store.open();const c=await store.create(input),other=await store.create(input);
 const options:{expectedCustomName:string|null}={expectedCustomName:null};
 const first=store.rename(c.id,'first',options);options.expectedCustomName='wrong';await first;
 const before=await fs.readFile(file),rev=store.snapshot().revision;
 await assert.rejects(store.rename(c.id,'first',{expectedCustomName:null}),code('NAME_CHANGED'));
 assert.equal(store.snapshot().revision,rev);assert.deepEqual(await fs.readFile(file),before);
 const queued=store.rename(c.id,'second',{expectedCustomName:'first'});
 const stale=store.rename(c.id,'third',{expectedCustomName:'first'});
 await queued;await assert.rejects(stale,code('NAME_CHANGED'));
 await store.rename(other.id,'other');await store.rename(c.id,null,{expectedCustomName:'second'});
 assert.equal(store.snapshot().conversations[0].customName,null);
 await store.rename(c.id,'without expectation');
 await assert.rejects(store.rename(c.id,'x',{expectedRevision:0,expectedCustomName:'without expectation'}),code('REVISION_CONFLICT'));
});
test('moveExisting preserves provenance and count, checks current and other owners, and avoids a last-session write',async t=>{
 const {store}=await fixture(t);await store.open();const c=await store.create(input);
 await store.appendSession(c.id,{...session(1),autoStarted:true},{expectedCurrentId:null});
 await store.appendSession(c.id,session(2),{expectedCurrentId:uuid(1)});
 await assert.rejects(store.appendSession(c.id,session(1),{expectedCurrentId:uuid(2)}),code('DUPLICATE_SESSION'));
 await assert.rejects(store.appendSession(c.id,session(1),{expectedCurrentId:uuid(1),moveExisting:true}),code('CURRENT_CHANGED'));
 await store.appendSession(c.id,session(1),{expectedCurrentId:uuid(2),moveExisting:true});
 assert.deepEqual(store.snapshot().conversations[0].sessions,[session(2),{...session(1),autoStarted:true}]);
 const rev=store.snapshot().revision;
 await store.appendSession(c.id,session(1),{expectedCurrentId:uuid(1),cwd:input.cwd,moveExisting:true});
 assert.equal(store.snapshot().revision,rev);
 await store.appendSession(c.id,session(1),{expectedCurrentId:uuid(1),cwd:'/changed',moveExisting:true});
 assert.equal(store.snapshot().revision,rev+1);assert.equal(store.snapshot().conversations[0].cwd,'/changed');
 const other=await store.create({...input,deskId:1});
 await assert.rejects(store.appendSession(other.id,session(1),{expectedCurrentId:null,moveExisting:true}),code('DUPLICATE_SESSION'));
 const full=await fixture(t);await fs.writeFile(full.file,JSON.stringify(state([{...row(),sessions:Array.from({length:1000},(_,i)=>session(i+1))}])));await full.store.open();
 await full.store.appendSession(uuid(1),session(2),{expectedCurrentId:uuid(1000),moveExisting:true});
 assert.equal(full.store.snapshot().conversations[0].sessions.length,1000);
 assert.equal(full.store.snapshot().conversations[0].sessions.at(-1)!.id,uuid(2));
});
async function fixture(t:TestContext,overrides:Partial<ConversationStoreFs>={}){
 const dir=await fs.mkdtemp(join(tmpdir(),'conversation-store-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const file=join(dir,'conversations.json');let serial=100000;
 const store=new ConversationStore(file,{fs:overrides,randomUUID:()=>uuid(serial++),now:()=>new Date('2026-11-30T00:00:00.000Z')});
 return{dir,file,store};
}

test('conversation schema rejects whole files and normalizes UUID copies',()=>{
 const original=state([{...row(),id:'ABCDEFAB-CDEF-ABCD-EFAB-CDEFABCDEFAB',sessions:[session(2)]}]);
 const normalized=validateConversations(original);
 assert.equal(normalized.conversations[0].id,original.conversations[0].id.toLowerCase());
 assert.equal(original.conversations[0].id,'ABCDEFAB-CDEF-ABCD-EFAB-CDEFABCDEFAB');
 const bad:unknown[]=[{...state(),extra:1},{...state(),version:2},{...state(),revision:-1},{...state(),revision:1.5},{...state(),revision:Number.MAX_SAFE_INTEGER+1},
  state([row(),row()]),state([{...row(),id:uuid(1)+'\n'}]),state([{...row(),deskId:12}]),state([{...row(),deskId:0.5}]),
  state([{...row(),cwd:'relative'}]),state([{...row(),cwd:'/'+ 'a'.repeat(1024)}]),state([{...row(),cwd:'/a\0'}]),
  state([{...row(),customName:''}]),state([{...row(),customName:' a '}]),state([{...row(),customName:'a'.repeat(81)}]),state([{...row(),customName:'a\u007f'}]),
  state([{...row(),lastUsedAt:'2026-11-30'}]),state([{...row(),lastUsedAt:'not-a-date'}]),
  state([{...row(),kind:'personal',projectId:'p'}]),state([{...row(),kind:'personal',sessions:[{...session(2),provider:'codex'}]}]),
  state([{...row(),sessions:[{...session(2),autoStarted:undefined} as never]}]),state([{...row(),sessions:[{...session(2),extra:1} as never]}]),
  state([{...row(),extra:1} as never]),state([{...row(),provider:'other'} as never]),state([row(),{...row(2),cwd:4} as never]),
  state([{...row(),projectId:'p'},{...row(2),projectId:'p'}]),state([{...row(),sessions:[session(9)]},{...row(2),sessions:[session(9)]}]),
  state(new Array(1)),state([{...row(),sessions:new Array(1)}])];
 for(const value of bad)assert.throws(()=>validateConversations(value));
 assert.doesNotThrow(()=>validateConversations(state([row(),row(2)])));
 assert.doesNotThrow(()=>validateConversations(state([{...row(),sessions:[session(9)]},{...row(2),sessions:[{...session(9),provider:'codex'}]}])));
});

test('conversation largest bounded data fits real UTF-8 JSON size',t=>{
 let serial=1;
 // Lone surrogates force six JSON bytes per UTF-16 unit in both permitted strings.
 const conversations=Array.from({length:576},(_,i):Conversation=>({...row(serial++),kind:i<64?'header':'personal',
  cwd:'/'+ '\ud800'.repeat(1023),customName:'\ud800'.repeat(80),lastUsedAt:'2026-11-30T00:00:00.000Z',
  provider:'antigravity',sessions:Array.from({length:i<64?1000:64},()=>({...session(serial++),provider:'antigravity',autoStarted:false}))}));
 const value={...state(conversations),revision:Number.MAX_SAFE_INTEGER};
 const bytes=Buffer.byteLength(JSON.stringify(value),'utf8');t.diagnostic(`maximum fixture bytes: ${bytes}`);
 assert.ok(bytes<=CONVERSATION_FILE_LIMIT,`${bytes} exceeds ${CONVERSATION_FILE_LIMIT}`);
 assert.equal(validateConversations(value).conversations.length,576);
});

test('conversation persistence, no-op revisions, allowed fields and detached snapshots',async t=>{
 const {file,store}=await fixture(t);
 await assert.rejects(store.create(input),code('NOT_OPEN'));
 await store.open();assert.deepEqual(store.snapshot(),state());await assert.rejects(fs.lstat(file),{code:'ENOENT'});
 const c=await store.create(input);assert.equal(store.snapshot().revision,1);
 await store.appendSession(c.id,session(1),{expectedCurrentId:null});
 await store.rename(c.id,'  name  ');await store.touch(c.id);const rev=store.snapshot().revision;
 await store.touch(c.id);await store.rename(c.id,'name');await store.rebind(c.id,{cwd:input.cwd});assert.equal(store.snapshot().revision,rev);
 const copy=store.snapshot();copy.conversations[0].sessions[0].id=uuid(90);copy.conversations.length=0;
 const reopened=new ConversationStore(file);await reopened.open();assert.deepEqual(reopened.snapshot(),store.snapshot());
 const saved=JSON.parse(await fs.readFile(file,'utf8'));
 assert.deepEqual(Object.keys(saved).sort(),['conversations','revision','version']);
 assert.deepEqual(Object.keys(saved.conversations[0]).sort(),['customName','cwd','deskId','id','kind','lastUsedAt','projectId','provider','sessions']);
 assert.deepEqual(Object.keys(saved.conversations[0].sessions[0]).sort(),['autoStarted','id','provider']);
 await store.rename(c.id,null);assert.equal(store.snapshot().conversations[0].customName,null);
});

for(const stage of ['writeFile','sync','rename'] as const)test(`conversation ${stage} failure preserves bytes, memory and queue`,async t=>{
 let fail=false;
 const overrides:Partial<ConversationStoreFs>=stage==='rename'?{rename:async(a,b)=>{if(fail){fail=false;throw Error('private fixture');}return fs.rename(a,b);}}:{
  open:async(...args)=>{
   const handle=await fs.open(...args);
   if(!String(args[0]).endsWith('.tmp'))return handle;
   return new Proxy(handle,{get(target,key){if(key===stage)return async(...values:unknown[])=>{if(fail){fail=false;throw Error('private fixture');}return (target[key] as Function).apply(target,values);};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}});
  }};
 const {dir,file,store}=await fixture(t,overrides);await store.open();const c=await store.create(input);
 const before=store.snapshot(),bytes=await fs.readFile(file);fail=true;
 await assert.rejects(store.rename(c.id,'changed'),code('WRITE_FAILED'));
 assert.deepEqual(await fs.readFile(file),bytes);assert.deepEqual(store.snapshot(),before);
 assert.equal((await fs.readdir(dir)).filter(x=>x.endsWith('.tmp')).length,0);
 await store.rename(c.id,'retry');assert.equal(store.snapshot().revision,before.revision+1);
});

for(const [name,bytes] of [
 ['JSON',Buffer.from('{broken')],['UTF8',Buffer.from([0xc3,0x28])],['unknown',Buffer.from(JSON.stringify({...state(),secret:'fixture'}))],
 ['version',Buffer.from(JSON.stringify({...state(),version:9}))],['row',Buffer.from(JSON.stringify(state([row(),{...row(2),deskId:12}])))]
] as const)test(`conversation corrupt ${name} keeps original and exact backup`,async t=>{
 const {dir,file,store}=await fixture(t);await fs.writeFile(file,bytes);await store.open();
 assert.equal(store.status.readOnly,true);assert.ok(store.status.backup);assert.equal(store.status.backup,store.status.backup!.split(/[\\/]/).at(-1));
 assert.deepEqual(await fs.readFile(file),bytes);assert.deepEqual(await fs.readFile(join(dir,store.status.backup!)),bytes);
 await assert.rejects(store.create(input),code('READ_ONLY'));
});

test('conversation backup failure, collision and unsafe or oversized files',async t=>{
 const a=await fixture(t,{open:async(...args)=>{if(args[1]==='wx')throw Error('private fixture');return fs.open(...args);}});
 await fs.writeFile(a.file,'broken');await a.store.open();assert.equal(a.store.status.readOnly,true);assert.equal(a.store.status.backup,null);assert.equal(await fs.readFile(a.file,'utf8'),'broken');
 let reads=0;
 const b=await fixture(t,{open:async(...args)=>{reads++;return fs.open(...args);}});
 const handle=await fs.open(b.file,'w');await handle.truncate(CONVERSATION_FILE_LIMIT+1);await handle.close();
 await b.store.open();assert.equal(reads,0);assert.equal(b.store.status.reason,'FILE_LIMIT');
 const c=await fixture(t,{lstat:async()=>({isFile:()=>false,isSymbolicLink:()=>true} as never),open:async()=>{throw Error('must not read');}});
 await c.store.open();assert.equal(c.store.status.readOnly,true);
 const d=await fixture(t);await fs.mkdir(d.file);await d.store.open();assert.equal(d.store.status.readOnly,true);
 let collisions=0;
 const e=await fixture(t,{open:async(...args)=>{if(args[1]==='wx'&&collisions++===0)throw Object.assign(Error(),{code:'EEXIST'});return fs.open(...args);}});
 await fs.writeFile(e.file,'broken');await e.store.open();assert.ok(e.store.status.backup?.endsWith('.1'));assert.equal(collisions,2);
});

test('conversation serial changes and competing expected revisions',async t=>{
 const {store}=await fixture(t);await store.open();const c=await store.create(input);
 await Promise.all(Array.from({length:8},(_,i)=>store.rename(c.id,`name ${i}`)));
 assert.equal(store.snapshot().conversations[0].customName,'name 7');assert.equal(store.snapshot().revision,9);
 const results=await Promise.allSettled([store.rename(c.id,'one',{expectedRevision:9}),store.rename(c.id,'two',{expectedRevision:9})]);
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
 assert.ok(results.some(x=>x.status==='rejected'&&code('REVISION_CONFLICT')(x.reason)));
 await assert.rejects(store.removeConversation(c.id,{expectedRevision:0}),code('REVISION_CONFLICT'));
});

test('conversation current ID, global duplicate, personal provider and explicit removal',async t=>{
 const {store}=await fixture(t);await store.open();const a=await store.create(input),b=await store.create({...input,kind:'personal'});
 await assert.rejects(store.appendSession(a.id,session(1),{expectedCurrentId:uuid(5)}),code('CURRENT_CHANGED'));
 await store.appendSession(a.id,session(1),{expectedCurrentId:null});
 await assert.rejects(store.appendSession(b.id,session(1),{expectedCurrentId:null}),code('DUPLICATE_SESSION'));
 await assert.rejects(store.appendSession(b.id,{...session(2),provider:'codex'},{expectedCurrentId:null}),code('INVALID'));
 await assert.rejects(store.appendSession(a.id,session(2),{} as never),code('INVALID'));
 await assert.rejects(store.removeSession(a.id,session(1)),code('CURRENT_SESSION'));
 await store.appendSession(a.id,{...session(2),provider:'codex'},{expectedCurrentId:uuid(1),cwd:'/changed'});
 assert.equal(store.snapshot().conversations[0].provider,'codex');await store.removeSession(a.id,session(1));
 assert.equal(store.snapshot().conversations[0].sessions.length,1);
 await assert.rejects(store.removeSession(a.id,session(3)),code('NOT_FOUND'));
 await store.removeConversation(a.id);await assert.rejects(store.rename(a.id,'missing'),code('NOT_FOUND'));
});

test('conversation rebind validates only provided fields and preserves history and name',async t=>{
 const {store}=await fixture(t);await store.open();const a=await store.create({...input,projectId:'project-a'}),b=await store.create(input);
 await store.appendSession(b.id,session(1),{expectedCurrentId:null});await store.rename(b.id,'kept');
 await assert.rejects(store.rebind(b.id,{projectId:'project-a'}),code('HEADER_EXISTS'));
 await store.rebind(b.id,{projectId:'project-b',deskId:null,cwd:'/new'});
 const result=store.snapshot().conversations[1];assert.equal(result.customName,'kept');assert.equal(result.sessions.length,1);assert.equal(result.projectId,'project-b');
 await assert.rejects(store.create({...input,projectId:'project-a'}),code('HEADER_EXISTS'));
 await assert.rejects(store.rebind(a.id,{deskId:12}),code('INVALID'));
 await assert.rejects(store.rename(b.id,'a\nsecret'),code('INVALID'));
});

for(const [kind,count,limit] of [['header',64,1000],['personal',512,64]] as const)test(`conversation ${kind} conversation and session boundaries`,async t=>{
 const {file,store}=await fixture(t);
 const rows=Array.from({length:count-1},(_,i)=>({...row(i+1),kind}));
 rows[0].sessions=Array.from({length:limit-1},(_,i)=>session(2000+i));
 await fs.writeFile(file,JSON.stringify(state(rows)));await store.open();
 await store.create({...input,kind});await assert.rejects(store.create({...input,kind}),code('CONVERSATION_LIMIT'));
 await store.appendSession(rows[0].id,session(5000),{expectedCurrentId:rows[0].sessions.at(-1)!.id});
 await assert.rejects(store.appendSession(rows[0].id,session(5001),{expectedCurrentId:uuid(5000)}),code('SESSION_LIMIT'));
 if(kind==='personal')await assert.rejects(store.appendSession(rows[0].id,session(5001),{expectedCurrentId:uuid(5000),dropOldest:true}),code('SESSION_LIMIT'));
 else{
  const result=await store.appendSession(rows[0].id,session(5001),{expectedCurrentId:uuid(5000),dropOldest:true});assert.equal(result.dropped,1);
  const sessions=store.snapshot().conversations[0].sessions;assert.equal(sessions.length,limit);assert.equal(sessions[0].id,uuid(2001));assert.equal(sessions.at(-1)!.id,uuid(5001));
 }
 const over=store.snapshot();over.conversations.push({...row(99999),kind});assert.throws(()=>validateConversations(over));
 const overSessions=state([{...row(),kind,sessions:Array.from({length:limit+1},(_,i)=>session(i+2000))}]);assert.throws(()=>validateConversations(overSessions));
});

test('conversation import order, invalid IDs, cross-row conflicts, atomic retry and one-shot',async t=>{
 let fail=true;
 const {file,store}=await fixture(t,{rename:async(a,b)=>{if(fail){fail=false;throw Error('fixture');}await fs.rename(a,b);}});await store.open();
 const rows=[{projectId:'a',deskId:0,cwd:'/a',currentId:uuid(1).toUpperCase(),previousIds:[uuid(1),uuid(2),uuid(2),uuid(3),'invalid']},
  {projectId:null,deskId:1,cwd:'/b',currentId:uuid(3),previousIds:[uuid(4)]},{projectId:null,deskId:2,cwd:'/c',currentId:null,previousIds:['bad']}];
 const before=structuredClone(rows);await assert.rejects(store.importHeaders(rows),code('WRITE_FAILED'));assert.deepEqual(store.snapshot(),state());
 const result=await store.importHeaders(rows);assert.equal(result.imported,true);assert.equal(result.skipped,2);assert.deepEqual(result.conflicts,[uuid(3)]);assert.deepEqual(rows,before);
 const saved=store.snapshot();assert.equal(saved.revision,1);assert.equal(saved.conversations.length,2);
 assert.deepEqual(saved.conversations[0].sessions.map(s=>s.id),[uuid(2),uuid(1)]);assert.deepEqual(saved.conversations[1].sessions.map(s=>s.id),[uuid(4)]);
 assert.ok(saved.conversations.every(c=>c.lastUsedAt===null&&c.sessions.every(s=>s.autoStarted===null&&s.provider==='claude-code')));
 assert.equal((await store.importHeaders(rows)).imported,false);assert.deepEqual(store.snapshot(),saved);
 const reopened=new ConversationStore(file);await reopened.open();assert.equal((await reopened.importHeaders(rows)).imported,false);
});

test('conversation import empty rows persists completion and duplicate projects are atomic INVALID',async t=>{
 const {file,store}=await fixture(t);await store.open();const value={projectId:'p',deskId:0,cwd:'/a',currentId:null,previousIds:[]};
 await assert.rejects(store.importHeaders([value,value]),code('INVALID'));await assert.rejects(fs.lstat(file),{code:'ENOENT'});
 assert.equal((await store.importHeaders([])).imported,true);assert.equal(store.snapshot().revision,1);assert.equal((await store.importHeaders([])).imported,false);
 const b=await fixture(t);await b.store.open();await b.store.create(input);assert.equal((await b.store.importHeaders([])).imported,false);
});

test('conversation external edits, deletion and unexpected creation never overwritten',async t=>{
 for(const mode of ['edit','delete','create'] as const){
  const {file,store}=await fixture(t);await store.open();const c=mode==='create'?null:await store.create(input);const before=store.snapshot();
  if(mode==='delete')await fs.unlink(file);else await fs.writeFile(file,'external fixture bytes');
  const mutate=()=>c?store.rename(c.id,'new'):store.create(input);
  await assert.rejects(mutate(),code('EXTERNAL_CHANGE'));assert.equal(store.status.reason,'EXTERNAL_CHANGE');assert.deepEqual(store.snapshot(),before);
  await assert.rejects(mutate(),code('READ_ONLY'));
  if(mode==='delete')await assert.rejects(fs.lstat(file),{code:'ENOENT'});else assert.equal(await fs.readFile(file,'utf8'),'external fixture bytes');
 }
});

test('conversation file size rejection, revision overflow and validation leave original untouched',async t=>{
 const {file,store}=await fixture(t);await store.open();
 await assert.rejects(store.create({...input,projectId:'a'.repeat(CONVERSATION_FILE_LIMIT)}),code('FILE_LIMIT'));
 assert.deepEqual(store.snapshot(),state());await assert.rejects(fs.lstat(file),{code:'ENOENT'});
 await assert.rejects(store.create({...input,kind:'personal',projectId:'p'}),code('INVALID'));
 const exhausted=await fixture(t);await fs.writeFile(exhausted.file,JSON.stringify({...state(),revision:Number.MAX_SAFE_INTEGER}));await exhausted.store.open();
 const before=await fs.readFile(exhausted.file);await assert.rejects(exhausted.store.create(input),code('INVALID'));
 assert.deepEqual(await fs.readFile(exhausted.file),before);assert.equal(exhausted.store.snapshot().revision,Number.MAX_SAFE_INTEGER);
});

test('conversation all mutations honor revision checks and a delayed open rejects early changes',async t=>{
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 const {store}=await fixture(t,{lstat:async(...args)=>{await gate;return fs.lstat(...args);}});
 const opening=store.open();await assert.rejects(store.create(input),code('NOT_OPEN'));release();await opening;
 const c=await store.create(input),stale={expectedRevision:0};
 for(const operation of [()=>store.create(input,stale),()=>store.appendSession(c.id,session(1),{...stale,expectedCurrentId:null}),
  ()=>store.rename(c.id,null,stale),()=>store.touch(c.id,stale),()=>store.rebind(c.id,{},stale),()=>store.removeConversation(c.id,stale),
  ()=>store.removeSession(c.id,session(1),stale),()=>store.importHeaders([],stale)])await assert.rejects(operation(),code('REVISION_CONFLICT'));
});

test('conversation UUID case duplicates, queued inputs and returned values cannot mutate storage',async t=>{
 const {store}=await fixture(t);await store.open();const c=await store.create(input);
 const mixed={...session(1),id:'ABCDEFAB-CDEF-ABCD-EFAB-CDEFABCDEFAB'};
 const options={expectedCurrentId:null,expectedRevision:1};const pending=store.appendSession(c.id,mixed,options);
 mixed.id=uuid(99);options.expectedRevision=0;
 const result=await pending;assert.equal(result.conversation.sessions[0].id,'abcdefab-cdef-abcd-efab-cdefabcdefab');
 result.conversation.sessions.length=0;assert.equal(store.snapshot().conversations[0].sessions.length,1);
 await assert.rejects(store.appendSession(c.id,{...session(2),id:'ABCDEFAB-CDEF-ABCD-EFAB-CDEFABCDEFAB'},
  {expectedCurrentId:'ABCDEFAB-CDEF-ABCD-EFAB-CDEFABCDEFAB'}),code('DUPLICATE_SESSION'));
});
test('explicit edits check detached latest rows before mutation and preserve rejected bytes and revision',async t=>{
 const f=await fixture(t);await f.store.open();const c=await f.store.create({kind:'personal',projectId:null,deskId:0,provider:'codex',cwd:'/fixture'});
 const before=await fs.readFile(f.file),revision=f.store.revision;
 const rejected=new ConversationStoreError('CONVERSATION_CHANGED');
 await assert.rejects(f.store.removeConversation(c.id,{},copy=>{copy.deskId=9;throw rejected;}),error=>error===rejected);
 assert.deepEqual(await fs.readFile(f.file),before);assert.equal(f.store.revision,revision);
 assert.equal(f.store.personalDeskId(c.id),0);assert.equal(f.store.personalDeskId(uuid(999)),undefined);
 await f.store.rebind(c.id,{deskId:1},{},copy=>{assert.equal(copy.deskId,0);copy.sessions.push(session(99));});
 assert.equal(f.store.personalDeskId(c.id),1);assert.equal(f.store.conversation(c.id)!.sessions.length,0);
 const bytes=await fs.readFile(f.file);assert.equal(f.store.personalDeskId(c.id),1);assert.deepEqual(await fs.readFile(f.file),bytes);
});

test('session edit callbacks see earlier queued updates and rejection precedes any session removal',async t=>{
 const {store,file}=await fixture(t);await store.open();const c=await store.create(input);
 await store.appendSession(c.id,session(1),{expectedCurrentId:null});await store.appendSession(c.id,session(2),{expectedCurrentId:uuid(1)});
 const naming=store.rename(c.id,'latest');let calls=0;
 const deleting=store.removeSession(c.id,session(1),{},copy=>{
  calls++;assert.equal(copy.customName,'latest');assert.deepEqual(copy.sessions,[session(1),session(2)]);copy.sessions.length=0;
 });
 await naming;await deleting;assert.equal(calls,1);assert.deepEqual(store.conversation(c.id)!.sessions,[session(2)]);
 const before=await fs.readFile(file),revision=store.revision;
 await assert.rejects(store.removeSession(c.id,session(2),{},()=>{throw new ConversationStoreError('CONVERSATION_BUSY');}),code('CONVERSATION_BUSY'));
 assert.deepEqual(await fs.readFile(file),before);assert.equal(store.revision,revision);
});
