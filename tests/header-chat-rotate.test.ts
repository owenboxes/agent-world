import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter,on} from 'node:events';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HeaderChat,type ChatSpawn} from '../backend/header-chat.js';
import {HeaderRotation} from '../backend/header-rotation.js';
import {RuntimeManager} from '../backend/runtime.js';
import {createWorldServer} from '../backend/server.js';
import {WorldStore} from '../backend/store.js';
import type {Desk} from '../shared/workplace.js';
import {defaultDesks} from '../shared/workplace.js';

const id='eac29a20-a52a-4b2b-8fb3-905051c567b3';
const instruction="[자동 세션 교체] HANDOFF.md 맨 위 '▶ 다음 세션 시작점'의 작업 대기열에서 완료 항목을 표시하세요. 그 섹션 마지막 줄에 정확히 `- 다음 할 일: <대기열 다음 항목>` 또는 `- 다음 할 일: 없음`을 쓰세요. 이 작업만 하세요.";
function fixture(readQueueDetails:()=>Promise<Buffer>=async()=>Buffer.from(''),pendingDecisions?:()=>Promise<boolean>){
 const processes:{child:any;lines:string[];killed:number}[]=[],calls:{args:string[];options:any}[]=[];
 let fail=false,enabled=true,readError=false,reserveError=false,handoff='## 시작\n- 다음 할 일: 작업 A\n',reads=0;
 const desk:Desk={id:0,x:0,z:0,provider:'claude-code',header:true,claudeSessionId:id};
 const spawn:ChatSpawn=(_file,args,options)=>{
  calls.push({args,options});if(fail)throw Error('Bearer private-spawn-error');
  const p={child:null as any,lines:[] as string[],killed:0};
  p.child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),stdin:{write:(line:string)=>{p.lines.push(line);return true;}},kill:()=>{p.killed++;p.child.emit('exit',0,null);return true;}});processes.push(p);return p.child;
 };
 const chat=new HeaderChat({file:'/allowlisted/claude',args:['--dangerously-skip-permissions'],cwd:process.cwd(),desk,sessionId:id,env:{TEST:'same'},settings:'/settings.json',spawn,rotation:{enabled:()=>enabled,reserve:async()=>{if(reserveError)throw Error('EACCES private-rotation-path');},persist:async()=>{},readQueueDetails,pendingDecisions,readHandoff:async()=>{reads++;if(readError)throw Error('ENOENT Bearer private-file-error');return Buffer.from(handoff);}}});
 const emit=(v:unknown,p=processes.at(-1)!)=>p.child.stdout.emit('data',JSON.stringify(v)+'\n');
 const result=()=>emit({type:'result'});
 const signal=(name='Bash',command='npm run handoff:rotate',is_error=false,tool_use_id='tool-1')=>{
  emit({type:'assistant',message:{content:[{type:'tool_use',id:'tool-1',name,input:{command}}]}});
  emit({type:'user',message:{content:[{type:'tool_result',tool_use_id,is_error,content:'ok'}]}});
 };
 return{chat,desk,processes,calls,emit,result,signal,get reads(){return reads;},set readError(v:boolean){readError=v;},set handoff(v:string){handoff=v;},set enabled(v:boolean){enabled=v;},set fail(v:boolean){fail=v;},set reserveError(v:boolean){reserveError=v;}};
}
const flush=async()=>{for(let i=0;i<12;i++)await new Promise<void>(r=>setImmediate(r));};
test('rotate persist explicitly reports autoStarted true',async()=>{
 const f=fixture(),calls:boolean[]=[];
 f.chat['options'].rotation!.persist=async(_session,_active,autoStarted)=>{calls.push(autoStarted);};
 try{f.signal();f.result();await flush();f.result();await flush();assert.deepEqual(calls,[true]);}finally{f.chat.stop();}
});

async function projectFixture(t:{after(fn:()=>Promise<void>):void},unscoped=false){
 const dir=await realpath(await mkdtemp(join(tmpdir(),'header-project-'))),layoutFile=join(dir,'workplace.json');
 const roots=[join(dir,'a'),join(dir,'b')];
 await Promise.all(roots.map(root=>mkdir(root)));
 const projects=roots.map((rootCwd,i)=>({id:randomUUID(),name:String(i),rootCwd})),desks=defaultDesks();
 for(const [i,project] of projects.entries()){
  Object.assign(desks[i],{provider:'claude-code',projectCwd:project.rootCwd,projectId:project.id,header:true});
  await writeFile(join(project.rootCwd,'HANDOFF.md'),'## Queue\n- 다음 할 일: 없음\n');
  await mkdir(join(project.rootCwd,'docs'));
  await writeFile(join(project.rootCwd,'docs','QUEUE_DETAILS.md'),'## NEXT\nproject '+i+' details');
 }
 if(unscoped)delete desks[0].projectId;
 await writeFile(layoutFile,JSON.stringify({version:2,projects:unscoped?projects.slice(1):projects,desks}));
 const processes:{child:any;lines:string[];cwd:string}[]=[];
 const spawn:ChatSpawn=(_file,_args,options)=>{
  const p={child:null as any,lines:[] as string[],cwd:options.cwd};
  p.child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),stdin:{write:(line:string)=>{p.lines.push(line);return true;}},kill:()=>{p.child.emit('exit',0,null);return true;}});
  processes.push(p);return p.child;
 };
 const runtime=new RuntimeManager({layoutFile,providers:[{id:'claude-code',name:'Claude',file:'fixture.exe',args:[]}],chatSpawn:spawn});
 t.after(async()=>{
  runtime.close();await runtime.cleanup();
  await Promise.all([...runtime['chats'].values()].map(chat=>chat['usageWrites']));
  await rm(dir,{recursive:true,force:true});
 });
 await runtime.initialize();
 const emit=(i:number,value:unknown)=>processes[i].child.stdout.emit('data',JSON.stringify(value)+'\n');
 const signal=(i:number)=>{
  emit(i,{type:'assistant',message:{content:[{type:'tool_use',id:'rotate',name:'Bash',input:{command:'npm run handoff:rotate -- --root "'+roots[i]+'"'}}]}});
  emit(i,{type:'user',message:{content:[{type:'tool_result',tool_use_id:'rotate',is_error:false}]}});
  emit(i,{type:'result'});
 };
 const wait=async(check:()=>boolean)=>{for(let i=0;i<200&&!check();i++)await new Promise(r=>setTimeout(r,5));assert.ok(check(),'project chat settled');};
 return{dir,roots,projects,runtime,processes,emit,signal,wait};
}

test('runtime passes project pending decisions independently and writes only project usage',async t=>{
 const f=await projectFixture(t),scopes:(string|null)[]=[],common=join(f.dir,'header-usage.jsonl');
 await writeFile(common,'legacy bytes\n');
 f.runtime.setPendingDecisions(async scope=>{scopes.push(scope);return scope===f.projects[1].id;});
 for(const deskId of [0,1])await f.runtime.startChat({deskId,key:'project-pending-start-'+deskId});
 for(const i of [0,1]){
  f.emit(i,{type:'assistant',message:{id:'usage',usage:{input_tokens:7,output_tokens:2},content:[]}});
  f.signal(i);await f.wait(()=>f.processes[i].lines.length===1);
  f.emit(i,{type:'result'});
  await f.wait(()=>f.runtime.chat(i).snapshot().reason!=='');
 }
 assert.deepEqual(scopes,f.projects.map(p=>p.id));
 assert.equal(f.runtime.chat(0).snapshot().reason,'다음 할 일 없음 · 대기');
 assert.equal(f.runtime.chat(1).snapshot().reason,'선택·승인 대기 · 팝업 결과를 기다려요');
 assert.equal(f.runtime.terminal(f.runtime.snapshot().desks[0].terminalId!).info.state,'exited');
 assert.equal(f.runtime.terminal(f.runtime.snapshot().desks[1].terminalId!).info.state,'running');
 for(const [i,project] of f.projects.entries()){
  await f.runtime.chat(i)['usageWrites'];
  const rows=(await readFile(join(f.dir,'projects',project.id,'header-usage.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(rows.some(row=>row.kind==='call'&&row.input===7));
 }
 assert.equal(await readFile(common,'utf8'),'legacy bytes\n');
});

test('runtime uses project cwd for handoff and details and refuses restart after scope migration',async t=>{
 const f=await projectFixture(t,true);
 await f.runtime.startChat({deskId:0,key:'project-cwd-chat-start'});
 const chat=f.runtime.chat(0);
 assert.equal(f.processes[0].cwd,f.roots[0]);
 f.signal(0);await f.wait(()=>f.processes[0].lines.length===1);
 await writeFile(join(f.roots[0],'HANDOFF.md'),'## Queue\n- 다음 할 일: NEXT build\n');
 f.emit(0,{type:'result'});await f.wait(()=>f.processes.length===2&&f.processes[1].lines.length===1);
 assert.equal(f.processes[1].cwd,f.roots[0]);
 assert.match(JSON.parse(f.processes[1].lines[0]).message.content,/project 0 details/);
 assert.equal(chat['options'].rotation!.canRestart!(),true);
 // Migration can change membership while the header chat is still alive.
 await f.runtime.applyProjectMigration({name:'New scope',rootCwd:f.roots[0],deskIds:[0]});
 assert.equal(chat['options'].rotation!.canRestart!(),false);
 f.emit(1,{type:'result'});const before=f.processes[1].lines.length;
 f.emit(1,{type:'assistant',message:{content:[{type:'tool_use',id:'late',name:'Bash',input:{command:'npm run handoff:rotate'}}]}});
 f.emit(1,{type:'user',message:{content:[{type:'tool_result',tool_use_id:'late'}]}});f.emit(1,{type:'result'});await flush();
 assert.equal(f.processes.length,2);assert.equal(f.processes[1].lines.length,before);
});

test('rotation sends next queue item and fixture details to the new process',async()=>{
 const f=fixture(async()=>Buffer.from('## S4\n구체적인 다음 구현 내용\n## S5\n다른 내용'));
 f.signal();f.result();await flush();f.handoff='## 시작\n- 다음 할 일: S4 앱 구현\n';f.result();await flush();
 assert.equal(f.calls.length,2);assert.equal(f.chat.snapshot().reason,'');
 const message=JSON.parse(f.processes[1].lines[0]).message.content;
 assert.match(message,/다음 할 일: S4 앱 구현/);assert.match(message,/구체적인 다음 구현 내용/);assert.doesNotMatch(message,/다른 내용/);f.chat.stop();
});

test('rotation adds queue lanes with delegated work first and omits missing or broken queues',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'aw-header-queue-')),file=join(dir,'queue.json');
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const lanes=[
  '줄 codex: 실행 #7 active · 다음 #9 · 차단 없음',
  '줄 agy: 실행 없음 · 다음 #10 · 차단 QA_DELEGATED',
  '줄 공통: 실행 없음 · 다음 없음 · 차단 NEEDS_USER',
 ];
 const queue={
  running:[{id:7,dir:'active',agent:'codex'}],
  items:[
   {id:8,agent:'codex',status:'queued'},{id:9,agent:'codex',status:'queued',delegate:true},
   {id:10,agent:'agy',status:'queued',delegate:true},
  ],
  blocked:[{task:10,reason:'QA_DELEGATED'},{task:11,reason:'NEEDS_USER'}],
 };
 for(const [contents,expected] of [[undefined,[]],['{',[]],[JSON.stringify(queue),lanes]] as const){
  if(contents!==undefined)await writeFile(file,contents);
  const f=fixture(async()=>Buffer.from('## S4\n다음 구현'));
  t.after(()=>f.chat.stop());
  const runtime=new RuntimeManager({providers:[]}),snapshot=runtime.snapshot();
  runtime.snapshot=()=>({...snapshot,desks:[{...f.desk,terminalId:'header'}]});
  runtime.chat=()=>f.chat;
  const server=createWorldServer({store:new WorldStore(),runtime,projectRoot:join(dir,'..'),supervisorDir:dir});
  t.after(async()=>{server.close();runtime.close();await runtime.cleanup();});
  await server.supervisorReady();
  f.signal();f.result();await flush();f.handoff='## 시작\n- 다음 할 일: S4 앱 구현\n';
  const items=on(f.chat.events,'item',{signal:AbortSignal.timeout(5000)});
  f.result();
  for await(const [item] of items)if(item.role==='rotation')break;
  assert.equal(f.calls.length,2);assert.equal(f.chat.snapshot().reason,'');assert.equal(f.chat.snapshot().state,'busy');
  const message:string=JSON.parse(f.processes[1].lines[0]).message.content;
  assert.match(message,/다음 구현/);
  assert.deepEqual(message.split('\n').filter(line=>line.startsWith('줄 ')),expected);
  f.chat.stop();
 }
});

test('queue detail read failures do not stop rotation or leak filesystem errors',async()=>{
 for(const error of ['ENOENT private-detail-path','QUEUE_DETAILS 크기 제한 초과']){
  const f=fixture(async()=>{throw Error(error);});
  f.signal();f.result();await flush();f.handoff='## 시작\n- 다음 할 일: S4 앱 구현\n';f.result();await flush();
  assert.equal(f.calls.length,2);assert.equal(f.chat.snapshot().reason,'');assert.equal(f.chat.snapshot().state,'busy');
  assert.match(JSON.parse(f.processes[1].lines[0]).message.content,/대기열 상세 없음/);
  assert.doesNotMatch(JSON.stringify(f.chat.snapshot()),/private-detail-path|크기 제한 초과/);f.chat.stop();
 }
});

test('stopping during a queue detail read prevents a stale first message',async()=>{
 let resolve!:(buffer:Buffer)=>void;
 const f=fixture(()=>new Promise<Buffer>(r=>{resolve=r;}));
 f.signal();f.result();await flush();f.handoff='## 시작\n- 다음 할 일: S4 앱 구현\n';f.result();await flush();
 assert.equal(f.calls.length,2);assert.equal(typeof resolve,'function');f.chat.stop();
 resolve(Buffer.from('## S4\n뒤늦은 상세'));await flush();
 assert.equal(f.processes[1].lines.length,0);assert.equal(f.chat.snapshot().state,'exited');
});

test('only a matching successful shell tool result starts rotation after idle',async()=>{
 for(const [name,command,error,match,want] of [['Bash','npm run handoff:rotate',false,'tool-1',true],['PowerShell','npm run handoff:rotate',false,'tool-1',true],['Bash','npm run handoff:rotate',true,'tool-1',false],['Read','npm run handoff:rotate',false,'tool-1',false],['Bash','npm test',false,'tool-1',false],['Bash','npm run handoff:rotate',false,'other',false]] as const){
  const f=fixture();f.signal(name,command,error,match);assert.equal(f.processes[0].lines.length,0);f.result();await flush();
  assert.equal(f.processes[0].lines.length,want?1:0);if(want)assert.equal(f.processes[0].lines[0],JSON.stringify({type:'user',message:{role:'user',content:instruction}})+'\n');f.chat.stop();
 }
 const f=fixture();f.emit({type:'assistant',message:{content:[{type:'text',text:'npm run handoff:rotate finished'}]}});f.result();await flush();assert.equal(f.processes[0].lines.length,0);f.chat.stop();
});

test('handoff rotation with an explicit project root still requires a successful tool result',async()=>{
 for(const failed of [false,true]){
  const f=fixture();f.signal('Bash','npm run handoff:rotate -- --root "C:/project folder"',failed);f.result();await flush();
  assert.equal(f.processes[0].lines.length,failed?0:1);f.chat.stop();
 }
});
test('only a user send re-enables rotation after the handoff instruction fails',async()=>{
 const f=fixture(),key='rotation-retry-001';
 f.signal();f.result();await flush();
 assert.throws(()=>f.chat.send('다음 작업을 진행하세요.',key),/세션 교체 중이에요\./);
 assert.equal(f.processes[0].lines.length,1);
 f.emit({type:'result',is_error:true});
 assert.equal(f.chat.snapshot().reason,'세션 교체 지시 실패');
 f.signal();f.result();await flush();
 assert.equal(f.calls.length,1);assert.equal(f.processes[0].lines.length,1);

 f.chat.notice('자동 알림');
 assert.equal(JSON.parse(f.processes[0].lines[1]).message.content,'자동 알림');
 f.signal();f.result();await flush();
 assert.equal(f.calls.length,1);assert.equal(f.processes[0].lines.length,2);

 f.chat.send('다음 작업을 진행하세요.',key);
 assert.equal(JSON.parse(f.processes[0].lines[2]).message.content,'다음 작업을 진행하세요.');
 f.signal();f.result();await flush();
 assert.equal(f.calls.length,1);
 assert.equal(f.processes[0].lines.length,4);
 assert.equal(JSON.parse(f.processes[0].lines[3]).message.content,instruction);
 f.handoff='## 시작\n- 다음 할 일: 작업 B\n';
 f.result();await flush();
 assert.equal(f.calls.length,2);f.chat.stop();
});
test('new session preserves transport, archives IDs and sends automatic first message',async()=>{
 const f=fixture();f.desk.previousClaudeSessionIds=Array.from({length:10},(_,i)=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`);
 f.handoff='## 시작\n- 다음 할 일: 끝난 작업 Bearer secret-value\n';
 f.signal();f.result();await flush();assert.ok(f.chat.snapshot().items.some(i=>i.role==='system-note'));assert.equal(f.reads,1);
 f.handoff='## 시작\n- 다음 할 일: 작업 A\n';
 f.signal(); // Signals while updating HANDOFF must be ignored.
 f.result();await flush();assert.equal(f.processes[0].killed,1);assert.equal(f.calls.length,2);
 const args=f.calls[1].args,newId=args[args.indexOf('--session-id')+1];assert.match(newId,/^[a-f0-9-]{36}$/);assert.notEqual(newId,id);assert.equal(f.desk.claudeSessionId,newId);assert.equal(f.desk.previousClaudeSessionIds?.at(-1),id);assert.equal(f.desk.previousClaudeSessionIds?.length,10);
 assert.deepEqual(f.calls[1].options,f.calls[0].options);assert.ok(args.includes('/settings.json'));assert.equal(args.includes('--resume'),false);
 assert.match(JSON.parse(f.processes[1].lines[0]).message.content,/새 세션입니다\(자동 교체 #1\)/);
 assert.ok(f.chat.snapshot().items.some(i=>i.role==='rotation'&&i.number===1&&i.completed==='끝난 작업 Bearer [REDACTED]'));
 f.result();f.signal();f.result();await flush();f.result();await flush();assert.equal(f.chat.snapshot().reason,'대기열 갱신 없음');assert.equal(f.calls.length,2);f.chat.stop();
});
test('HANDOFF reads only the first section, takes its last exact marker and handles stop cases',async()=>{
 for(const [text,reason,spawns,kills] of [
  ['## 시작\n- 다음 할 일: 작업 A\n- 다음 할 일: 없음\n## 옛날\n- 다음 할 일: 작업 B','다음 할 일 없음 · 대기',1,1],
  ['# 제목\n- 다음 할 일: 가짜\n## 시작\n다음 할 일: 가짜\n## 옛날\n- 다음 할 일: 작업 B','다음 할 일 표시 없음',1,0],
  ['## 시작\n- 다음 할 일: 작업 A\n- 다음 할 일: 작업 B\n## 옛날\n- 다음 할 일: 없음','',2,1],
  ['x'.repeat(65537),'HANDOFF 크기 제한 초과',1,0]
 ] as const){const f=fixture();f.handoff=text;f.signal();f.result();await flush();f.result();await flush();assert.equal(f.chat.snapshot().reason,reason);assert.equal(f.calls.length,spawns);assert.equal(f.processes[0].killed,kills);if(reason==='다음 할 일 없음 · 대기')assert.equal(f.chat.snapshot().state,'idle');f.chat.stop();}
});
test('disabled setting and rotation save failure never spawn or retry',async()=>{
 const off=fixture();off.enabled=false;off.signal();off.result();await flush();assert.equal(off.processes[0].lines.length,0);off.chat.stop();
 const unsaved=fixture();unsaved.reserveError=true;unsaved.signal();unsaved.result();await flush();unsaved.result();await flush();
 assert.equal(unsaved.chat.snapshot().reason,'HANDOFF 읽기 또는 교체 저장 실패');assert.equal(unsaved.calls.length,1);assert.equal(unsaved.processes[0].killed,0);
 unsaved.reserveError=false;unsaved.result();await flush();assert.equal(unsaved.calls.length,1);unsaved.chat.stop();
 const failed=fixture();failed.signal();failed.result();await flush();failed.fail=true;failed.result();await flush();assert.equal(failed.calls.length,2);assert.equal(failed.chat.snapshot().state,'exited');assert.doesNotMatch(failed.chat.snapshot().reason,/private-spawn-error/);failed.result();await flush();assert.equal(failed.calls.length,2);
});
test('an empty queue keeps the current session alive while a decision is pending',async()=>{
 const f=fixture(undefined,async()=>true);let stopped=0;
 f.chat.events.on('process-stopped',()=>stopped++);
 f.handoff='## 시작\n- 다음 할 일: 없음\n';f.signal();f.result();await flush();f.result();await flush();
 assert.equal(f.calls.length,1);assert.equal(f.processes[0].killed,0);assert.equal(stopped,0);
 assert.equal(f.chat.snapshot().state,'idle');
 assert.equal(f.chat.snapshot().reason,'선택·승인 대기 · 팝업 결과를 기다려요');
 const text='[앱] #350 선택: 2';
 f.chat.notice(text);
 assert.equal(JSON.parse(f.processes[0].lines.at(-1)!).message.content,text);
 assert.deepEqual(f.chat.snapshot().items.at(-1),{role:'system-note',text});
 f.chat.stop();
});
test('an empty queue stops when the pending decision check is absent or false',async()=>{
 for(const check of [undefined,async()=>false]){
  const f=fixture(undefined,check);let stopped=0;
  f.chat.events.on('process-stopped',()=>stopped++);
  f.handoff='## 시작\n- 다음 할 일: 없음\n';f.signal();f.result();await flush();f.result();await flush();
  assert.equal(f.calls.length,1);assert.equal(f.processes[0].killed,1);assert.equal(stopped,1);
  assert.equal(f.chat.snapshot().state,'idle');assert.equal(f.chat.snapshot().reason,'다음 할 일 없음 · 대기');
 }
});
test('HC-2 each popup result reaches the stopped header once',async()=>{
 const f=fixture(undefined,async()=>false);
 const notices=['[앱] #1 승인 기록됨 — dispatch approve 진행','[앱] #2 승인 기록됨 — dispatch approve 진행',
  '[앱] #3 선택: 2 — dispatch choice pick로 확인'];
 f.handoff='## 시작\n- 다음 할 일: 없음\n';f.signal();f.result();await flush();f.result();await flush();
 assert.equal(f.processes[0].killed,1);assert.equal(f.calls.length,1);
 f.enabled=false;
 f.chat.notice(notices[0]);f.chat.notice(notices[1]);f.chat.notice(notices[0]);
 assert.equal(f.calls.length,1);
 f.enabled=true;
 f.chat.notice(notices[2]);await flush();
 assert.equal(f.calls.length,2);
 const delivered=()=>f.processes[1].lines.map(line=>JSON.parse(line).message.content);
 assert.deepEqual(delivered(),notices.slice(0,1));
 for(const notice of notices)f.chat.notice(notice);
 for(let i=0;i<notices.length;i++)f.result();
 assert.deepEqual(delivered(),notices);
 for(const notice of notices)assert.equal(f.chat.snapshot().items.filter(item=>item.role==='system-note'&&item.text===notice).length,1);
 f.chat.stop();
});
test('HC-2 an empty queue keeps the process running when the pending decision check fails',async()=>{
 for(const check of [()=>{throw Error('sync');},async()=>{throw Error('async');}]){
  const f=fixture(undefined,check);let stopped=0;
  f.chat.events.on('process-stopped',()=>stopped++);
  f.handoff='## 시작\n- 다음 할 일: 없음\n';f.signal();f.result();await flush();f.result();await flush();
  assert.equal(f.calls.length,1);assert.equal(f.processes[0].killed,0);assert.equal(stopped,0);
  assert.equal(f.chat.snapshot().state,'idle');
  assert.equal(f.chat.snapshot().reason,'선택·승인 대기 확인 실패 · 정지하지 않음');
  f.chat.stop();
 }
});
test('closing the chat during the decision check cancels the empty-queue stop',async()=>{
 let decide!:(pending:boolean)=>void;
 const f=fixture(undefined,()=>new Promise(resolve=>{decide=resolve;}));let stopped=0;
 f.chat.events.on('process-stopped',()=>stopped++);
 f.handoff='## 시작\n- 다음 할 일: 없음\n';f.signal();f.result();await flush();f.result();await flush();
 f.chat.stop();decide(false);await flush();
 assert.equal(f.calls.length,1);assert.equal(f.processes[0].killed,1);assert.equal(stopped,0);
 assert.equal(f.chat.snapshot().reason,'사용자가 중지했어요');
});
test('exit during HANDOFF update cancels rotation without restart',async()=>{
 const f=fixture();f.signal();f.result();await flush();f.processes[0].child.emit('exit',1,null);f.result();await flush();assert.equal(f.calls.length,1);assert.equal(f.chat.snapshot().state,'exited');assert.match(f.chat.snapshot().reason,/교체/);
 assert.throws(()=>f.chat.send('다음 작업을 진행하세요.','rotation-retry-001'),/종료된 대화예요\./);
 assert.equal(f.chat['blocked'],true);assert.equal(f.processes[0].lines.length,1);
});
test('missing HANDOFF stops with a short reason and never leaks filesystem details',async()=>{
 const f=fixture();f.signal();f.result();await flush();f.readError=true;f.result();await flush();assert.match(f.chat.snapshot().reason,/읽기/);assert.doesNotMatch(JSON.stringify(f.chat.snapshot()),/private-file-error/);assert.equal(f.calls.length,1);const reads=f.reads;f.signal();f.result();await flush();assert.equal(f.reads,reads);f.chat.stop();
});
test('stopping while the old process is terminating cannot start a late replacement',async()=>{
 const f=fixture();f.signal();f.result();await flush();f.processes[0].child.kill=()=>true;
 f.result();await flush();assert.equal(f.calls.length,1);f.chat.stop();f.processes[0].child.emit('exit',0,null);await flush();assert.equal(f.calls.length,1);assert.equal(f.chat.snapshot().state,'exited');
});
test('rotation policy persists only settings and local-day count across restarts',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'rotation-policy-'));t.after(()=>rm(dir,{recursive:true,force:true}));const file=join(dir,'rotation.json');let date=new Date(2026,10,16,23,59);
 const p=new HeaderRotation({file,now:()=>date});await p.initialize();assert.equal(p.snapshot().enabled,true);for(let i=0;i<21;i++)await p.reserve();
 await p.update(false);const q=new HeaderRotation({file,now:()=>date});await q.initialize();assert.equal(q.snapshot().enabled,false);await assert.rejects(q.reserve(),/자동 세션 교체 꺼짐/);
 await q.update(true);await q.reserve();assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{enabled:true,day:'2026-11-16',count:22});
 date=new Date(2026,10,17);await q.reserve();assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{enabled:true,day:'2026-11-17',count:1});
});

test('RL-1 rotation has no daily limit',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'rotation-policy-')),file=join(dir,'rotation.json');
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const rotation=new HeaderRotation({file,now:()=>new Date(2026,10,26)});
 await rotation.initialize();
 for(let i=0;i<25;i++)await rotation.reserve();
 assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{enabled:true,day:'2026-11-26',count:25});
});

test('RL-1 a saved count above 20 still loads enabled',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'rotation-policy-')),file=join(dir,'rotation.json');
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const now=()=>new Date(2026,10,26);
 await writeFile(file,JSON.stringify({enabled:true,day:'2026-11-26',count:20}));
 const rotation=new HeaderRotation({file,now});
 await rotation.initialize();
 assert.equal(rotation.snapshot().enabled,true);
 await rotation.reserve();
 const reloaded=new HeaderRotation({file,now});
 await reloaded.initialize();
 assert.equal(reloaded.snapshot().enabled,true);
 await reloaded.reserve();
 assert.equal(JSON.parse(await readFile(file,'utf8')).count,22);
});
