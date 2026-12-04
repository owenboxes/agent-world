import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {HeaderChat,type ChatSpawn} from '../backend/header-chat.js';
import type {Desk} from '../shared/workplace.js';

const notice=(task:number)=>task===2?'[앱] #2 선택: 1':`[앱] #${task} 승인 기록됨 — dispatch approve 진행`;
const sessionId='eac29a20-a52a-4b2b-8fb3-905051c567b3';
function fixture(rotation?:ConstructorParameters<typeof HeaderChat>[0]['rotation']){
 const processes:{child:ReturnType<ChatSpawn>;messages:string[];args:string[];killed:number}[]=[];
 const desk:Desk={id:0,x:0,z:0,provider:'claude-code',header:true,claudeSessionId:sessionId};
 let failedSpawns=0,spawnCount=0;
 const spawn:ChatSpawn=(_file,args)=>{
  spawnCount++;
  if(failedSpawns>0){failedSpawns--;throw Error('fixture spawn failed');}
  const messages:string[]=[];
  const record={child:null as unknown as ReturnType<ChatSpawn>,messages,args,killed:0};
  const child=Object.assign(new EventEmitter(),{
   stdout:new EventEmitter(),stderr:new EventEmitter(),
   stdin:{write:(line:string)=>{messages.push(JSON.parse(line).message.content);return true;}},
   kill:()=>{record.killed++;child.emit('exit',0,null);return true;},
  });
  record.child=child;processes.push(record);return child;
 };
 const chat=new HeaderChat({file:'/allowed/claude',args:[],cwd:process.cwd(),desk,sessionId,env:{},spawn,rotation});
 const emit=(value:unknown)=>processes.at(-1)!.child.stdout.emit('data',JSON.stringify(value)+'\n');
 const result=(is_error=false)=>emit({type:'result',is_error});
 const signalRotation=()=>{
  emit({type:'assistant',message:{content:[{type:'tool_use',id:'rotate',name:'Bash',input:{command:'npm run handoff:rotate'}}]}});
  emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:'rotate'}]}});
  result();
 };
 return {chat,desk,processes,messages:processes[0].messages,result,signalRotation,get spawnCount(){return spawnCount;},set failedSpawns(value:number){failedSpawns=value;}};
}
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
const key='restart-message-123456';
test('note only appends a screen item while idle, busy or stopped and never changes notice queues',async()=>{
 for(const mode of ['idle','busy','stopped'] as const){
  const stopped=mode==='stopped'?await stoppedFixture():undefined,f=stopped?.f??fixture();
  if(mode==='busy'){f.chat.send('메시지',key);f.chat.notice('대기 알림');}
  if(stopped){stopped.disable();f.chat.notice('보관 알림');}
  const before=f.chat.snapshot(),phase=f.chat['phase'],pending=structuredClone(f.chat['notices']);
  const sent=new Set(f.chat['sentNotices']),messages=f.processes.map(p=>p.messages.length),pendingSends=structuredClone(f.chat['pendingSends']);
  f.chat.note('저장 안내');
  assert.deepEqual(f.chat.snapshot(),{...before,items:[...before.items,{role:'system-note',text:'저장 안내'}]});
  assert.equal(f.chat['phase'],phase);assert.deepEqual(f.chat['notices'],pending);assert.deepEqual(f.chat['sentNotices'],sent);
  assert.deepEqual(f.chat['pendingSends'],pendingSends);assert.deepEqual(f.processes.map(p=>p.messages.length),messages);
  f.chat.stop();const exited=f.chat.snapshot();f.chat.note('종료 뒤 안내');assert.deepEqual(f.chat.snapshot(),exited);
 }
});

test('restart persist explicitly reports autoStarted false',async()=>{
 const {f}=await stoppedFixture();const calls:boolean[]=[];
 f.chat['options'].rotation!.persist=async(_session,active,autoStarted)=>{assert.equal(active?.(),true);calls.push(autoStarted);};
 f.chat.notice('알림');await flush();assert.deepEqual(calls,[false]);f.chat.stop();
});
async function stoppedFixture(persist:()=>Promise<void>=async()=>{}){
 let enabled=true,reservations=0,persists=0,resumed=0;
 const f=fixture({
  enabled:()=>enabled,canRestart:()=>true,reserve:async()=>{reservations++;},persist:async()=>{persists++;await persist();},
  readHandoff:async()=>Buffer.from('## 시작\n- 다음 할 일: 없음\n'),
 });
 f.chat.events.on('process-resumed',()=>resumed++);
 f.signalRotation();await flush();f.result();await flush();
 assert.equal(f.chat.snapshot().reason,'다음 할 일 없음 · 대기');
 return {f,disable:()=>{enabled=false;},stats:()=>({reservations,persists,resumed})};
}

test('HC-2 a notice restarts a stopped chat with a fresh session and is its first message',async()=>{
 const {f,stats}=await stoppedFixture();
 const previous=Array.from({length:10},(_,i)=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0'));
 f.desk.previousClaudeSessionIds=previous;
 f.chat.notice(notice(1));await flush();
 assert.equal(f.spawnCount,2);
 const {args,messages}=f.processes[1];
 const newId=args[args.indexOf('--session-id')+1];
 assert.match(newId,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
 assert.notEqual(newId,sessionId);assert.equal(f.desk.claudeSessionId,newId);
 assert.deepEqual(f.desk.previousClaudeSessionIds,[...previous.slice(1),sessionId]);
 assert.deepEqual(stats(),{reservations:0,persists:1,resumed:1});
 assert.deepEqual(messages,[notice(1)]);
 assert.deepEqual(f.chat.snapshot().items.at(-1),{role:'system-note',text:notice(1)});
 assert.equal(f.chat.snapshot().state,'busy');
 f.chat.stop();
});

test('a user send restarts a stopped chat and keeps key deduplication',async()=>{
 const {f,stats}=await stoppedFixture();
 f.chat.send('사용자 메시지',key);await flush();
 assert.equal(f.spawnCount,2);
 assert.notEqual(f.desk.claudeSessionId,sessionId);
 assert.deepEqual(f.desk.previousClaudeSessionIds,[sessionId]);
 assert.deepEqual(stats(),{reservations:0,persists:1,resumed:1});
 assert.deepEqual(f.chat.snapshot().items.at(-1),{role:'user',text:'사용자 메시지'});
 f.chat.send('사용자 메시지',key);
 assert.throws(()=>f.chat.send('다른 메시지',key),/이미 사용한 메시지 키예요/);
 assert.deepEqual(f.processes[1].messages,['사용자 메시지']);
 f.chat.stop();
});

test('HC-2 three simultaneous notices queue once in order during restart and user sends get a restart error',async()=>{
 let finish!:()=>void;
 const {f}=await stoppedFixture(()=>new Promise(resolve=>{finish=resolve;}));
 f.chat.notice(notice(1));
 f.chat.notice(notice(2));f.chat.notice(notice(1));f.chat.notice(notice(3));f.chat.notice(notice(2));
 assert.throws(()=>f.chat.send('사용자 메시지',key),/세션 다시 시작 중이에요/);
 await flush();
 assert.deepEqual(f.processes[1].messages,[]);
 finish();await flush();
 assert.deepEqual(f.processes[1].messages,[notice(1)]);
 f.result();f.result();f.result();
 assert.deepEqual(f.processes[1].messages,[notice(1),notice(2),notice(3)]);
 assert.equal(f.spawnCount,2);
 f.chat.stop();
});

test('HC-2 two restart failures keep the chat stopped and deliver queued notices on the next attempt',async()=>{
 for(const spawnFails of [true,false]){
  let failPersist=!spawnFails;
  const {f,stats}=await stoppedFixture(async()=>{if(failPersist)throw Error('fixture persist failed');});
  f.failedSpawns=spawnFails?2:0;f.chat.notice(notice(1));f.chat.notice(notice(2));await flush();
  const reason='대화 다시 시작 실패 · 다음 알림이나 보내기 때 다시 시도';
  assert.equal(f.chat.snapshot().state,'idle');assert.equal(f.chat.snapshot().reason,reason);
  assert.deepEqual(f.chat.snapshot().items.at(-1),{role:'system-note',text:reason});
  assert.equal(f.spawnCount,3);
  assert.equal(stats().resumed,0);
  assert.equal(f.processes[0].killed,1);
  for(const failed of f.processes.slice(1)){assert.deepEqual(failed.messages,[]);assert.equal(failed.killed,1);}
  failPersist=false;f.chat.notice(notice(1));await flush();
  assert.equal(f.spawnCount,3);
  f.chat.notice(notice(3));await flush();
  assert.equal(f.spawnCount,4);assert.equal(stats().resumed,1);
  f.result();f.result();f.result();
  assert.deepEqual(f.processes.at(-1)!.messages,[notice(1),notice(2),notice(3)]);
  f.chat.stop();
 }
});

test('HC-2 retries once after a child error or exit during restart',async()=>{
 for(const event of ['error','exit']){
  let finish!:()=>void,persists=0;
  const {f,stats}=await stoppedFixture(()=>++persists===1?new Promise(resolve=>{finish=resolve;}):Promise.resolve());
  f.chat.notice(notice(1));await flush();
  const child=f.processes[1];
  if(event==='error')child.child.emit('error',Error('fixture child spawn failed'));
  else child.child.emit('exit',1,null);
  finish();await flush();
  assert.equal(f.chat.snapshot().reason,'');
  assert.equal(f.chat.snapshot().state,'busy');assert.equal(stats().resumed,1);
  assert.deepEqual(child.messages,[]);assert.equal(child.killed,event==='error'?1:0);
  assert.deepEqual(f.processes[2].messages,[notice(1)]);
  assert.deepEqual(f.desk.previousClaudeSessionIds,[sessionId]);
  f.chat.stop();
 }
});

test('HC-2 a disabled stopped chat displays notices and a user send restarts then drains them',async()=>{
 const {f,disable,stats}=await stoppedFixture();disable();
 f.chat.notice(notice(1));f.chat.notice(notice(2));f.chat.notice(notice(1));f.chat.notice(notice(3));
 await flush();assert.equal(f.spawnCount,1);
 assert.deepEqual(stats(),{reservations:0,persists:0,resumed:0});
 assert.match(f.chat.snapshot().reason,/자동 세션 교체 꺼짐 · 알림 3건 보관/);
 const notes=[1,2,3].map(task=>({role:'system-note',text:notice(task)}));
 assert.deepEqual(f.chat.snapshot().items.slice(-3),notes);
 f.chat.send('사용자 메시지',key);await flush();
 assert.equal(f.spawnCount,2);assert.deepEqual(f.processes[1].messages,['사용자 메시지']);
 f.result();f.result();f.result();f.result();
 assert.deepEqual(f.processes[1].messages,['사용자 메시지',notice(1),notice(2),notice(3)]);
 assert.deepEqual(f.chat.snapshot().items.filter(item=>item.role==='system-note'&&item.text.startsWith('[앱]')),notes);
 f.chat.stop();
});

test('HC-2 an unsent user message survives restart failure and its key can retry delivery once',async()=>{
 const {f}=await stoppedFixture();
 f.failedSpawns=2;f.chat.send('사용자 메시지',key);await flush();
 assert.equal(f.spawnCount,3);assert.equal(f.chat.snapshot().state,'idle');
 assert.ok(f.chat.snapshot().items.every(item=>item.role!=='user'));
 f.failedSpawns=1;f.chat.send('사용자 메시지',key);await flush();
 assert.equal(f.spawnCount,5);
 f.chat.send('사용자 메시지',key);
 assert.deepEqual(f.processes[1].messages,['사용자 메시지']);
 f.chat.stop();
});

test('idle notice writes immediately and appears as a system note',()=>{
 const {chat,messages}=fixture();
 chat.notice(notice(1));
 assert.deepEqual(messages,[notice(1)]);
 assert.deepEqual(chat.snapshot().items,[{role:'system-note',text:notice(1)}]);
 assert.equal(chat.snapshot().state,'busy');
 chat.stop();
});

test('HC-2 three simultaneous busy notices drain once in order, one per idle turn',()=>{
 const {chat,messages,result}=fixture();
 chat.send('사용자 메시지','message-key-123456');
 chat.notice(notice(1));chat.notice(notice(2));chat.notice(notice(3));chat.notice(notice(2));
 assert.deepEqual(messages,['사용자 메시지']);
 result();assert.deepEqual(messages,['사용자 메시지',notice(1)]);
 result();assert.deepEqual(messages,['사용자 메시지',notice(1),notice(2)]);
 result();assert.deepEqual(messages,['사용자 메시지',notice(1),notice(2),notice(3)]);
 result();assert.equal(chat.snapshot().state,'idle');
 chat.stop();
});

test('rotation holds notices even while idle and drains if rotation stops',async()=>{
 const {chat,messages,result,signalRotation}=fixture({
  enabled:()=>true,reserve:async()=>{},persist:async()=>{},
  readHandoff:async()=>Buffer.from('## 시작\n- 다음 할 일: A\n'),
 });
 signalRotation();
 assert.equal(chat.snapshot().state,'idle');
 chat.notice(notice(1));
 assert.deepEqual(messages,[]);
 await flush();
 assert.equal(messages.length,1);assert.match(messages[0],/자동 세션 교체/);
 result(true);
 assert.deepEqual(messages.slice(1),[notice(1)]);
 chat.stop();
});

test('HC-2 notices waiting when the empty queue stops carry over to the restarted session',async()=>{
 const f=fixture({
  enabled:()=>true,reserve:async()=>{},persist:async()=>{},
  readHandoff:async()=>Buffer.from('## 시작\n- 다음 할 일: 없음\n'),
 });
 f.signalRotation();await flush();
 f.chat.notice(notice(1));f.chat.notice(notice(2));f.chat.notice(notice(3));
 f.result();await flush();
 assert.equal(f.spawnCount,2);
 f.result();f.result();f.result();
 assert.deepEqual(f.processes[1].messages,[notice(1),notice(2),notice(3)]);
 f.chat.stop();
});

test('session replacement clears notices queued for the old process',async()=>{
 const {chat,processes,messages,result,signalRotation}=fixture({
  enabled:()=>true,reserve:async()=>{},persist:async()=>{},
  readHandoff:async()=>Buffer.from('## 시작\n- 다음 할 일: A\n'),
  readQueueDetails:async()=>Buffer.from(''),
 });
 signalRotation();await flush();
 chat.notice(notice(1));
 result();await flush();
 assert.equal(processes.length,2);
 result();
 assert.equal(messages.length,1);
 assert.equal(processes[1].messages.length,1);
 assert.equal(chat.snapshot().state,'idle');
 chat.stop();
});

test('a full queue keeps the 20 most recent notices in order',()=>{
 const {chat,messages,result}=fixture();
 chat.notice(notice(1));
 for(let task=2;task<=22;task++)chat.notice(notice(task));
 for(let i=0;i<22;i++)result();
 assert.deepEqual(messages,[notice(1),...Array.from({length:20},(_,i)=>notice(i+3))]);
 chat.stop();
});

test('duplicate notice text is sent only once per session',()=>{
 const {chat,messages,result}=fixture();
 chat.notice(notice(1));chat.notice(notice(2));chat.notice(notice(2));chat.notice(notice(1));
 result();result();chat.notice(notice(2));
 assert.deepEqual(messages,[notice(1),notice(2)]);
 chat.stop();
});

test('exit discards queued and subsequent notices',()=>{
 const {chat,messages,result}=fixture();
 chat.notice(notice(1));chat.notice(notice(2));
 chat.stop();chat.notice(notice(3));result();
 assert.deepEqual(messages,[notice(1)]);
 assert.equal(chat.snapshot().state,'exited');
});
