import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createServer,request,type IncomingHttpHeaders,type IncomingMessage,type ServerResponse} from 'node:http';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createConversationApi} from '../backend/conversation-api.js';
import {ConversationStoreError,type ConversationEdit,type ConversationCheck} from '../backend/conversation-store.js';
import {RuntimeManager} from '../backend/runtime.js';
import {createWorldServer} from '../backend/server.js';
import {WorldStore} from '../backend/store.js';
import {readSessionHistory,readSessionHistoryBackward} from '../backend/session-history.js';
import type {Conversation} from '../shared/conversations.js';
import type {Desk,Project} from '../shared/workplace.js';
import type {SessionHistoryResponse,SessionHistoryBackwardResponse} from '../shared/session-history.js';

const id=(n:number)=>`00000000-0000-0000-0000-${n.toString(16).padStart(12,'0')}`;
const session=(n:number,provider:Conversation['provider']='claude-code')=>({id:id(n),provider,autoStarted:false});
const row=(n=1,fields:Partial<Conversation>={}):Conversation=>({id:id(n),kind:'personal',projectId:null,deskId:0,
 provider:'claude-code',cwd:'/fixture',customName:null,lastUsedAt:null,sessions:[session(n+1000)],...fields});
const path='/api/workplace/conversations';
const ok=(text='hello'):SessionHistoryResponse=>({status:'ok',entries:[{kind:'user',text}],done:true,cursor:null});
const page=(fields:Partial<Extract<SessionHistoryBackwardResponse,{status:'ok'}>>={}):SessionHistoryBackwardResponse=>
 ({status:'ok',entries:[],cursor:null,done:true,bounded:false,...fields});
type Dependencies=NonNullable<Parameters<typeof createConversationApi>[2]>;
function deferred<T=void>(){let resolve!:(value:T|PromiseLike<T>)=>void;const promise=new Promise<T>(r=>{resolve=r;});return{promise,resolve};}
async function direct(api:ReturnType<typeof createConversationApi>,suffix:string){
 let status=0,data:any;
 const target=path+suffix;
 const req={headers:{'x-agent-world-token':'token'},method:'GET'} as unknown as IncomingMessage;
 const res={setHeader:()=>{},writeHead:(value:number)=>{status=value;},end:(text:string)=>{data=JSON.parse(text);}} as unknown as ServerResponse;
 await api(req,res,target.split('?')[0],new URL(target,'http://fixture').searchParams,'token');return{status,data};
}

async function fixture(t:TestContext,rows=[row()],dependencies:Dependencies={}){
 let conversations=structuredClone(rows),revision=7,readOnly=false,desks:Desk[]=[],projects:Project[]=[];
 const runtime={savedConversations:()=>({conversations:structuredClone(conversations),revision,readOnly}),snapshot:()=>({desks,projects}),
  editConversation:async(key:string,edit:ConversationEdit,check:ConversationCheck)=>{
   if(readOnly)throw new ConversationStoreError('READ_ONLY');
   const c=conversations.find(c=>c.id===key);if(!c)throw new ConversationStoreError('NOT_FOUND');check(structuredClone(c));
   if(edit.action==='delete'){conversations=conversations.filter(row=>row!==c);revision++;return;}
   if(edit.action==='session'){
    const index=c.sessions.findIndex(s=>s.id===edit.session.id&&s.provider===edit.session.provider);
    if(index===c.sessions.length-1)throw new ConversationStoreError('CURRENT_SESSION');c.sessions.splice(index,1);
   }else if(edit.deskId!==undefined)c.deskId=edit.deskId;else c.projectId=edit.projectId;
   revision++;return structuredClone(c);
  },
  renameConversation:async(key:string,name:string|null,options:{expectedCustomName?:string|null})=>{
   if(readOnly)throw new ConversationStoreError('READ_ONLY');
   const c=conversations.find(c=>c.id===key);if(!c)throw new ConversationStoreError('NOT_FOUND');
   if(c.customName!==options.expectedCustomName)throw new ConversationStoreError('NAME_CHANGED');
   if(c.customName!==name){c.customName=name;revision++;}return structuredClone(c);
  }};
 const api=createConversationApi(runtime,{claude:undefined,codex:undefined},{forward:async()=>ok(),backward:async()=>page(),...dependencies});
 const server=createServer(async(req,res)=>{
  if(!await api(req,res,(req.url??'').split('?')[0],new URL(req.url??'/', 'http://fixture').searchParams,'token')){res.writeHead(418);res.end('{}');}
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>{server.closeAllConnections();server.close();});
 const port=(server.address() as {port:number}).port,origin=`http://127.0.0.1:${port}`;
 const call=(suffix='',options:{method?:string;body?:string;headers?:IncomingHttpHeaders;token?:boolean}={})=>new Promise<{status:number;data:any;headers:IncomingHttpHeaders}>(resolve=>{
  const req=request({hostname:'127.0.0.1',port,path:suffix.startsWith('/api/')?suffix:path+suffix,method:options.method??'GET',
   headers:{...(options.token===false?{}:{'x-agent-world-token':'token'}),...options.headers}},res=>{
   let data='';res.on('data',chunk=>{data+=chunk;});res.on('end',()=>resolve({status:res.statusCode!,data:JSON.parse(data),headers:res.headers}));
  });req.end(options.body);
 });
 const post=(suffix:string,value:unknown,headers:IncomingHttpHeaders={})=>call(suffix,{method:'POST',body:JSON.stringify(value),headers:{Origin:origin,'Content-Type':'application/json',...headers}});
 return{api,runtime,call,post,origin,get rows(){return conversations;},set rows(value:Conversation[]){conversations=value;},set readOnly(value:boolean){readOnly=value;},
  set desks(value:Desk[]){desks=value;},set projects(value:Project[]){projects=value;}};
}

test('conversation routes authenticate first and validate methods, queries, UUIDs and POST bodies',async t=>{
 const f=await fixture(t);
 for(const suffix of ['',`/${id(1)}/name`,`/${id(1)}/topic`,`/${id(1)}/history`,'/unknown']){
  assert.equal((await f.call(suffix,{token:false})).status,403);
 }
 for(const [suffix,allow] of [['','GET'],[`/${id(1)}/name`,'POST'],[`/${id(1)}/topic`,'GET'],[`/${id(1)}/history`,'GET']]){
  const r=await f.call(suffix,{method:'DELETE'});assert.equal(r.status,405);assert.equal(r.headers.allow,allow);
 }
 assert.equal((await f.call('/unknown')).status,404);
 for(const suffix of ['/bad/history',`/${id(1)}%2Fother/history`,`/${id(1)}/history?cursor=a&cursor=b`,
  `/${id(1)}/history?cursor=${'x'.repeat(4097)}`,`/${id(1)}/topic?cursor=a`,'?provider=codex',`/${id(1)}/history?session=x`])assert.equal((await f.call(suffix)).status,400);
 assert.equal((await f.call(path+'X')).status,418);
 assert.equal((await f.call('/%2e%2e/history')).status,400);
 assert.equal((await f.call('/../desks/0/history')).status,404);
 assert.equal((await f.call('/%2e%2e/desks/0/history')).status,404);
 assert.equal((await f.call(`/${id(999)}/topic`)).status,404);
 f.rows.push(row(31));assert.equal((await f.call(`/${id(31).toUpperCase()}/topic`)).status,200);
 const suffix=`/${id(1)}/name`,body=JSON.stringify({customName:'name',expectedCustomName:null});
 assert.equal((await f.call(suffix,{method:'POST',body,headers:{'Content-Type':'application/json'}})).status,403);
 assert.equal((await f.post(suffix,{}, {'Content-Type':'text/plain'})).status,415);
 assert.equal((await f.call(suffix,{method:'POST',body:'{',headers:{Origin:f.origin,'Content-Type':'application/json'}})).status,400);
 assert.equal((await f.post(suffix,{customName:'x'.repeat(17000),expectedCustomName:null})).status,413);
 for(const name of ['', '  ', 'x'.repeat(81),'x\u0000',4,{},undefined])assert.equal((await f.post(suffix,{customName:name,expectedCustomName:null})).status,400);
 for(const value of [{customName:'x'}, {customName:'x',expectedCustomName:null,provider:'codex'},{customName:'x',expectedCustomName:4}])assert.equal((await f.post(suffix,value)).status,400);
 assert.equal((await f.post(suffix,{customName:' name ',expectedCustomName:null})).data.conversation.customName,'name');
 assert.equal((await f.post(suffix,{customName:'name',expectedCustomName:null})).data.code,'NAME_CHANGED');
 assert.equal((await f.post(suffix,{customName:null,expectedCustomName:'name'})).data.conversation.customName,null);
 const boundary=JSON.stringify({customName:null,expectedCustomName:null});
 assert.equal((await f.call(suffix,{method:'POST',body:boundary+' '.repeat(16384-Buffer.byteLength(boundary)),headers:{Origin:f.origin,'Content-Type':'application/json; charset=utf-8'}})).status,200);
 f.readOnly=true;assert.equal((await f.post(suffix,{customName:'x',expectedCustomName:null})).status,503);
});

test('rename maps only known storage errors, never retries automatically and permits a later explicit retry',async t=>{
 const f=await fixture(t),suffix=`/${id(1)}/name`,value={customName:'saved',expectedCustomName:null};
 const rename=f.runtime.renameConversation;let calls=0;
 for(const [code,status] of [['INVALID',400],['NOT_FOUND',404],['NAME_CHANGED',409],['READ_ONLY',503],['NOT_OPEN',503],['EXTERNAL_CHANGE',503],['FILE_LIMIT',503],['WRITE_FAILED',503]] as const){
  f.runtime.renameConversation=async()=>{calls++;throw new ConversationStoreError(code);};
  const before=calls,result=await f.post(suffix,value);assert.equal(result.status,status);assert.equal(result.data.code,code);assert.equal(calls,before+1);
 }
 f.runtime.renameConversation=async()=>{throw Error('private-path '+id(1001));};
 assert.deepEqual((await f.post(suffix,value)).data,{code:'INTERNAL',error:'대화 요청을 처리하지 못했어요.'});
 f.runtime.renameConversation=rename;assert.equal((await f.post(suffix,value)).status,200);
 const result=(await f.post(suffix,{customName:'saved',expectedCustomName:'saved'})).data;
 const {sessions,...fields}=row(1);
 assert.equal(result.revision,8);assert.deepEqual(result.conversation,{...fields,stateKey:result.conversation.stateKey,customName:'saved',sessionCount:1,historySupported:true,linked:false});
});

test('list returns every saved row, stable newest order and live links without history reads or session IDs',async t=>{
 let reads=0;const rows=[row(1),row(2),row(3,{lastUsedAt:'2026-11-30T00:00:00.000Z'}),row(4,{lastUsedAt:'2026-11-30T00:00:00.000Z'}),
  row(5,{kind:'header',projectId:'project',deskId:1}),row(6,{kind:'header',deskId:2}),row(7,{provider:'antigravity',sessions:[session(1007,'antigravity')]})];
 const f=await fixture(t,rows,{forward:async()=>{reads++;return ok();},backward:async()=>{reads++;return page();}});
 f.projects=[{id:'project',name:'P',rootCwd:'/project'}];
 f.desks=[{id:0,x:0,z:0,provider:'claude-code',projectCwd:'/fixture'},
  {id:1,x:0,z:0,provider:'claude-code',projectId:'project',projectCwd:'/project',header:true},
  {id:2,x:0,z:0,provider:'claude-code',projectCwd:'/fixture/',header:true}];
 let result=(await f.call()).data;
 assert.deepEqual(result.items.map((c:Conversation)=>c.id),[4,3,7,6,5,2,1].map(id));
 assert.ok(result.items.find((c:Conversation)=>c.id===id(5)).linked);assert.ok(result.items.find((c:Conversation)=>c.id===id(6)).linked);
 assert.ok(result.items.find((c:Conversation)=>c.id===id(1)).linked);assert.equal(result.items[2].historySupported,false);
 assert.equal(reads,0);for(const c of rows)for(const s of c.sessions)assert.ok(!JSON.stringify(result).includes(s.id));
 f.projects=[];assert.equal((await f.call()).data.items.find((c:Conversation)=>c.id===id(5)).linked,false);
 for(const fields of [{header:true},{projectCwd:'/other'},{provider:'codex' as const},{projectCwd:undefined}, {projectId:'registered'}]){
  f.projects=[{id:'registered',name:'p',rootCwd:'/fixture'}];f.desks=[{id:0,x:0,z:0,provider:'claude-code',projectCwd:'/fixture',...fields}];
  assert.equal((await f.call()).data.items.find((c:Conversation)=>c.id===id(1)).linked,false);
 }
 for(const fields of [{header:false},{projectCwd:'/other'},{provider:'codex' as const},{projectId:'registered'}]){
  f.desks=[{id:2,x:0,z:0,provider:'claude-code',projectCwd:'/fixture',header:true,...fields}];
  assert.equal((await f.call()).data.items.find((c:Conversation)=>c.id===id(6)).linked,false);
 }
 f.readOnly=true;assert.equal((await f.call()).data.readOnly,true);
 f.rows=Array.from({length:576},(_,n)=>row(n+1));assert.equal((await f.call()).data.items.length,576);
});

test('topic uses 24 code points, normalized redacted user text and only a single complete Codex wrapper is skipped',async t=>{
 const samples=[['  한글😀'.repeat(10),Array.from('한글😀 '.repeat(10)).slice(0,24).join('')],
  ['<environment_context>system</environment_context>','next'],
  ['prefix <environment_context>system</environment_context>','prefix <environment_cont'],
  ['<environment_context>unfinished','<environment_context>unf'],
  ['<environment_context>a</environment_context> user <environment_context>b</environment_context>','<environment_context>a</']];
 for(const [text,expected] of samples){
  const f=await fixture(t,[row(1,{provider:'codex',sessions:[session(101,'codex')]})],{forward:async()=>({status:'ok',entries:[{kind:'user',text},{kind:'user',text:'next'}],done:true,cursor:null})});
  assert.equal((await f.call(`/${id(1)}/topic`)).data.topic,expected);
 }
 const controls=await fixture(t,[row()],{forward:async()=>ok(' \u0001 \n foo\t\tbar  ')});
 assert.equal((await controls.call(`/${id(1)}/topic`)).data.topic,'foo bar');
 const dir=await mkdtemp(join(tmpdir(),'conversation-topic-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=join(dir,'projects','fixture',id(1001)+'.jsonl');await mkdir(dirname(file),{recursive:true});
 await writeFile(file,JSON.stringify({type:'user',message:{content:'sk-proj-'+'a'.repeat(50)}})+'\n');
 const real=await fixture(t,[row()],{forward:options=>readSessionHistory({...options,roots:{claude:dir,codex:undefined}})});
 const text=(await real.call(`/${id(1)}/topic`)).data.topic;assert.ok(text);assert.ok(!text.includes('a'.repeat(10)));
});

test('topic skips missing sessions, headers and AGY, with two successful pages and four session attempts maximum',async t=>{
 let calls=0;
 const f=await fixture(t,[row(1,{sessions:[session(11),session(12)]})],{forward:async options=>{calls++;return options.id===id(11)?{status:'not-found',message:'unused'}:ok('second');}});
 assert.equal((await f.call(`/${id(1)}/topic`)).data.topic,'second');assert.equal(calls,2);
 const limited=await fixture(t,[row(1,{sessions:[session(11),session(12),session(13),session(14),session(15)]})],{forward:async()=>{calls++;return{status:'unreadable',message:'unused'};}});
 calls=0;assert.equal((await limited.call(`/${id(1)}/topic`)).data.topic,null);assert.equal(calls,4);
 const pages=await fixture(t,[row()],{forward:async()=>{calls++;return{status:'ok',entries:[],cursor:'more',done:false};}});
 calls=0;assert.equal((await pages.call(`/${id(1)}/topic`)).data.topic,null);assert.equal(calls,2);
 for(const c of [row(1,{kind:'header'}),row(1,{provider:'antigravity',sessions:[session(1,'antigravity')]})]){
  const skipped=await fixture(t,[c],{forward:async()=>{throw Error('must not read');}});assert.equal((await skipped.call(`/${id(1)}/topic`)).data.topic,null);
 }
});

test('topic cache expires, caches null and evicts the least recently used of 128 keys',async t=>{
 let clock=0,calls=0;const f=await fixture(t,Array.from({length:130},(_,n)=>row(n+1)),{now:()=>clock,forward:async()=>{calls++;return{status:'unsupported',message:'unused'};}});
 const read=(n:number)=>direct(f.api,`/${id(n)}/topic`);
 await read(1);await read(1);assert.equal(calls,1);clock=60000;await read(1);assert.equal(calls,2);
 for(let n=2;n<=128;n++)await read(n);
 await read(1);await read(129);const before=calls;
 await read(1);assert.equal(calls,before);await read(2);assert.equal(calls,before+1);
 f.rows[0].sessions.push(session(999));await read(1);assert.equal(calls,before+3);
});

test('topic coalesces concurrent keys, limits work to two plus 64 waiting and releases after exceptions',async t=>{
 const gate=deferred(),entered=deferred();let calls=0,active=0,maximum=0,throwOnce=true;
 const f=await fixture(t,Array.from({length:68},(_,n)=>row(n+1)),{forward:async()=>{
  calls++;active++;maximum=Math.max(maximum,active);if(calls===2)entered.resolve();await gate.promise;active--;
  if(throwOnce){throwOnce=false;throw Error('private-path '+id(999));}return ok();
 }});
 const first=direct(f.api,`/${id(1)}/topic`),duplicate=direct(f.api,`/${id(1)}/topic`),second=direct(f.api,`/${id(2)}/topic`);
 await entered.promise;
 const waiting=Array.from({length:64},(_,n)=>direct(f.api,`/${id(n+3)}/topic`));
 const overflow=await direct(f.api,`/${id(67)}/topic`);assert.equal(overflow.status,503);assert.equal(overflow.data.code,'BUSY');
 gate.resolve();const result=await first,other=await duplicate;assert.deepEqual(other,result);assert.equal(result.status,500);
 assert.ok(!JSON.stringify(result).includes('private-path'));await second;await Promise.all(waiting);
 assert.equal(maximum,2);assert.equal(calls,66);assert.equal((await direct(f.api,`/${id(67)}/topic`)).status,200);
 assert.equal((await direct(f.api,`/${id(1)}/topic`)).status,200);
});

test('topic detects changed or deleted rows after reading and does not cache either outcome',async t=>{
 for(const remove of [false,true]){
  const gate=deferred(),entered=deferred();let calls=0;
  const f=await fixture(t,[row()],{forward:async()=>{calls++;entered.resolve();await gate.promise;return ok('private-topic');}});
  const pending=direct(f.api,`/${id(1)}/topic`);await entered.promise;
  f.rows=remove?[]:[row(1,{sessions:[session(77)]})];gate.resolve();const result=await pending;
  assert.equal(result.status,remove?404:200);if(!remove)assert.equal(result.data.topic,null);
  f.rows=[row()];await direct(f.api,`/${id(1)}/topic`);assert.equal(calls,2);
 }
});

test('history joins real JSONL sessions chronologically with stable entry keys and no overlaps',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'conversation-history-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const roots={claude:join(dir,'claude'),codex:join(dir,'codex')};
 const old=join(roots.claude,'projects','fixture',id(11)+'.jsonl'),recent=join(roots.codex,'sessions','2026','11','30','rollout-2026-11-30T00-00-00-'+id(13)+'.jsonl');
 for(const file of [old,recent])await mkdir(dirname(file),{recursive:true});
 await writeFile(old,['old-a','old-b'].map(content=>JSON.stringify({type:'user',message:{content}})+'\n').join(''));
 await writeFile(recent,['<environment_context>keep in history</environment_context>','new-b'].map(text=>JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}})+'\n').join(''));
 const f=await fixture(t,[row(1,{kind:'header',sessions:[session(11),session(12,'antigravity'),session(13,'codex')],provider:'codex'})],
  {backward:options=>readSessionHistoryBackward({...options,roots,limits:{maxEntries:1,now:()=>0}})});
 let cursor:string|null=null,finished=false;const texts:string[]=[],keys=new Set<string>();let seenAgy=false;
 for(let attempt=0;attempt<15;attempt++){
  const result:any=(await f.call(`/${id(1)}/history${cursor?'?cursor='+cursor:''}`)).data;
  assert.equal(result.status,'ok');const chunk:string[]=[];
  for(const section of result.sections){
   if(section.provider==='antigravity'){assert.equal(section.state,'unsupported');assert.equal(section.complete,true);seenAgy=true;}
   for(const entry of section.entries){const key=section.sessionKey+':'+entry.entryKey;assert.ok(!keys.has(key));keys.add(key);chunk.push(entry.text);}
   for(const s of f.rows[0].sessions)assert.ok(!JSON.stringify(section).includes(s.id));
  }
  texts.unshift(...chunk);cursor=result.cursor;
  if(result.done){assert.equal(cursor,null);finished=true;break;}assert.ok(cursor);
 }
 assert.equal(finished,true);assert.equal(seenAgy,true);
 assert.deepEqual(texts,['old-a','old-b','<environment_context>keep in history</environment_context>','new-b']);
});

test('history continues across absent sessions, preserves states and stops after four or 200ms',async t=>{
 let clock=0,calls=0;
 const f=await fixture(t,[row(1,{sessions:Array.from({length:6},(_,n)=>session(n+11))})],{now:()=>clock,backward:async()=>{calls++;return{status:'not-found',message:'unused'};}});
 let result=(await f.call(`/${id(1)}/history`)).data;
 assert.equal(result.sections.length,4);assert.equal(result.done,false);assert.equal(result.bounded,true);assert.ok(result.cursor);
 result=(await f.call(`/${id(1)}/history?cursor=${result.cursor}`)).data;
 assert.equal(result.sections.length,2);assert.equal(result.done,true);assert.equal(result.cursor,null);assert.equal(calls,6);
 const timed=await fixture(t,[row(1,{sessions:[session(11),session(12),session(13)]})],{now:()=>clock,backward:async()=>{clock+=201;return page();}});
 result=(await timed.call(`/${id(1)}/history`)).data;
 assert.equal(result.sections.length,1);assert.equal(result.done,false);assert.equal(result.bounded,true);assert.ok(result.cursor);
 const empty=await fixture(t,[row(1,{sessions:[]})],{backward:async()=>{throw Error('must not read');}});
 assert.deepEqual((await empty.call(`/${id(1)}/history`)).data,{status:'ok',sections:[],cursor:null,done:true,bounded:false});
 const unreadable=await fixture(t,[row(1,{sessions:[session(11)]})],{backward:async()=>({status:'unreadable',message:'private-error'})});
 result=(await unreadable.call(`/${id(1)}/history`)).data;assert.equal(result.sections[0].state,'unreadable');assert.deepEqual(result.sections[0].entries,[]);
 assert.equal(result.sections[0].complete,true);assert.equal(result.done,true);assert.ok(!JSON.stringify(result).includes('private-error'));
});

test('history stops on empty unfinished pages and discards collected sections when any reader reports changed',async t=>{
 let calls=0;const empty=await fixture(t,[row(1,{sessions:[session(11),session(12)]})],{backward:async()=>{calls++;return page({done:false,cursor:'reader-cursor',bounded:true});}});
 const result=(await empty.call(`/${id(1)}/history`)).data;
 assert.equal(result.done,false);assert.ok(result.cursor);assert.equal(result.sections[0].complete,false);assert.equal(calls,1);
 const changed=await fixture(t,[row(1,{sessions:[session(11),session(12)]})],{backward:async options=>options.id===id(12)?{status:'not-found',message:'unused'}:{status:'changed',message:'private-error'}});
 const response=(await changed.call(`/${id(1)}/history`)).data;
 assert.deepEqual(response,{status:'changed',message:'대화 기록이 변경됐어요. 처음부터 다시 열어 주세요'});assert.equal('sections' in response,false);
});

test('history cursors hide reader IDs, reject tampering, other conversations and restarted keys',async t=>{
 let calls=0;const f=await fixture(t,[row(1),row(2)],{backward:async()=>{calls++;return page({done:false,cursor:Buffer.from(id(1001)).toString('base64url')});}});
 const first=(await f.call(`/${id(1)}/history`)).data,cursor=first.cursor;
 assert.ok(cursor);assert.ok(!Buffer.from(cursor,'base64url').toString('utf8').includes(id(1001)));
 assert.ok(!Buffer.from(cursor,'base64url').toString('utf8').includes(Buffer.from(id(1001)).toString('base64url')));
 for(const value of ['bad',cursor.slice(0,10)+(cursor[10]==='a'?'b':'a')+cursor.slice(11),'',cursor+'=']){
  assert.equal((await f.call(`/${id(1)}/history?cursor=${encodeURIComponent(value)}`)).data.status,'changed');
 }
 assert.equal((await f.call(`/${id(2)}/history?cursor=${cursor}`)).data.status,'changed');assert.equal(calls,1);
 assert.equal((await f.call(`/${id(1)}/history?cursor=${cursor}`)).data.status,'ok');assert.equal(calls,2);
 const restarted=createConversationApi(f.runtime,{claude:undefined,codex:undefined},{backward:async()=>{throw Error('must not read');}});
 assert.equal((await direct(restarted,`/${id(1)}/history?cursor=${cursor}`)).data.status,'changed');
});

test('history cursor tolerates appended sessions and removed older prefixes, but detects reorder and current removal',async t=>{
 const initial=row(1,{sessions:[session(11),session(12),session(13)]});
 for(const mode of ['append','prefix','reorder','remove','top-remove'] as const){
  const reads:string[]=[];
  const f=await fixture(t,[initial],{backward:async options=>{reads.push(options.id!);return page({entries:[{kind:'user',text:options.id??undefined,entryKey:'entry'}]});}});
  const cursor=(await f.call(`/${id(1)}/history`)).data.cursor;
  if(mode==='append')f.rows[0].sessions.push(session(14));
  if(mode==='prefix')f.rows[0].sessions.shift();
  if(mode==='reorder')f.rows[0].sessions=[session(12),session(11),session(13)];
  if(mode==='remove')f.rows[0].sessions.splice(1,1);
  if(mode==='top-remove')f.rows[0].sessions.pop();
  const result=(await f.call(`/${id(1)}/history?cursor=${cursor}`)).data;
  assert.equal(result.status,['append','prefix'].includes(mode)?'ok':'changed');
  if(result.status==='ok')assert.equal(reads.at(-1),id(12));else assert.equal(reads.length,1);
 }
});

test('history rechecks the saved binding during reads and returns 404 for deletion without leaking entries',async t=>{
 for(const mode of ['remove','reorder','provider','delete'] as const){
  const gate=deferred(),entered=deferred();
  const f=await fixture(t,[row(1,{sessions:[session(11),session(12)]})],{backward:async options=>{
   if(mode==='reorder'&&options.id===id(12))return page({entries:[{kind:'user',text:'newer',entryKey:'newer'}]});
   entered.resolve();await gate.promise;return page({entries:[{kind:'user',text:'must not escape',entryKey:'entry'}]});
  }});
  const cursor=mode==='reorder'?(await direct(f.api,`/${id(1)}/history`)).data.cursor:null;
  const pending=direct(f.api,`/${id(1)}/history${cursor?'?cursor='+cursor:''}`);await entered.promise;
  if(mode==='delete')f.rows=[];
  else if(mode==='remove')f.rows[0].sessions.pop();
  else if(mode==='reorder')f.rows[0].sessions.reverse();
  else f.rows[0].sessions[1].provider='codex';
  gate.resolve();const result=await pending;
  assert.equal(result.status,mode==='delete'?404:200);if(mode!=='delete')assert.equal(result.data.status,'changed');
  assert.ok(!JSON.stringify(result).includes('must not escape'));
 }
});

test('history admits four concurrent valid requests without waiting and returns slots after exceptions',async t=>{
 const gate=deferred(),entered=deferred();let calls=0;
 const f=await fixture(t,[row()],{backward:async()=>{calls++;if(calls===4)entered.resolve();await gate.promise;if(calls===4)throw Error('private-error');return page();}});
 const pending=Array.from({length:4},()=>direct(f.api,`/${id(1)}/history`));await entered.promise;
 assert.equal((await f.call(`/${id(1)}/history`,{token:false})).status,403);
 assert.equal((await f.call('/bad/history')).status,400);
 assert.equal((await direct(f.api,`/${id(1)}/history?cursor=bad`)).data.status,'changed');
 const overflow=await direct(f.api,`/${id(1)}/history`);assert.equal(overflow.status,503);assert.equal(overflow.data.code,'BUSY');assert.equal(calls,4);
 gate.resolve();for(const result of await Promise.all(pending))assert.equal(result.status,500);
 assert.equal((await direct(f.api,`/${id(1)}/history`)).status,200);assert.equal(calls,5);
});

test('world server preserves Host, Origin and desk history behavior and APIs never launch or rewrite metadata reads',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'conversation-server-')),layoutFile=join(dir,'workplace.json'),metadata=join(dir,'conversations.json');
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const roots={claude:join(dir,'claude'),codex:join(dir,'codex')};
 const desks=[{id:0,x:0,z:0,provider:'claude-code',projectCwd:dir,claudeSessionId:id(1001)}];
 await writeFile(layoutFile,JSON.stringify({version:2,projects:[],desks}));
 await writeFile(metadata,JSON.stringify({version:1,revision:4,conversations:[row(1,{cwd:dir})]}));
 const file=join(roots.claude,'projects','fixture',id(1001)+'.jsonl');await mkdir(dirname(file),{recursive:true});
 await writeFile(file,JSON.stringify({type:'user',message:{content:'hello fixture'}})+'\n');
 let processes=0;
 const runtime=new RuntimeManager({layoutFile,providers:[],spawn:()=>{processes++;throw Error('must not launch');},chatSpawn:()=>{processes++;throw Error('must not launch');},
  onboarding:{spawn:()=>{processes++;throw Error('must not launch');}},usageLimits:{spawn:()=>{processes++;throw Error('must not launch');}}});
 await runtime.initialize();await runtime.cleanup();
 const server=createWorldServer({store:new WorldStore(),runtime,sessionHistoryRoots:roots,supervisorRequestsFile:join(dir,'requests.json'),supervisorDir:join(dir,'supervisor'),
  projectRoot:dir,dashboardActionsFile:join(dir,'dashboard.jsonl'),approvalDataRoot:dir,approvalEndpointRoot:dir});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{server.closeAllConnections();server.close();runtime.close();await runtime.cleanup();});
 let receivedHost:string|undefined;
 server.prependListener('request',req=>{receivedHost=req.headers.host;});
 // node:http preserves the supplied Host header on the wire for these security checks.
 const requestStatus=(target:string,headers:Record<string,string>,body?:string)=>new Promise<number>((resolve,reject)=>{
  const req=request(target,{method:body===undefined?'GET':'POST',headers},res=>{
   res.resume();res.on('end',()=>resolve(res.statusCode!));
  });
  req.on('error',reject);req.end(body);
 });
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,token=(await(await fetch(base+'/api/bootstrap')).json()).token;
 const headers={'x-agent-world-token':token},before=await readFile(metadata),layoutBefore=await readFile(layoutFile);
 for(const suffix of ['',`/${id(1)}/topic`,`/${id(1)}/history`]){
  assert.equal((await fetch(base+path+suffix,{headers})).status,200);
  assert.equal(await requestStatus(base+path+suffix,{...headers,Host:'evil.invalid'}),403);
  assert.equal(receivedHost,'evil.invalid');
  assert.equal((await fetch(base+path+suffix,{headers:{...headers,Origin:'http://evil.invalid'}})).status,403);
 }
 const history=await(await fetch(base+'/api/workplace/desks/0/history',{headers})).json();
 assert.equal(history.status,'ok');assert.deepEqual(history.entries,[{kind:'user',text:'hello fixture'}]);assert.equal(history.sections,undefined);
 assert.deepEqual(await readFile(metadata),before);assert.deepEqual(await readFile(layoutFile),layoutBefore);
 const post=(body:unknown,extra:Record<string,string>={})=>requestStatus(base+path+`/${id(1)}/name`,{...headers,Origin:base,'Content-Type':'application/json',...extra},JSON.stringify(body));
 const invalidHeaders:Record<string,string>[]=[{Host:'evil.invalid'},{Origin:'http://evil.invalid'},{Origin:base+'/'},{'x-agent-world-token':'wrong'}];
 for(const extra of invalidHeaders){
  assert.equal(await post({customName:'saved',expectedCustomName:null},extra),403);
  if(extra.Host)assert.equal(receivedHost,extra.Host);
 }
 assert.equal(await post({customName:'saved',expectedCustomName:null}),200);
 const renamed=await readFile(metadata);assert.equal(await post({customName:'saved',expectedCustomName:'saved'}),200);assert.deepEqual(await readFile(metadata),renamed);
 assert.deepEqual(await readFile(layoutFile),layoutBefore);assert.deepEqual(JSON.parse(renamed.toString()).conversations[0],{...row(1,{cwd:dir}),customName:'saved'});
 assert.equal(processes,0);
 runtime.close();await runtime.cleanup();
});
test('edit routes use name security checks and enforce exact bodies, opaque keys and no query',async t=>{
 const f=await fixture(t,[row(1,{sessions:[session(1000),session(1001)]})]);
 const state=(await f.call()).data.items[0].stateKey;
 const history=(await f.call(`/${id(1)}/history`)).data,sessionKey=history.sections[0].sessionKey;
 for(const [action,value] of [['delete',{expectedState:state}],['sessions/delete',{sessionKey}],['rebind',{expectedState:state,deskId:1}]] as const){
  const suffix=`/${id(1)}/${action}`;
  assert.equal((await f.call(suffix,{token:false})).status,403);
  const method=await f.call(suffix);assert.equal(method.status,405);assert.equal(method.headers.allow,'POST');
  assert.equal((await f.call(suffix,{method:'POST',body:JSON.stringify(value),headers:{'Content-Type':'application/json'}})).status,403);
  assert.equal((await f.post(suffix,value,{Origin:'http://other'})).status,403);
  assert.equal((await f.post(suffix,value,{'Content-Type':'text/plain'})).status,415);
  assert.equal((await f.post(suffix+'?x=1',value)).status,400);
  assert.equal((await f.post(suffix+'?',value)).status,400);
  assert.equal((await f.post(suffix,{...value,extra:'x'})).data.code,'INVALID');
  for(const invalid of [null,[],{}, {expectedRevision:7}, {...value,[action==='sessions/delete'?'sessionKey':'expectedState']:id(1000)},
   {...value,[action==='sessions/delete'?'sessionKey':'expectedState']:'x'.repeat(43)+'\n'}])assert.equal((await f.post(suffix,invalid)).data.code,'INVALID');
  assert.equal((await f.call(suffix,{method:'POST',body:'{',headers:{Origin:f.origin,'Content-Type':'application/json'}})).status,400);
  const json=JSON.stringify(value),headers={Origin:f.origin,'Content-Type':'application/json; charset=utf-8'};
  const boundary=json+' '.repeat(16384-Buffer.byteLength(json));
  f.runtime.editConversation=async()=>{throw new ConversationStoreError('CONVERSATION_BUSY');};
  assert.equal((await f.call(suffix,{method:'POST',body:boundary,headers})).data.code,'CONVERSATION_BUSY');
  assert.equal((await f.call(suffix,{method:'POST',body:boundary+' ',headers})).status,413);
 }
 const suffix=`/${id(1)}/rebind`;
 for(const value of [{expectedState:state}, {expectedState:state,deskId:1,projectId:'p'}, ...[-1,12,1.5,'1',null].map(deskId=>({expectedState:state,deskId})),
  ...['','p'.repeat(201),1,null].map(projectId=>({expectedState:state,projectId}))])assert.equal((await f.post(suffix,value)).data.code,'INVALID');
});

test('state keys exclude name and time, bind every structural input and change across servers',async t=>{
 const f=await fixture(t),read=async()=>(await f.call()).data.items[0].stateKey,initial=await read();
 assert.match(initial,/^[A-Za-z0-9_-]{43}$/);
 f.rows[0].customName='renamed';f.rows[0].lastUsedAt='2026-11-30T01:00:00.000Z';assert.equal(await read(),initial);
 const base=structuredClone(f.rows[0]);
 const variants:Partial<Conversation>[]=[{id:id(2)},{kind:'header'},{projectId:'p'},{deskId:2},{provider:'codex'},{cwd:'/another'},
  {sessions:[]},{sessions:[...base.sessions,session(1002)]},{sessions:[session(1001,'codex')]},{sessions:[session(1002)]}];
 for(const fields of variants){f.rows=[{...base,...fields}];assert.notEqual(await read(),initial);}
 f.rows=[base];const restarted=createConversationApi(f.runtime,{claude:undefined,codex:undefined});
 assert.notEqual((await direct(restarted,'')).data.items[0].stateKey,initial);
 assert.equal((await f.post(`/${id(1)}/name`,{customName:'another',expectedCustomName:'renamed'})).data.conversation.stateKey,initial);
});

test('edit errors use safe connection messages and correct statuses while name messages stay unchanged',async t=>{
 const f=await fixture(t),value={expectedState:(await f.call()).data.items[0].stateKey};
 const texts={CONVERSATION_CHANGED:'대화 상태가 바뀌었어요. 대화 목록을 다시 확인해 주세요.',CONVERSATION_BUSY:'이 대화나 연결할 헤더를 사용하고 있어요. 실행 중이면 중지한 뒤 다시 시도해 주세요.',
  CURRENT_SESSION:'현재 세션의 연결은 지울 수 없어요.',NOT_LINKABLE:'이 대화는 선택한 곳에 연결할 수 없어요.',HEADER_EXISTS:'이 프로젝트에는 이미 대화가 있어요.'};
 for(const [code,error] of Object.entries(texts)){
  f.runtime.editConversation=async()=>{throw new ConversationStoreError(code as keyof typeof texts);};
  const result=await f.post(`/${id(1)}/delete`,value);assert.equal(result.status,409);assert.deepEqual(result.data,{code,error});
 }
 for(const code of ['INVALID','NOT_FOUND','READ_ONLY','NOT_OPEN','EXTERNAL_CHANGE','FILE_LIMIT','WRITE_FAILED'] as const){
  f.runtime.editConversation=async()=>{throw new ConversationStoreError(code);};
  const result=await f.post(`/${id(1)}/delete`,value);assert.equal(result.status,code==='INVALID'?400:code==='NOT_FOUND'?404:503);assert.equal(result.data.code,code);
  if(result.status===503){assert.match(result.data.error,/대화 연결/);assert.ok(!result.data.error.includes('대화 이름'));}
 }
 f.runtime.editConversation=async()=>{throw Error('/private/'+id(1001));};
 assert.deepEqual((await f.post(`/${id(1)}/delete`,value)).data,{code:'INTERNAL',error:'대화 요청을 처리하지 못했어요.'});
});

test('edit precedence is read-only, missing row, kind, changed state; foreign session keys cannot select IDs',async t=>{
 const f=await fixture(t,[row(1,{sessions:[session(1000),session(1001)]}),row(2)]),items=(await f.call()).data.items;
 const state=items.find((c:Conversation)=>c.id===id(1)).stateKey;
 const foreign=(await f.call(`/${id(2)}/history`)).data.sections[0].sessionKey;
 f.readOnly=true;
 assert.equal((await f.post(`/${id(999)}/delete`,{expectedState:state})).data.code,'READ_ONLY');f.readOnly=false;
 assert.equal((await f.post(`/${id(999)}/delete`,{expectedState:state})).data.code,'NOT_FOUND');
 assert.equal((await f.post(`/${id(1)}/rebind`,{expectedState:'x'.repeat(43),projectId:'p'})).data.code,'INVALID');
 assert.equal((await f.post(`/${id(1)}/delete`,{expectedState:'x'.repeat(43)})).data.code,'CONVERSATION_CHANGED');
 assert.equal((await f.post(`/${id(1)}/sessions/delete`,{sessionKey:foreign})).data.code,'CONVERSATION_CHANGED');
 const history=(await f.call(`/${id(1)}/history`)).data;
 assert.notEqual(state,history.sections[0].sessionKey);
 const result=await f.post(`/${id(1)}/sessions/delete`,{sessionKey:history.sections[0].sessionKey});assert.equal(result.status,200);
 for(const response of [items,history,result.data])for(const n of [1000,1001])assert.ok(!JSON.stringify(response).includes(id(n)));
 assert.match(result.data.conversation.stateKey,/^[A-Za-z0-9_-]{43}$/);
 assert.equal((await f.post(`/${id(1)}/delete`,{expectedState:result.data.conversation.stateKey})).status,200);
 assert.equal((await f.call(`/${id(1)}/topic`)).status,404);assert.equal((await f.call(`/${id(1)}/history`)).status,404);
});
