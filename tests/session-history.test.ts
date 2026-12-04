import assert from 'node:assert/strict';
import {appendFile,link,mkdir,mkdtemp,realpath,rename,rm,symlink,truncate,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {readSessionHistory} from '../backend/session-history.js';
import {redact,redactSecrets} from '../shared/model.js';
import type {SessionHistoryResponse} from '../shared/session-history.js';

const id='11111111-1111-4111-8111-111111111111';
const other='11111111-1111-4111-8111-111111111112';
const at='2026-11-24T00:00:00.123Z';
const claude=(type:string,content:unknown,fields={})=>({type,message:{content},...fields});
const codex=(payload:unknown)=>({type:'response_item',payload});
const row=(value:unknown)=>JSON.stringify(value)+'\n';
function ok(page:SessionHistoryResponse){
 assert.equal(page.status,'ok');
 return page;
}

async function fixture(t:TestContext){
 const temp=await mkdtemp(join(await realpath('.'),'.session-history-'));
 t.after(()=>rm(temp,{recursive:true,force:true}));
 const roots={claude:join(temp,'claude'),codex:join(temp,'codex')};
 const first=join(roots.claude,'projects','first');
 const file=join(roots.claude,'projects','second',id+'.jsonl');
 const rollout=join(roots.codex,'sessions','2026','11','24','rollout-2026-11-24T00-00-00-'+id+'.jsonl');
 for(const folder of [first,dirname(file),dirname(rollout)])await mkdir(folder,{recursive:true});
 const read=(options:Partial<Parameters<typeof readSessionHistory>[0]>={})=>readSessionHistory({agent:'claude',id,roots,...options});
 return {roots,first,file,rollout,read};
}

test('matches exact Claude filenames across project folders and rejects duplicate or invalid IDs',async t=>{
 const {file,first,read}=await fixture(t);
 const data=row(claude('user','hello'));
 for(const name of [other+'.jsonl','prefix-'+id+'.jsonl',id+'.jsonl.bak'])await writeFile(join(first,name),data);
 assert.deepEqual(await read(),{status:'not-found',message:'이 세션의 대화 기록을 찾을 수 없어요'});
 await writeFile(file,data);
 assert.deepEqual(ok(await read()).entries,[{kind:'user',text:'hello'}]);
 await writeFile(join(first,id+'.jsonl'),data);
 assert.deepEqual(await read(),{status:'unreadable',message:'대화 기록을 읽을 수 없어요'});
 for(const bad of ['..','../'+id,'not-a-uuid',id+'\n',id+'\0','C:'+id])
  assert.equal((await read({id:bad})).status,'unreadable');
});

test('rejects a linked projects directory and parent traversal in a configured root',async t=>{
 const {roots,file,read}=await fixture(t);
 await writeFile(file,row(claude('user','must stay private')));
 const projects=join(roots.claude,'projects'),moved=join(dirname(roots.claude),'outside');
 const invalidRoot=roots.claude+'/../claude';
 assert.equal((await read({roots:{...roots,claude:invalidRoot}})).status,'unreadable');
 await rename(projects,moved);
 await symlink(moved,projects,process.platform==='win32'?'junction':'dir');
 assert.deepEqual(await read(),{status:'unreadable',message:'대화 기록을 읽을 수 없어요'});
});

test('rejects an exact transcript name hard linked to a file outside the CLI root',async t=>{
 const {roots,file,read}=await fixture(t);
 const outside=join(dirname(roots.claude),'outside.jsonl');
 await writeFile(outside,row(claude('user','must stay private')));
 await link(outside,file);
 assert.equal((await read()).status,'unreadable');
});

test('allows only Claude conversation blocks and Codex response items',async t=>{
 const {file,rollout,read}=await fixture(t);
 await writeFile(file,[
  claude('user','question',{timestamp:at,cwd:'hidden-path'}),
  claude('user',[{type:'text',text:'more'},{type:'tool_result',content:'hidden-result'}]),
  claude('assistant',[{type:'text',text:'answer'},{type:'tool_use',name:'Read',input:'hidden-input'},
   {type:'thinking',thinking:'hidden-thought'}],{timestamp:at}),
  claude('user','hidden-meta',{isMeta:true}),claude('api-request','hidden-api'),
 ].map(row).join('')+'{broken JSON\n');
 assert.deepEqual(ok(await read()).entries,[
  {kind:'user',text:'question',at},{kind:'user',text:'more'},{kind:'tool-result'},
  {kind:'assistant',text:'answer',at},{kind:'tool-call',toolName:'Read'},{kind:'thinking'},
 ]);
 await writeFile(rollout,[
  codex({type:'message',role:'user',content:[{type:'input_text',text:'question'}]}),
  codex({type:'message',role:'assistant',content:[{type:'output_text',text:'answer'}]}),
  codex({type:'message',role:'developer',content:[{type:'input_text',text:'hidden'}]}),
  codex({type:'reasoning',content:'hidden'}),{type:'event_msg',payload:{message:'hidden'}},
  codex({type:'function_call',name:'exec',arguments:'hidden'}),
  codex({type:'custom_tool_call',name:'apply_patch',input:'hidden'}),
  codex({type:'function_call_output',output:'hidden'}),
  codex({type:'custom_tool_call_output',output:'hidden'}),
 ].map(row).join(''));
 assert.deepEqual(ok(await read({agent:'codex'})).entries,[
  {kind:'user',text:'question'},{kind:'assistant',text:'answer'},
  {kind:'tool-call',toolName:'exec'},{kind:'tool-call',toolName:'apply_patch'},
  {kind:'tool-result'},{kind:'tool-result'},
 ]);
});

test('masks complete and incomplete credentials before clipping display fields',async t=>{
 const {file,read}=await fixture(t);
 const secret='sk-'+'fixtureONLY012345678901234';
 const json=JSON.stringify({api_key:'quoted"secret-value',password:'literal-secret, with spaces'});
 const pem='-----BEGIN OPENSSH PRIVATE KEY-----\nprivate-fixture\n-----END OPENSSH PRIVATE KEY-----';
 await writeFile(file,[
  claude('user',`${secret} Bearer fake-bearer ${json}\n${pem}\tleft\x1bright\u0085`),
  claude('assistant',[{type:'tool_use',name:'token=hidden-tool'}],{timestamp:'hidden-at'}),
  claude('user','x'.repeat(7999)+'😀 tail'),
  claude('user','{"api_key":"unfinished value'),
  claude('user','-----BEGIN PRIVATE KEY-----\nunfinished key'),
 ].map(row).join(''));
 const page=ok(await read()),serialized=JSON.stringify(page);
 for(const hidden of [secret,'fake-bearer','quoted','secret-value','literal-secret','with spaces','private-fixture',
  'hidden-tool','hidden-at','unfinished value','unfinished key'])
  assert.ok(!serialized.includes(hidden));
 assert.match(page.entries[0].text??'',/\tleftright/);
 assert.ok(!/[\x1b\u0085]/.test(page.entries[0].text??''));
 assert.deepEqual(page.entries[2],{kind:'user',text:'x'.repeat(7999),truncated:true});
 assert.equal(redactSecrets('x'.repeat(9000)).length,9000);
});

test('preserves legacy redact truncation and replacement behavior',()=>{
 assert.equal(redact(null),'');
 assert.equal(redact('x'.repeat(1999)+'\x1b\n'),'x'.repeat(1999)+'\x1b');
 assert.equal(redact('{"api_key":"legacy"} password=example Bearer fixture'),
  '{"api_key":"legacy"} password=[REDACTED] Bearer [REDACTED]');
});

test('walks a multi-MiB file without duplicates, preserving UTF-8 at byte boundaries',async t=>{
 const {file,read}=await fixture(t);
 const budget=256*1024;
 const filler=row({type:'ignored',padding:''});
 const boundary=row(claude('user','한글'));
 const start=row({type:'ignored',padding:'x'.repeat(budget-1-boundary.indexOf('한')-Buffer.byteLength(filler))});
 const expected=Array.from({length:260},(_,i)=>`${i} 한글 ${'가'.repeat(3000)}`);
 const big=row(claude('user','x'.repeat(300*1024)));
 await writeFile(file,start+boundary+big+expected.map(text=>row(claude('user',text))).join(''));
 const seen=[],kinds=[];
 let cursor:string|null=null;
 for(let i=0;i<120;i++){
  const page=ok(await read({cursor}));
  assert.ok(page.entries.length<=100);
  assert.ok(page.entries.reduce((sum,entry)=>sum+Buffer.byteLength(entry.text??''),0)<=64*1024);
  for(const entry of page.entries){
   kinds.push(entry.kind);
   if(entry.text)seen.push(entry.text);
  }
  cursor=page.cursor;
  if(page.done)break;
  assert.ok(cursor);
 }
 assert.equal(cursor,null);
 assert.deepEqual(seen,['한글',...expected]);
 assert.equal(kinds.filter(kind=>kind==='skipped').length,1);
});

test('keeps blocks from the same line across pages and waits for both short and oversized tails',async t=>{
 const {file,read}=await fixture(t);
 const blocks=Array.from({length:103},(_,i)=>({type:'text',text:String(i)}));
 await writeFile(file,row(claude('assistant',blocks))+row(claude('user','late')).trimEnd());
 const first=ok(await read());
 assert.equal(first.entries.length,100);
 const second=ok(await read({cursor:first.cursor}));
 assert.deepEqual(second.entries.map(entry=>entry.text),['100','101','102']);
 assert.ok(second.cursor);
 assert.deepEqual(ok(await read({cursor:second.cursor})).entries,[]);
 await appendFile(file,'\n'+row(claude('user','x'.repeat(300*1024))).trimEnd());
 const third=ok(await read({cursor:second.cursor}));
 assert.deepEqual(third.entries,[{kind:'user',text:'late'}]);
 assert.ok(third.cursor);
 const pending=ok(await read({cursor:third.cursor}));
 assert.deepEqual(pending.entries,[]);
 assert.ok(pending.cursor);
 await appendFile(file,'\n');
 let cursor=pending.cursor as string|null;
 const entries=[];
 for(let i=0;cursor&&i<4;i++){
  const page=ok(await read({cursor}));
  entries.push(...page.entries);
  cursor=page.cursor;
 }
 assert.deepEqual(entries,[{kind:'skipped'}]);
 assert.equal(cursor,null);
});

test('rejects tampering, ID changes, replacement and truncation while accepting appends',async t=>{
 const {file,read}=await fixture(t);
 const firstRow=row(claude('user','first')),secondRow=row(claude('user','second'));
 await writeFile(file,firstRow+secondRow);
 const first=ok(await read({limits:{maxEntries:1}}));
 assert.ok(first.cursor);
 const cursor=first.cursor,tampered=(cursor[0]==='a'?'b':'a')+cursor.slice(1);
 for(const options of [{cursor:tampered},{cursor:cursor+'='},{cursor,id:other},{cursor,agent:'codex' as const}])
  assert.deepEqual(await read(options),{status:'changed',message:'대화 기록이 변경됐어요. 처음부터 다시 열어 주세요'});
 await appendFile(file,row(claude('user','appended')));
 assert.deepEqual(ok(await read({cursor})).entries,[{kind:'user',text:'second'},{kind:'user',text:'appended'}]);
 await truncate(file,Buffer.byteLength(firstRow));
 assert.equal((await read({cursor})).status,'changed');
 await rename(file,file+'.old');
 await writeFile(file,firstRow+secondRow);
 assert.equal((await read({cursor})).status,'changed');
});

test('returns the specified AGY and missing-ID messages without needing a path',async t=>{
 const {read}=await fixture(t);
 assert.deepEqual(await read({agent:'agy',id:'..'}),{status:'unsupported',message:'이 에이전트의 대화 기록은 지원 안 함'});
 assert.deepEqual(await read({agent:'agy',id:undefined}),{status:'unsupported',message:'이 에이전트의 대화 기록은 지원 안 함'});
 assert.deepEqual(await read({id:undefined}),{status:'no-id',message:'연결된 세션 ID가 없어요'});
});

test('backward pages preserve block order and stable keys',async t=>{
 const {file,roots}=await fixture(t);
 await writeFile(file,Array.from({length:4},(_,i)=>row(claude('assistant',[{type:'text',text:String(i)},{type:'thinking'}]))).join(''));
 const {readSessionHistoryBackward}=await import('../backend/session-history.js');
 const all=[];
 let cursor:string|null=null;
 for(let i=0;i<20;i++){
  const page=await readSessionHistoryBackward({agent:'claude',id,roots,cursor,limits:{maxEntries:1}});
  assert.equal(page.status,'ok');
  all.unshift(...page.entries);
  cursor=page.cursor;
  if(page.done)break;
 }
 assert.equal(cursor,null);
 assert.deepEqual(all.map(({entryKey,...entry})=>entry),ok(await readSessionHistory({agent:'claude',id,roots})).entries);
 assert.equal(new Set(all.map(entry=>entry.entryKey)).size,8);
});

type BackwardRead=typeof import('../backend/session-history.js').readSessionHistoryBackward;
async function backwardFixture(t:TestContext){
 const data=await fixture(t);
 const {readSessionHistoryBackward}=await import('../backend/session-history.js');
 const read=(options:Partial<Parameters<BackwardRead>[0]>={})=>readSessionHistoryBackward({agent:'claude',id,roots:data.roots,...options});
 return {...data,backward:read};
}
function backwardOk(page:Awaited<ReturnType<BackwardRead>>){
 assert.equal(page.status,'ok');
 assert.ok(page.entries.length||page.done||page.bounded,'empty pages need a bound or EOF');
 assert.ok(page.entries.length<=100);
 assert.ok(page.entries.reduce((n,e)=>n+Buffer.byteLength(e.text??'')+Buffer.byteLength(e.toolName??''),0)<=64*1024);
 assert.equal(page.done,page.cursor===null);
 if(page.done)assert.equal(page.bounded,false);
 return page;
}
async function backwardAll(read:(options?:Partial<Parameters<BackwardRead>[0]>)=>ReturnType<BackwardRead>,options:Partial<Parameters<BackwardRead>[0]>={}){
 const entries:import('../shared/session-history.js').SessionHistoryBackwardEntry[]=[];
 let cursor:string|null=null;
 const cursors=new Set<string>();
 for(let i=0;i<300;i++){
  const page=backwardOk(await read({...options,cursor}));
  entries.unshift(...page.entries);
  if(page.done)return entries;
  cursor=page.cursor;
  assert.ok(cursor&&cursor.length<=1024);
  assert.ok(!cursors.has(cursor),'cursor must advance');
  cursors.add(cursor);
 }
 assert.fail('backward scan did not finish');
}
const withoutKeys=(entries:import('../shared/session-history.js').SessionHistoryBackwardEntry[])=>entries.map(({entryKey,...entry})=>entry);

test('backward Claude and Codex pages match forward output at entry and text limits',async t=>{
 const {file,rollout,read,backward}=await backwardFixture(t);
 for(const agent of ['claude','codex'] as const){
  const texts=Array.from({length:127},(_,i)=>`${i} 한글😀 `+'가'.repeat(2500));
  const data=texts.map(text=>agent==='claude'?claude('assistant',[{type:'text',text},{type:'thinking'}]):
   codex({type:'message',role:'assistant',content:[{type:'output_text',text}]}));
  await writeFile(agent==='claude'?file:rollout,data.map(row).join(''));
  const expected=[];
  let cursor:string|null=null;
  for(let i=0;i<100;i++){
   const page=ok(await read({agent,cursor}));expected.push(...page.entries);cursor=page.cursor;
   if(page.done)break;
  }
  assert.equal(cursor,null);
  for(const maxEntries of [1,2,100]){
   const actual=await backwardAll(backward,{agent,limits:{maxEntries}});
   assert.deepEqual(withoutKeys(actual),expected);
  }
 }
});

test('backward joins UTF-8 and CRLF across 256KiB block edges',async t=>{
 const {file,backward}=await backwardFixture(t);
 const first=row(claude('user','한글😀')).replace(/\n$/,'\r\n');
 const bytes=Buffer.from(first),suffix=row(claude('user','끝'));
 const targets=[bytes.indexOf(Buffer.from('한'))+1,bytes.indexOf(Buffer.from('한'))+2,
  bytes.indexOf(Buffer.from('😀'))+1,bytes.indexOf(Buffer.from('😀'))+3,bytes.length-2,bytes.length-1];
 for(const target of targets){
  const padding=256*1024+target-bytes.length-Buffer.byteLength(suffix)-Buffer.byteLength(JSON.stringify({padding:''})+'\r\n');
  const ignored=JSON.stringify({padding:'x'.repeat(padding)})+'\r\n';
  assert.equal(Buffer.byteLength(first+ignored+suffix)-256*1024,target);
  await writeFile(file,first+ignored+suffix);
  assert.deepEqual(withoutKeys(await backwardAll(backward)),[{kind:'user',text:'한글😀'},{kind:'user',text:'끝'}]);
 }
});

test('backward scans metadata beyond 600KiB and bounds scans beyond 4MiB',async t=>{
 const {file,backward}=await backwardFixture(t);
 const metadata=row({type:'ignored',padding:'x'.repeat(1000)});
 await writeFile(file,row(claude('user','old'))+metadata.repeat(700));
 assert.deepEqual(backwardOk(await backward()).entries.map(e=>e.text),['old']);
 await writeFile(file,row(claude('user','old'))+metadata.repeat(5000));
 const first=backwardOk(await backward());
 assert.deepEqual(first.entries,[]);assert.equal(first.bounded,true);assert.equal(first.done,false);
 assert.deepEqual(withoutKeys(await backwardAll(backward)),[{kind:'user',text:'old'}]);
});

test('backward time and small byte limits advance while completing normal lines',async t=>{
 const {file,backward}=await backwardFixture(t);
 await writeFile(file,Array.from({length:12},(_,i)=>row(claude('user',String(i)))+row({padding:'x'.repeat(200*1024)})).join(''));
 let ticks=0;
 const expected=Array.from({length:12},(_,i)=>({kind:'user',text:String(i)}));
 assert.deepEqual(withoutKeys(await backwardAll(backward,{limits:{now:()=>ticks++*200}})),expected);
 assert.deepEqual(withoutKeys(await backwardAll(backward,{limits:{maxReadBytes:1}})),expected);
 for(const value of [0,-1,NaN,1.5,Infinity]){
  const page=backwardOk(await backward({limits:{maxEntries:value,maxReadBytes:value,maxMillis:value,now:()=>0}}));
  assert.equal(page.done,true);
 }
});

test('backward handles exact 1MiB, oversized lines and multi-request discards once',async t=>{
 const {file,backward}=await backwardFixture(t);
 const sized=(bytes:number,crlf=false)=>{
  const base=JSON.stringify({...claude('user','exact'),padding:''});
  return base.slice(0,-2)+'x'.repeat(bytes-Buffer.byteLength(base)-(crlf?1:0))+base.slice(-2)+(crlf?'\r\n':'\n');
 };
 for(const crlf of [false,true]){
  await writeFile(file,sized(1024*1024,crlf)+sized(1024*1024+1,crlf));
  assert.deepEqual(withoutKeys(await backwardAll(backward)),[{kind:'user',text:'exact'},{kind:'skipped'}]);
 }
 for(const prefix of ['',row(claude('user','before'))]){
  await writeFile(file,prefix+'x'.repeat(5*1024*1024+1)+'\n'+row(claude('user','after')));
  const first=backwardOk(await backward());
  assert.equal(first.bounded,true);
  const actual=withoutKeys(await backwardAll(backward));
  assert.deepEqual(actual,[...(prefix?[{kind:'user',text:'before'}]:[]),{kind:'skipped'},{kind:'user',text:'after'}]);
 }
 await writeFile(file,row(claude('user','before'))+'x'.repeat(5*1024*1024+1));
 const first=backwardOk(await backward());
 assert.equal(first.bounded,true);assert.deepEqual(first.entries,[]);
 assert.deepEqual(withoutKeys(await backwardAll(backward)),[{kind:'user',text:'before'}]);
});

test('backward splits a single huge block list without gaps or duplicates',async t=>{
 const {file,backward}=await backwardFixture(t);
 const blocks=Array.from({length:137},(_,i)=>({type:'text',text:`${i} `+'가'.repeat(2000)}));
 await writeFile(file,row(claude('user','before'))+row(claude('assistant',blocks))+row(claude('user','after')));
 for(const maxEntries of [1,2,100]){
  const entries=await backwardAll(backward,{limits:{maxEntries}});
  assert.deepEqual(withoutKeys(entries),[{kind:'user',text:'before'},...blocks.map(b=>({kind:'assistant',text:b.text})),{kind:'user',text:'after'}]);
  assert.equal(new Set(entries.map(e=>e.entryKey)).size,139);
 }
});

test('backward snapshot omits unfinished tails, accepts appends and rejects shrink or replacement',async t=>{
 const {file,backward}=await backwardFixture(t);
 const a=row(claude('user','first')),b=row(claude('user','second')),c=row(claude('user','third'));
 await writeFile(file,a+b+c.trimEnd());
 const first=backwardOk(await backward({limits:{maxEntries:1}}));
 assert.equal(first.entries[0].text,'second');
 await appendFile(file,'\n'+row(claude('user','fourth')));
 assert.deepEqual(backwardOk(await backward({cursor:first.cursor})).entries.map(e=>e.text),['first']);
 assert.deepEqual((await backwardAll(backward)).map(e=>e.text),['first','second','third','fourth']);
 await truncate(file,1);
 assert.equal((await backward({cursor:first.cursor})).status,'changed');
 await rename(file,file+'.old');await writeFile(file,a+b+c);
 assert.equal((await backward({cursor:first.cursor})).status,'changed');
});

test('backward keys are stable across page sizes and append, and hide source fields',async t=>{
 const {file,backward}=await backwardFixture(t);
 await writeFile(file,row(claude('user','same sentence'))+row(claude('user','same sentence')));
 const one=await backwardAll(backward,{limits:{maxEntries:1}}),two=await backwardAll(backward,{limits:{maxEntries:2}});
 assert.deepEqual(one,two);assert.notEqual(one[0].entryKey,one[1].entryKey);
 await appendFile(file,row(claude('user','new')));
 assert.deepEqual((await backwardAll(backward)).slice(0,2),one);
 for(const {entryKey} of one){
  assert.match(entryKey,/^[A-Za-z0-9_-]{43}$/);
  assert.ok(!entryKey.includes(file));assert.ok(!entryKey.includes('same sentence'));
 }
});

test('backward rejects cross-direction cursors, tampering and binding changes',async t=>{
 const {file,read,backward}=await backwardFixture(t);
 await writeFile(file,row(claude('user','one'))+row(claude('user','two')));
 const forward=ok(await read({limits:{maxEntries:1}}));
 const back=backwardOk(await backward({limits:{maxEntries:1}}));
 assert.equal((await backward({cursor:forward.cursor})).status,'changed');
 assert.equal((await read({cursor:back.cursor})).status,'changed');
 const cursor=back.cursor!,tampered=(cursor[0]==='a'?'b':'a')+cursor.slice(1);
 assert.notEqual(tampered,cursor);
 for(const options of [{cursor:tampered},{cursor:cursor+'='},{cursor:'x'.repeat(1025)},{cursor,id:other},
  {cursor,agent:'codex' as const},{cursor,binding:'other'}])assert.equal((await backward(options)).status,'changed');
 const bound=backwardOk(await backward({binding:'한'.repeat(200),limits:{maxEntries:1}}));
 assert.ok(bound.cursor&&bound.cursor.length<=1024);
 assert.equal(backwardOk(await backward({binding:'한'.repeat(200),cursor:bound.cursor})).done,true);
 assert.equal((await backward({binding:'x'.repeat(201)})).status,'unreadable');
});

test('backward validates LF cursor boundaries, empty files, missing IDs, hard links and secrets',async t=>{
 const {file,roots,backward}=await backwardFixture(t);
 assert.equal((await backward()).status,'not-found');
 assert.equal((await backward({agent:'agy'})).status,'unsupported');
 assert.equal((await backward({id:null})).status,'no-id');
 for(const content of ['',JSON.stringify(claude('user','unfinished')),'x'.repeat(5*1024*1024)]){
  await writeFile(file,content);
  assert.deepEqual(await backwardAll(backward),[]);
 }
 const a=row(claude('user','first')),b=row(claude('user','second'));
 await writeFile(file,a+b);
 const first=backwardOk(await backward({limits:{maxEntries:1}}));
 await writeFile(file,a.slice(0,-1)+' '+b);
 assert.equal((await backward({cursor:first.cursor})).status,'changed');
 await writeFile(file,row(claude('user','token=fixture-secret')));
 assert.ok(!JSON.stringify(await backward()).includes('fixture-secret'));
 const outside=join(dirname(roots.claude),'outside.jsonl');
 await writeFile(outside,a);await rm(file);await link(outside,file);
 assert.equal((await backward()).status,'unreadable');
});

test('backward drains complete cached lines despite an immediately elapsed clock',async t=>{
 const {file,backward}=await backwardFixture(t);
 const data=Array.from({length:80},(_,i)=>i%10===0?row(claude('user',String(i))):row({type:'ignored',padding:'metadata'})).join('');
 assert.ok(Buffer.byteLength(data)<256*1024);
 await writeFile(file,data);
 let ticks=0;
 const page=backwardOk(await backward({limits:{now:()=>ticks++*250}}));
 assert.equal(page.done,true);
 assert.deepEqual(page.entries.map(e=>e.text),['0','10','20','30','40','50','60','70']);
});

test('backward time bounds advance by blocks rather than thousands of metadata lines',async t=>{
 const {file,read,backward}=await backwardFixture(t);
 const data=row(claude('user','oldest'))+row({type:'ignored',padding:'x'.repeat(220)}).repeat(5000);
 const size=Buffer.byteLength(data);
 assert.ok(size>1024*1024);
 await writeFile(file,data);
 const expected=[];
 let forwardCursor:string|null=null;
 for(let i=0;i<20;i++){
  const page=ok(await read({cursor:forwardCursor}));
  expected.push(...page.entries);forwardCursor=page.cursor;
  if(page.done)break;
 }
 assert.equal(forwardCursor,null);
 let ticks=0,cursor:string|null=null,previousBefore=size;
 const entries:import('../shared/session-history.js').SessionHistoryBackwardEntry[]=[];
 const requestLimit=Math.floor(size/(256*1024)*2+3);
 let done=false;
 for(let request=0;request<requestLimit;request++){
  const page=backwardOk(await backward({cursor,limits:{now:()=>ticks++*250}}));
  entries.unshift(...page.entries);
  if(page.done){done=true;break;}
  assert.equal(page.bounded,true);
  cursor=page.cursor;
  const position=JSON.parse(Buffer.from(cursor!,'base64url').subarray(32).toString('utf8'));
  assert.ok(position.before<previousBefore,'each bounded request must move before toward the start');
  previousBefore=position.before;
 }
 assert.equal(done,true,'request count must be bounded by block count');
 assert.deepEqual(withoutKeys(entries),expected);
});

test('backward retries incomplete boundary lines and finishes one line when no progress was made',async t=>{
 const {file,backward}=await backwardFixture(t);
 for(const padding of [200*1024,600*1024]){
  const oldest=row(claude('user','oldest'));
  const crossing=row({...claude('user','crossing 한글😀'),padding:'x'.repeat(padding)});
  const suffix=row({type:'ignored',padding:'x'.repeat(100*1024)})+row(claude('user','newest'));
  await writeFile(file,oldest+crossing+suffix);
  let ticks=0;
  const first=backwardOk(await backward({limits:{now:()=>ticks++*250}}));
  assert.equal(first.bounded,true);
  assert.deepEqual(first.entries.map(e=>e.text),['newest']);
  const pending=JSON.parse(Buffer.from(first.cursor!,'base64url').subarray(32).toString('utf8'));
  assert.equal(pending.before,Buffer.byteLength(oldest+crossing),'partly read line must remain unconsumed');
  for(const maxReadBytes of [undefined,1,256]){
   const actual=await backwardAll(backward,{limits:{maxReadBytes,now:()=>ticks++*250}});
   assert.deepEqual(withoutKeys(actual),[
    {kind:'user',text:'oldest'},{kind:'user',text:'crossing 한글😀'},{kind:'user',text:'newest'},
   ]);
   assert.equal(new Set(actual.map(e=>e.entryKey)).size,3);
  }
 }
});
