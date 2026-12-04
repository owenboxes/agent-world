import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {AgyDeskTurn,CodexDeskTurn} from '../backend/desk-turn.js';
import type {ChatSpawn} from '../backend/header-chat.js';

const threadId='12345678-1234-4321-8123-123456789abc';
const firstKey='codex-desk-first-turn',secondKey='codex-desk-second-turn';
const freshArgs=['exec','--json','-'];
const agyArgs=['--input-format','stream-json','--output-format','stream-json','--print-timeout','600s'];

for(const Turn of [CodexDeskTurn,AgyDeskTurn])test(`${Turn.name} starts resumed, reports a confirmed ID once and keeps missing sessions`,()=>{
 const children:ReturnType<typeof fakeChild>[]=[],calls:Parameters<ChatSpawn>[]=[];
 const chat=new Turn({file:process.execPath,cwd:process.cwd(),env:{},sessionId:threadId,spawn:(...args)=>{calls.push(args);const child=fakeChild();children.push(child);return child;}});
 assert.equal(chat.snapshot().resumed,true);assert.equal(calls.length,0);
 let ids=0;chat.events.on('session-id',()=>ids++);
 chat.send('continue',firstKey);
 const child=children[0];
 if(Turn===CodexDeskTurn){
  child.line({type:'thread.started',thread_id:threadId});child.line({type:'thread.started',thread_id:threadId});
  child.stderr.emit('data','no rollout found for ');child.emit('exit',1);child.stderr.emit('data','thread id');
 }else{
  child.line({event:'init',conversation_id:threadId});
  child.line({event:'result',result:{status:'ERROR',conversation_id:threadId,error:'not found private-error'}});
  assert.equal(chat.snapshot().state,'busy');
 }
 child.emit('close',1);
 assert.equal(ids,1);assert.equal(chat.snapshot().failure,'SESSION_NOT_FOUND');
 assert.doesNotMatch(JSON.stringify(chat.snapshot()),/private-error/);
 chat.send('retry',secondKey);assert.equal(chat.snapshot().failure,undefined);
 assert.ok(calls[1][1].includes(threadId));chat.stop();
});

for(const Turn of [CodexDeskTurn,AgyDeskTurn])test(`${Turn.name} blocks follow-up after success without an ID and note only changes items`,()=>{
 const {chat,children,calls}=fixture(undefined,undefined,Turn);
 const before=chat.snapshot();chat.note('local note');
 assert.equal(chat.snapshot().state,before.state);assert.equal(chat.snapshot().reason,before.reason);assert.equal(calls.length,0);
 chat.send('first',firstKey);
 children[0].line(Turn===CodexDeskTurn?{type:'turn.completed'}:{event:'result',result:{status:'SUCCESS'}});
 children[0].emit('close',0);
 assert.match(chat.snapshot().reason,/현재 대화 ID/);
 assert.throws(()=>chat.send('second',secondKey),/현재 대화 ID/);assert.equal(calls.length,1);
 chat.stop();const stopped=chat.snapshot();chat.note('late');assert.deepEqual(chat.snapshot(),stopped);
});

test('AGY runs hidden shell-free turns with one stdin JSON line and validated resume arguments',()=>{
  const modelArgs=['--model','gemini-4-neon-medium','--effort','high'];
  const {chat,calls,children,cwd,env}=fixture(undefined,modelArgs,AgyDeskTurn);
  const prompt='first\n"prompt" ; $(ignored)';
  chat.send(prompt,firstKey);
  assert.deepEqual(calls[0],[process.execPath,[...agyArgs,...modelArgs,'-p='],{cwd,env,shell:false,stdio:['pipe','pipe','pipe'],windowsHide:true}]);
  assert.equal(children[0].prompt(),JSON.stringify({event:'user',message:{content:prompt}})+'\n');
  assert.equal(children[0].stdin.writableEnded,true);
  children[0].line({event:'init',conversation_id:threadId});
  children[0].line({event:'result',result:{status:'SUCCESS',conversation_id:threadId}});
  assert.equal(chat.snapshot().state,'idle');
  assert.throws(()=>chat.send('too soon',secondKey),/응답 중/);
  children[0].emit('close',0);
  chat.send('continue',secondKey);
  assert.deepEqual(calls[1][1],[...agyArgs,...modelArgs,'--conversation',threadId,'-p=']);
  assert.equal(chat.snapshot().resumed,true);
});

test('AGY accepts a result UUID and ignores invalid or unrelated conversation IDs',()=>{
  for(const source of ['init','result','step_update'])for(const id of [threadId,'--continue',threadId+'\n',null]){
    const {chat,calls,children}=fixture(undefined,undefined,AgyDeskTurn);
    chat.send('first',firstKey);
    children[0].line({event:source,conversation_id:id,result:{status:'SUCCESS',conversation_id:id},step_update:{conversation_id:id}});
    children[0].line({event:'result',result:{status:'SUCCESS'}});children[0].emit('close',0);
    if(id===threadId&&source!=='step_update'){
      chat.send('second',secondKey);assert.deepEqual(calls[1][1],[...agyArgs,'--conversation',threadId,'-p=']);
    }else{assert.throws(()=>chat.send('second',secondKey),/현재 대화 ID/);assert.equal(calls.length,1);}
  }
});

test('AGY concatenates active and done deltas, ignores unknown output and decodes split UTF-8',()=>{
  const {chat,children}=fixture(undefined,undefined,AgyDeskTurn);
  chat.send('first',firstKey);
  const child=children[0];
  for(const step_type of ['user_input','unknown'])child.line({event:'step_update',step_update:{step_type,text_delta:'hidden'}});
  child.line({event:'unknown',text_delta:'hidden'});
  child.stdout.emit('data','null\nbroken\n'+ 'x'.repeat(1024*1024+1)+'\n');
  const line=Buffer.from(JSON.stringify({event:'step_update',step_update:{step_type:'agent_response',state:'ACTIVE',text_delta:'안녕'}})+'\n');
  const split=line.indexOf(Buffer.from('안'))+1;
  child.stdout.emit('data',line.subarray(0,split));child.stdout.emit('data',line.subarray(split));
  assert.equal(chat.snapshot().state,'busy');
  assert.deepEqual(chat.snapshot().items.slice(1),[{role:'assistant',text:'안녕'}]);
  child.line({event:'step_update',step_update:{step_type:'agent_response',state:'DONE',text_delta:' 세상\n'}});
  assert.deepEqual(chat.snapshot().items.slice(1),[{role:'assistant',text:'안녕 세상\n'}]);
  child.line({event:'result',result:{status:'SUCCESS'}});child.emit('close',0);
  assert.match(chat.snapshot().reason,/현재 대화 ID/);
});

test('AGY bounds and redacts response and result errors without retrying',()=>{
  const {chat,calls,children}=fixture(undefined,undefined,AgyDeskTurn);
  chat.send('first',firstKey);
  for(let i=0;i<600;i++)children[0].line({event:'step_update',step_update:{step_type:'agent_response',text_delta:'한'.repeat(2000)}});
  assert.ok(Buffer.byteLength(JSON.stringify(chat.snapshot().items))<=32768);
  assert.ok(chat.snapshot().items.every(item=>'text' in item&&Buffer.byteLength(item.text)<=4096));
  children[0].line({event:'result',result:{status:'ERROR',error:'permission denied sk-abcdefghijklmnop '+ 'x'.repeat(5000)}});
  const snapshot=chat.snapshot();
  assert.equal(snapshot.state,'idle');assert.match(snapshot.reason,/permission denied/);
  assert.ok(snapshot.reason.length<300);assert.doesNotMatch(JSON.stringify(snapshot),/sk-abcdefghijklmnop/);
  assert.equal(snapshot.items.at(-1)?.role,'system-note');assert.equal(calls.length,1);
});

test('AGY bounds accumulated history and redaction-expanded response bytes',()=>{
  const {chat,children}=fixture(undefined,undefined,AgyDeskTurn);
  for(let i=0;i<510;i++){
    chat.send('next',`agy-history-turn-${i}`);
    const child=children[i];
    child.line({event:'init',conversation_id:threadId});
    child.line({event:'step_update',step_update:{step_type:'agent_response',text_delta:'ghp_a '.repeat(i<12?1000:1)}});
    child.line({event:'result',result:{status:'SUCCESS'}});child.emit('close',0);
    const {items}=chat.snapshot();
    assert.ok(items.length<=500);assert.ok(Buffer.byteLength(JSON.stringify(items))<=32768);
    assert.ok(items.every(item=>'text' in item&&Buffer.byteLength(item.text)<=4096));
    assert.doesNotMatch(JSON.stringify(items),/ghp_a/);
  }
  assert.equal(chat.snapshot().items.length,500);
});

test('AGY rejects a changed conversation UUID and clears the resume target',()=>{
  const {chat,calls,children}=fixture(undefined,undefined,AgyDeskTurn);
  chat.send('first',firstKey);
  children[0].line({event:'init',conversation_id:threadId});
  children[0].line({event:'result',result:{status:'SUCCESS',conversation_id:'87654321-1234-4321-8123-123456789abc'}});
  assert.match(chat.snapshot().reason,/대화 ID/);assert.equal(children[0].killCount(),1);
  assert.throws(()=>chat.send('second',secondKey),/대화 ID가 달라져/);
  assert.equal(calls.length,1);
});

test('AGY handles process failures, stderr, input validation and stop without automatic retry',()=>{
  for(const failure of ['spawn','process','stdin','exit','incomplete','stop']){
    const {chat,calls,children}=fixture(()=>{if(failure==='spawn')throw Error();},undefined,AgyDeskTurn);
    assert.throws(()=>chat.send('','short'),/메시지/);
    assert.throws(()=>chat.send('한'.repeat(10923),firstKey),/32KB/);
    chat.send('first',firstKey);chat.send('first',firstKey);
    assert.throws(()=>chat.send('different',firstKey),/이미 사용한/);
    const child=children[0];
    if(failure!=='spawn'){
      assert.throws(()=>chat.send('busy',secondKey),/응답 중/);
      if(failure==='process')child.emit('error',Error());
      if(failure==='stdin')child.stdin.emit('error',Error());
      if(failure==='exit'){
        child.stderr.emit('data',Buffer.from('permission denied sk-abcdefghijklmnop'));
        child.line({event:'result',result:{status:'SUCCESS'}});child.emit('close',2);
        assert.match(chat.snapshot().reason,/permission denied/);
      }
      if(failure==='incomplete')child.emit('close',0);
      if(failure==='stop'){
        let ended=0;chat.events.on('process-ended',()=>ended++);
        chat.stop();chat.stop();assert.equal(ended,1);assert.equal(child.killCount(),1);
        assert.throws(()=>chat.send('after stop',secondKey),/종료된/);
      }
      const snapshot=chat.snapshot();
      child.line({event:'step_update',step_update:{step_type:'agent_response',text_delta:'late'}});child.emit('close',1);
      assert.deepEqual(chat.snapshot(),snapshot);
    }
    assert.equal(chat.snapshot().state,failure==='stop'?'exited':'idle');
    assert.ok(chat.snapshot().reason);assert.equal(calls.length,1);
    assert.doesNotMatch(JSON.stringify(chat.snapshot()),/sk-abcdefghijklmnop/);
  }
});

function fixture(onSpawn?:()=>void,modelArgs?:string[],Turn:typeof CodexDeskTurn|typeof AgyDeskTurn=CodexDeskTurn){
  const calls:Parameters<ChatSpawn>[]=[];
  const children:ReturnType<typeof fakeChild>[]=[];
  const spawn:ChatSpawn=(...call)=>{
    calls.push(call);
    onSpawn?.();
    const child=fakeChild();
    children.push(child);
    return child;
  };
  const env={PATH:'test-path'},cwd=process.cwd();
  return {chat:new Turn({file:process.execPath,cwd,env,spawn,modelArgs}),calls,children,cwd,env};
}

function fakeChild(){
  const stdin=new PassThrough();
  let prompt='',kills=0;
  stdin.on('data',chunk=>{prompt+=chunk.toString();});
  return Object.assign(new EventEmitter(),{
    stdin,stdout:new EventEmitter(),stderr:new EventEmitter(),
    kill(){kills++;return true;},
    prompt:()=>prompt,killCount:()=>kills,
    line(value:unknown){this.stdout.emit('data',JSON.stringify(value)+'\n');},
  });
}

test('AGY ignores IDs only present in ERROR results and reports verified IDs once before a failed turn',()=>{
 const f=fixture(undefined,undefined,AgyDeskTurn);let ids:string[]=[];f.chat.events.on('session-id',id=>ids.push(id));
 f.chat.send('first',firstKey);f.children[0].line({event:'result',result:{status:'ERROR',conversation_id:threadId,error:'not found'}});
 assert.deepEqual(ids,[]);f.chat.send('retry',secondKey);assert.ok(!f.calls[1][1].includes('--conversation'));
 f.children[1].line({event:'init',conversation_id:threadId});f.children[1].line({event:'init',conversation_id:threadId});
 f.children[1].line({event:'result',result:{status:'ERROR',conversation_id:threadId}});assert.deepEqual(ids,[threadId]);
 f.chat.stop();f.children[1].line({event:'init',conversation_id:threadId});assert.deepEqual(ids,[threadId]);
});

test('AGY resume ERROR waits at most five seconds and stop clears its timer',t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 for(const stop of [false,true]){
  const child=fakeChild(),chat=new AgyDeskTurn({file:'fixture',cwd:process.cwd(),env:{},sessionId:threadId,spawn:()=>child});
  chat.send('first',firstKey);child.line({event:'result',result:{status:'ERROR',conversation_id:threadId,error:'not found'}});
  assert.equal(chat.snapshot().state,'busy');assert.throws(()=>chat.send('second',secondKey),/응답 중/);
  if(stop)chat.stop();t.mock.timers.tick(5000);
  assert.equal(child.killCount(),1);assert.equal(chat.snapshot().failure,stop?undefined:'RESUME_FAILED');
  const snapshot=chat.snapshot();child.emit('close',1);assert.deepEqual(chat.snapshot(),snapshot);
 }
});

for(const scenario of ['wrong-id','response','exit-0','exit-2','no-error','no-status'] as const)test(`AGY resume not-found requires all evidence: ${scenario}`,()=>{
 const child=fakeChild(),chat=new AgyDeskTurn({file:'fixture',cwd:process.cwd(),env:{},sessionId:threadId,spawn:()=>child});
 chat.send('first',firstKey);
 if(scenario==='response')child.line({event:'step_update',step_update:{step_type:'agent_response',text_delta:'answer'}});
 child.line({event:'result',result:{status:scenario==='no-status'?undefined:'ERROR',conversation_id:scenario==='wrong-id'?'87654321-1234-4321-8123-123456789abc':threadId,error:scenario==='no-error'?'auth failed':'Not Found'}});
 child.emit('close',scenario==='exit-0'?0:scenario==='exit-2'?2:1);
 assert.equal(chat.snapshot().failure,'RESUME_FAILED');chat.stop();
});

for(const Turn of [CodexDeskTurn,AgyDeskTurn])test(`${Turn.name} success clears resume classification and preserves later ordinary errors`,()=>{
 const children:ReturnType<typeof fakeChild>[]=[],chat=new Turn({file:'fixture',cwd:process.cwd(),env:{},sessionId:threadId,spawn:()=>{const child=fakeChild();children.push(child);return child;}});
 chat.send('first',firstKey);children[0].line(Turn===CodexDeskTurn?{type:'turn.completed'}:{event:'result',result:{status:'SUCCESS',conversation_id:threadId}});children[0].emit('close',0);
 chat.send('second',secondKey);children[1].line(Turn===CodexDeskTurn?{type:'turn.failed'}:{event:'result',result:{status:'ERROR',error:'ordinary error'}});
 assert.equal(chat.snapshot().failure,undefined);assert.match(chat.snapshot().reason,/응답에 실패/);chat.stop();
});

for(const invalid of [true,false])test(`Codex blocks changed or invalid confirmed IDs (${invalid})`,()=>{
 const f=fixture();f.chat.send('first',firstKey);let notified=0;f.chat.events.on('session-id',()=>notified++);
 f.children[0].line({type:'thread.started',thread_id:threadId});
 f.children[0].line({type:'thread.started',thread_id:invalid?'invalid':'87654321-1234-4321-8123-123456789abc'});
 assert.equal(notified,1);assert.throws(()=>f.chat.send('second',secondKey),/대화 ID가 달라져/);assert.equal(f.calls.length,1);f.chat.stop();
});

for(const first of ['stdin','event','exit'] as const)for(const code of [0,1,2])test(`Codex resume classifies split stderr on close after ${first}, exit ${code}`,()=>{
 const child=fakeChild(),chat=new CodexDeskTurn({file:'fixture',cwd:process.cwd(),env:{},sessionId:threadId,spawn:()=>child});
 chat.send('first',firstKey);
 if(first==='stdin')child.stdin.emit('error',Error('private-error'));
 if(first==='event')child.line({type:'turn.failed',error:{message:'private-error'}});
 child.stderr.emit('data','no rollout found for ');child.emit('exit',code);child.stderr.emit('data','thread id private-error');
 assert.equal(chat.snapshot().failure,undefined);assert.throws(()=>chat.send('second',secondKey),/응답 중/);
 child.emit('close',code);assert.equal(chat.snapshot().failure,code===1?'SESSION_NOT_FOUND':'RESUME_FAILED');
 assert.doesNotMatch(JSON.stringify(chat.snapshot()),/private-error/);chat.stop();
});

for(const Turn of [CodexDeskTurn,AgyDeskTurn])for(const signal of ['event','stdin','write','error','exit'] as const)for(const stop of [false,true])test(`${Turn.name} resume ${signal} has one close deadline (stop=${stop})`,t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const children:ReturnType<typeof fakeChild>[]=[],calls:Parameters<ChatSpawn>[]=[];
 const chat=new Turn({file:'fixture',cwd:process.cwd(),env:{},sessionId:threadId,spawn:(...args)=>{calls.push(args);const child=fakeChild();children.push(child);if(signal==='write'&&children.length===1)child.stdin.write=()=>{throw Error('private-error');};return child;}});
 chat.send('first',firstKey);const child=children[0];
 if(signal==='event')child.line(Turn===CodexDeskTurn?{type:'turn.failed'}:{event:'result',result:{status:'ERROR',conversation_id:threadId,error:'not found'}});
 if(signal==='stdin')child.stdin.emit('error',Error('private-error'));
 if(signal==='error')child.emit('error',Error('private-error'));
 if(signal==='exit')child.emit('exit',1);
 assert.equal(chat.snapshot().state,'busy');assert.equal(child.killCount(),0);assert.throws(()=>chat.send('second',secondKey),/응답 중/);
 t.mock.timers.tick(4000);child.emit('error',Error('repeated signal'));t.mock.timers.tick(999);assert.equal(child.killCount(),0);
 if(stop)chat.stop();t.mock.timers.tick(1);
 assert.equal(chat.snapshot().failure,stop?undefined:'RESUME_FAILED');assert.equal(chat.snapshot().state,stop?'exited':'idle');
 assert.equal(child.killCount(),!stop&&signal==='exit'?0:1);
 if(!stop){chat.send('retry',secondKey);assert.ok(calls[1][1].includes(threadId));assert.equal(chat.snapshot().failure,undefined);}
 const snapshot=chat.snapshot();child.stderr.emit('data','no rollout found for thread id');child.line({type:'turn.completed'});child.line({event:'result',result:{status:'SUCCESS',conversation_id:threadId}});child.emit('exit',1);child.emit('close',1);t.mock.timers.tick(10000);
 assert.deepEqual(chat.snapshot(),snapshot);if(!stop)chat.stop();
});

for(const Turn of [CodexDeskTurn,AgyDeskTurn])test(`${Turn.name} resumed success survives exit zero while waiting for close`,t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const child=fakeChild(),chat=new Turn({file:'fixture',cwd:process.cwd(),env:{},sessionId:threadId,spawn:()=>child});
 chat.send('first',firstKey);child.line(Turn===CodexDeskTurn?{type:'turn.completed'}:{event:'result',result:{status:'SUCCESS',conversation_id:threadId}});
 child.emit('exit',0);assert.equal(chat.snapshot().state,'busy');t.mock.timers.tick(4999);assert.equal(child.killCount(),0);
 child.emit('close',0);assert.equal(chat.snapshot().state,'idle');assert.equal(chat.snapshot().failure,undefined);t.mock.timers.tick(10000);assert.equal(child.killCount(),0);chat.stop();
});

for(const Turn of [CodexDeskTurn,AgyDeskTurn])for(const signal of ['event','stdin','write','error','exit'] as const)test(`${Turn.name} resume ${signal} preserves not-found evidence before its close deadline`,t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const child=fakeChild(),chat=new Turn({file:'fixture',cwd:process.cwd(),env:{},sessionId:threadId,spawn:()=>child});
 if(signal==='write')child.stdin.write=()=>{throw Error('private-error');};
 chat.send('first',firstKey);
 if(signal==='event')child.line(Turn===CodexDeskTurn?{type:'error'}:{event:'result',result:{status:'ERROR',conversation_id:threadId,error:'not found'}});
 if(signal==='stdin')child.stdin.emit('error',Error('private-error'));
 if(signal==='error')child.emit('error',Error('private-error'));
 if(signal==='exit')child.emit('exit',1);
 t.mock.timers.tick(4000);assert.equal(chat.snapshot().state,'busy');assert.equal(child.killCount(),0);
 if(Turn===AgyDeskTurn)child.line({event:'result',result:{status:'ERROR',conversation_id:threadId,error:'not found'}});
 else child.stderr.emit('data','no rollout found for ');
 child.emit('exit',1);child.stderr.emit('data','thread id');child.emit('close',1);
 assert.equal(chat.snapshot().failure,'SESSION_NOT_FOUND');assert.equal(child.killCount(),0);
 const snapshot=chat.snapshot();t.mock.timers.tick(10000);assert.deepEqual(chat.snapshot(),snapshot);chat.stop();
});

test('Codex runs one hidden shell-free child per turn and resumes only the observed thread',()=>{
  const {chat,calls,children,cwd,env}=fixture();
  assert.equal(calls.length,0);
  const prompt='first prompt with --sandbox danger-full-access';
  chat.send(prompt,firstKey);
  assert.deepEqual(calls[0],[process.execPath,freshArgs,{cwd,env,shell:false,stdio:['pipe','pipe','pipe'],windowsHide:true}]);
  assert.equal(children[0].prompt(),prompt);
  assert.equal(children[0].stdin.writableEnded,true);
  children[0].line({type:'thread.started',thread_id:threadId});
  children[0].line({type:'turn.completed',usage:{}});
  assert.equal(chat.snapshot().state,'idle');
  children[0].emit('close',0);
  chat.send('continue',secondKey);
  assert.deepEqual(calls[1][1],['exec','resume','--json',threadId,'-']);
  assert.equal(children[1].prompt(),'continue');
});

test('Codex inserts model arguments before positional arguments on fresh and resumed turns',()=>{
  const modelArgs=['-m','gpt-6.2-sol','-c','model_reasoning_effort=high'];
  const {chat,calls,children}=fixture(undefined,modelArgs);
  chat.send('private prompt ; $(ignored)',firstKey);
  assert.deepEqual(calls[0][1],['exec','--json',...modelArgs,'-']);
  children[0].line({type:'thread.started',thread_id:threadId});
  children[0].line({type:'turn.completed'});children[0].emit('close',0);
  chat.send('continue',secondKey);
  assert.deepEqual(calls[1][1],['exec','resume','--json',...modelArgs,threadId,'-']);
  for(const call of calls){assert.equal(call[2].shell,false);assert.ok(call[1].every(arg=>!/[;&|`$<>\r\n]/.test(arg)));}
});

test('Codex rejects an invalid thread ID and retries without resume',()=>{
  const {chat,calls,children}=fixture();
  chat.send('first',firstKey);
  children[0].line({type:'thread.started',thread_id:'--approve-for-me'});
  assert.equal(chat.snapshot().state,'idle');
  assert.equal(chat.snapshot().items.at(-1)?.role,'system-note');
  chat.send('retry',secondKey);
  assert.deepEqual(calls[1][1],freshArgs);
});

test('Codex parses split UTF-8 JSONL and retains only display fields for completed tools',()=>{
  const {chat,children}=fixture();
  chat.send('first',firstKey);
  const child=children[0];
  const line=Buffer.from('{"type":"item.completed","item":{"type":"agent_message","text":"안녕"}}\n');
  const split=line.indexOf(Buffer.from('안'))+1;
  child.stdout.emit('data',line.subarray(0,split));
  child.stdout.emit('data',Buffer.concat([line.subarray(split),Buffer.from('broken json\nnull\n')]));
  child.line({type:'item.completed',item:{type:'command_execution',command:'git status && echo private-body',aggregated_output:'private-output'}});
  child.line({type:'item.completed',item:{type:'file_change',changes:[{path:'src/example.ts',diff:'private-diff'}]}});
  assert.deepEqual(chat.snapshot().items.slice(1),[
    {role:'assistant',text:'안녕'},
    {role:'tool',name:'command_execution',summary:'git'},
    {role:'tool',name:'file_change',summary:'src/example.ts'},
  ]);
});

test('Codex enforces HeaderChat message validation, deduplication and busy state',()=>{
  const {chat,calls}=fixture();
  assert.throws(()=>chat.send('hello','short'),/중복 방지 키/);
  assert.throws(()=>chat.send('  ',firstKey),/메시지/);
  assert.throws(()=>chat.send('한'.repeat(10923),firstKey),/32KB/);
  assert.equal(calls.length,0);
  chat.send('x'.repeat(32768),firstKey);
  chat.send('x'.repeat(32768),firstKey);
  assert.throws(()=>chat.send('different',firstKey),/이미 사용한/);
  assert.throws(()=>chat.send('second',secondKey),/응답 중/);
  assert.equal(calls.length,1);
});

test('Codex caps item bytes, total snapshot bytes and retained item count',()=>{
  const {chat,children}=fixture();
  chat.send('first',firstKey);
  const child=children[0];
  for(let i=0;i<12;i++)child.line({type:'item.completed',item:{type:'agent_message',text:'한'.repeat(2000)}});
  const {items}=chat.snapshot();
  assert.ok(items.length>1);
  assert.ok(Buffer.byteLength(JSON.stringify(items))<=32768);
  assert.ok(items.every(item=>'text' in item&&Buffer.byteLength(item.text)<=4096));
  for(let i=0;i<510;i++)child.line({type:'item.completed',item:{type:'agent_message',text:'ok'}});
  assert.equal(chat.snapshot().items.length,500);
});

test('Codex recovers after spawn throws, process and stdin errors, bad exit and failed events',async t=>{
  const failures=[
    ['spawn throw',undefined],
    ['spawn error',(child:ReturnType<typeof fakeChild>)=>child.emit('error',Error('private-body'))],
    ['stdin error',(child:ReturnType<typeof fakeChild>)=>child.stdin.emit('error',Error('private-body'))],
    ['nonzero exit',(child:ReturnType<typeof fakeChild>)=>{
      child.line({type:'turn.completed'});
      child.emit('exit',1);
    }],
    ['turn.failed',(child:ReturnType<typeof fakeChild>)=>child.line({type:'turn.failed',error:{message:'private-body'}})],
    ['error event',(child:ReturnType<typeof fakeChild>)=>child.line({type:'error',message:'private-body'})],
  ] as const;
  for(const [label,fail] of failures)await t.test(label,()=>{
    let count=0;
    const {chat,calls,children}=fixture(()=>{if(++count===1&&!fail)throw Error('private-body');});
    chat.send('first',firstKey);
    const failedChild=children.at(0);
    if(fail){assert.ok(failedChild);fail(failedChild);}
    else assert.equal(failedChild,undefined);
    assert.equal(chat.snapshot().state,'idle');
    assert.equal(chat.snapshot().items.at(-1)?.role,'system-note');
    assert.equal(JSON.stringify(chat.snapshot()).includes('private-body'),false);
    chat.send('retry',secondKey);
    assert.equal(calls.length,2);
    failedChild?.emit('close',1);
    assert.equal(chat.snapshot().state,'busy');
  });
});

test('Codex stop kills the active child, emits process-ended once and ignores late output',()=>{
  const {chat,children}=fixture();
  let ended=0;
  chat.events.on('process-ended',()=>{ended++;});
  chat.send('first',firstKey);
  chat.stop();
  chat.stop();
  children[0].line({type:'turn.completed'});
  children[0].emit('close',null);
  assert.equal(children[0].killCount(),1);
  assert.equal(chat.exitedState,true);
  assert.equal(chat.snapshot().state,'exited');
  assert.equal(ended,1);
  assert.throws(()=>chat.send('second',secondKey),/종료된 대화/);
});
