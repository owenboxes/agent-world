import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HeaderChat,type ChatSpawn} from '../backend/header-chat.js';

const sessionId='eac29a20-a52a-4b2b-8fb3-905051c567b3';
function fixture(t:TestContext,sessionLimits?:{calls?:number;contextTokens?:number},usageFile?:string){
 const processes:{child:ReturnType<ChatSpawn>;messages:string[]}[]=[];
 let enabled=true,handoff='## 시작\n- 다음 할 일: 첫 과제\n';
 const spawn:ChatSpawn=()=>{
  const messages:string[]=[];
  const child=Object.assign(new EventEmitter(),{
   stdout:new EventEmitter(),stderr:new EventEmitter(),
   stdin:{write:(line:string)=>{messages.push(JSON.parse(line).message.content);return true;}},
   kill:()=>{child.emit('exit',0,null);return true;},
  });
  processes.push({child,messages});return child;
 };
 const chat=new HeaderChat({file:'/allowed/claude',args:[],cwd:process.cwd(),
  desk:{id:0,x:0,z:0,provider:'claude-code',header:true},sessionId,env:{},spawn,usageFile,sessionLimits,
  rotation:{enabled:()=>enabled,reserve:async()=>{},persist:async()=>{},
   readHandoff:async()=>Buffer.from(handoff),readQueueDetails:async()=>Buffer.alloc(0)},
 });
 t.after(()=>chat.stop());
 const emit=(value:unknown)=>processes.at(-1)!.child.stdout.emit('data',JSON.stringify(value)+'\n');
 const call=(id:string)=>emit({type:'assistant',message:{id,usage:{input_tokens:1}}});
 const result=(usage?:unknown)=>emit({type:'result',usage});
 const notices=()=>processes.at(-1)!.messages.filter(text=>text.startsWith('[세션 상한]'));
 const signalRotation=()=>{
  emit({type:'assistant',message:{content:[{type:'tool_use',id:'rotate',name:'Bash',input:{command:'npm run handoff:rotate'}}]}});
  emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:'rotate'}]}});
 };
 return {chat,call,result,notices,processes,signalRotation,set enabled(value:boolean){enabled=value;},set handoff(value:string){handoff=value;}};
}
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));

test('session call limit deduplicates call snapshots, accumulates across turns and notifies once',t=>{
 const f=fixture(t,{calls:2,contextTokens:10000});
 f.call('one');f.call('one');f.result({input_tokens:5000});
 assert.deepEqual(f.notices(),[]);
 f.call('two');
 assert.deepEqual(f.notices(),[]);
 f.result({input_tokens:1000});
 assert.deepEqual(f.notices(),[
  "[세션 상한] 이번 세션 호출 2회 · 대화 약 5K(상한 2회/10K). 지금 과제를 승인·커밋까지 마친 뒤, 남은 과제는 대기열에 두고 HANDOFF 맨 위 '- 다음 할 일:'을 갱신하고 `npm run handoff:rotate`를 실행하세요. 과제 중간이면 그 과제만 마치세요.",
 ]);
 f.call('three');f.result({input_tokens:10000});
 assert.equal(f.notices().length,1);
 assert.equal(f.processes.length,1);
});

test('session context limit uses only the last iteration and sums its input and cache fields',t=>{
 const f=fixture(t,{contextTokens:3000});
 f.result({input_tokens:5000,iterations:[{input_tokens:5000},{input_tokens:2999,output_tokens:5000}]});
 assert.deepEqual(f.notices(),[]);
 f.result({iterations:[{input_tokens:1000,cache_read_input_tokens:1200,cache_creation_input_tokens:800}]});
 assert.match(f.notices()[0],/호출 0회 · 대화 약 3K\(상한 80회\/3K\)/);
});

test('disabled rotation suppresses session limit notices',t=>{
 const f=fixture(t,{calls:1,contextTokens:1000});
 f.enabled=false;
 f.call('one');f.result({input_tokens:1000});
 assert.deepEqual(f.notices(),[]);
 f.enabled=true;
 f.result();
 assert.match(f.notices()[0],/호출 1회 · 대화 약 1K/);
});

test('rotation in progress and blocked rotation suppress session limit notices',async t=>{
 const f=fixture(t,{contextTokens:10000});
 f.signalRotation();f.result();await flush();
 f.handoff='';
 f.result({input_tokens:10000});await flush();
 f.result({input_tokens:11000});
 assert.deepEqual(f.notices(),[]);
 assert.equal(f.chat.snapshot().reason,'다음 할 일 표시 없음');
});

test('a restarted session resets both counters and detects its own limit',async t=>{
 const f=fixture(t,{calls:2,contextTokens:10000});
 f.call('one');f.call('two');f.result({input_tokens:9000});
 assert.equal(f.notices().length,1);
 f.signalRotation();f.result();await flush();
 f.handoff='## 시작\n- 다음 할 일: 다음 과제\n';
 f.result({input_tokens:20000});await flush();
 assert.equal(f.processes.length,2);
 assert.equal(f.processes[0].messages.filter(text=>text.startsWith('[세션 상한]')).length,1);
 f.call('new-one');f.result({input_tokens:1000});
 assert.deepEqual(f.notices(),[]);
 f.call('new-two');f.result({input_tokens:9000});
 assert.match(f.notices()[0],/호출 2회 · 대화 약 9K/);
});

test('missing and invalid session limits default to 80 calls and 150K context tokens',t=>{
 const calls=fixture(t,{calls:0,contextTokens:'3000' as unknown as number});
 for(let i=0;i<79;i++)calls.call(String(i));
 calls.result({input_tokens:149999});
 assert.deepEqual(calls.notices(),[]);
 calls.call('80');calls.result();
 assert.match(calls.notices()[0],/호출 80회 · 대화 약 150K\(상한 80회\/150K\)/);

 const context=fixture(t,{calls:NaN,contextTokens:-1});
 context.call('one');context.result({input_tokens:149999});
 assert.deepEqual(context.notices(),[]);
 context.result({input_tokens:150000});
 assert.match(context.notices()[0],/호출 1회 · 대화 약 150K\(상한 80회\/150K\)/);
});

test('session limit appends one usage record with the session and threshold values',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'header-chat-session-limit-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const file=join(directory,'header-usage.jsonl'),f=fixture(t,{calls:1,contextTokens:10000},file);
 f.call('one');f.result({input_tokens:7000});f.call('two');f.result({input_tokens:12000});
 await (f.chat as any).usageWrites;
 const records=(await readFile(file,'utf8')).trim().split('\n')
  .map(line=>JSON.parse(line)).filter(record=>record.kind==='session-limit');
 assert.equal(records.length,1);
 const {at,...record}=records[0];
 assert.equal(new Date(at).toISOString(),at);
 assert.deepEqual(record,{kind:'session-limit',session:0,sessionId,calls:1,contextTokens:7000,limitCalls:1,limitContext:10000});
});
