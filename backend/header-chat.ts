import {ChildProcess,spawn} from 'node:child_process';
import {EventEmitter,once} from 'node:events';
import {createHash,randomUUID} from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';
import {appendFile,mkdir,stat} from 'node:fs/promises';
import {dirname} from 'node:path';
import type {Desk,ChatItem,ChatSnapshot} from '../shared/workplace.js';
import {resolve,toArgs,validateModelId,type ModelPolicy,type ResolvedSettings} from '../shared/model-settings.mjs';
import {redactTerminal} from './runtime.js';
import type {TokenTotals} from './token-totals.js';
import {errorClass,type ErrorLog} from './crash-log.js';
import {readHandoff,readQueueDetails,readRotationLanes,nextHandoffItem,queueItemDetail,workTypeOf,rotationInstruction,rotationFirstMessage,type RotationOptions} from './header-rotation.js';

interface ChatProcess extends EventEmitter {stdout:EventEmitter;stderr:EventEmitter;stdin:{write(line:string):boolean};kill():boolean}
export type ChatSpawn=(file:string,args:string[],options:{cwd:string;env:Record<string,string>;shell:false;stdio:['pipe','pipe','pipe'];windowsHide:true})=>ChatProcess;
type ModelSettingsOptions={policy:object;reload?:()=>Promise<object>;workType?:string;taskKey?:string};
type ChatSession=Required<Pick<Desk,'claudeSessionId'|'previousClaudeSessionIds'>>;
type ChatRotationOptions=Omit<RotationOptions,'persist'>&{
 canRestart?:()=>boolean;
 persist:(session:ChatSession,active:(()=>boolean)|undefined,autoStarted:boolean)=>Promise<void>;
 pendingDecisions?:()=>Promise<boolean>;
 prepareRestart?:(active:()=>boolean)=>Promise<string|undefined>;
};
type LaunchSettings=Pick<ResolvedSettings,'modelArg'|'effortArg'|'source'|'fallbackReason'>&ReturnType<typeof workTypeOf>&{at:string;observedModel?:string};
const positiveLimit=(value:number|undefined,fallback:number)=>typeof value==='number'&&Number.isFinite(value)&&value>0?value:fallback;
export const HEADER_CHAT_LEAN_ARGS=[
 '--disable-slash-commands',
 '--exclude-dynamic-system-prompt-sections',
 '--strict-mcp-config',
 '--mcp-config',
 '{"mcpServers":{}}',
] as const;
export class HeaderChat {
 readonly events=new EventEmitter();
 private items:ChatItem[]=[];private state:ChatSnapshot['state']='idle';private reason='';
 private child!:ChatProcess;private buffer='';private bufferBytes=0;private droppingLine=false;private decoder=new StringDecoder('utf8');
 private generation=0;private phase:'none'|'preparing'|'handoff'|'reading'|'starting'|'restarting'='none';private blocked=false;private rotationNumber=0;private processStopped=false;private firstCompleted='';
 private shellTools=new Set<string>();private pendingRotation=false;private previousNext:string|null=null;private currentSessionId:string;
 private sent=new Map<string,string>();
 private pendingSends:{text:string;key:string;hash:string}[]=[];
 private notices:{text:string;shown?:boolean}[]=[];private sentNotices=new Set<string>();
 private restartInterrupted?:()=>void;
 private usageWrites=Promise.resolve();private usageFull=false;private usageFirst=true;private usageCalls=0;private usageSession=0;
 private readonly limitCalls:number;private readonly limitContext:number;
 private sessionCalls=0;private sessionContextTokens=0;private sessionLimitNotified=false;
 private pendingUsage:{id:string;input:number;cacheCreation:number;cacheRead:number;output:number}|undefined;
 private usageToolNames=new Map<string,string>();private usageTools=new Map<string,{count:number;bytes:number}>();
 private modelContext?:ReturnType<typeof workTypeOf>&{policy:object};
 private lastLaunch:LaunchSettings|null=null;
 private tokenProcessKey?:string;
 private supervisorDir?:()=>Promise<string|undefined>;
 private personalResumePending=false;private personalClosing=false;private personalStderr='';private sessionNotified=false;
 private personalEnded=false;
 private resumeTimer?:ReturnType<typeof setTimeout>;
 private personalProcessExited=false;
 private failure?:ChatSnapshot['failure'];
 constructor(private options:{file:string;args:string[];cwd:string;desk:Desk;sessionId:string;personal?:true;persistSession?:boolean;resume?:boolean;settings?:string;env:Record<string,string>;spawn?:ChatSpawn;rotation?:ChatRotationOptions;usageFile?:string;sessionLimits?:{calls?:number;contextTokens?:number};modelSettings?:ModelSettingsOptions;tokenTotals?:Pick<TokenTotals,'record'|'close'>;errorLog?:ErrorLog}){
  if(options.desk.provider!=='claude-code'||(options.desk.header===true)===!!options.personal)throw Error(options.personal?'Claude 개인 책상만 대화할 수 있어요.':'헤더 Claude 책상만 대화할 수 있어요.');
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(options.sessionId))throw Error('올바른 Claude 세션 ID가 필요해요.');
  if(options.modelSettings){
   const {policy,workType='unknown',taskKey=null}=options.modelSettings;
   this.modelContext={policy,workType,taskKey};
  }
  this.limitCalls=positiveLimit(options.sessionLimits?.calls,80);
  this.limitContext=positiveLimit(options.sessionLimits?.contextTokens,150000);
  this.personalResumePending=!!options.personal&&options.resume===true;
  this.currentSessionId=options.sessionId;this.startProcess(options.sessionId,options.resume===true);
 }
 get launchSettings(){return this.lastLaunch;}
 get exitedState(){return this.state==='exited';}
 note(text:string){if(!this.exitedState)this.add({role:'system-note',text:redactTerminal(text)});}
 private processEnded(){if(!this.personalEnded){this.personalEnded=true;this.events.emit('process-ended');}}
 private clearResumeTimer(){clearTimeout(this.resumeTimer);this.resumeTimer=undefined;}
 private finishPersonalResume(failure:NonNullable<ChatSnapshot['failure']>){
  this.clearResumeTimer();this.personalStderr='';this.failure=failure;
  const text=failure==='SESSION_NOT_FOUND'?'저장된 대화를 찾을 수 없어 이어가지 못했어요.':'이어가기에 실패했어요. CLI 연결·로그인 상태를 확인해 주세요.';
  this.note(text);this.exited(text);this.processEnded();
 }
 private waitPersonalClose(){
  if(!this.personalResumePending||this.exitedState)return;
  this.personalClosing=true;
  const generation=this.generation,child=this.child;
  if(!this.resumeTimer)this.resumeTimer=setTimeout(()=>{
   if(generation!==this.generation||this.exitedState||!this.personalResumePending)return;
   this.finishPersonalResume('RESUME_FAILED');
   if(!this.personalProcessExited)try{child.kill();}catch{}
  },5000);
  this.change('busy');
 }
 setSupervisorDir(read:()=>Promise<string|undefined>){this.supervisorDir=read;}
 private startProcess(sessionId:string,resume=false){
  const options=this.options,generation=++this.generation;
  this.lastLaunch=null;
  this.resetUsage();this.usageSession=this.rotationNumber+(generation===1?0:1);
  this.buffer='';this.bufferBytes=0;this.droppingLine=false;this.decoder=new StringDecoder('utf8');
  // Variadic --mcp-config needs the session flag immediately after its JSON value.
  const args=[...options.args,'-p','--input-format','stream-json','--output-format','stream-json','--verbose',...(options.personal?(options.persistSession?[]:['--no-session-persistence']):HEADER_CHAT_LEAN_ARGS),resume?'--resume':'--session-id',sessionId];
  if(options.settings)args.push('--settings',options.settings);
  let launch:LaunchSettings|null=null;
  if(this.modelContext){
   const {policy,workType,taskKey}=this.modelContext;
   const resolved=resolve({agent:'claude',workType,taskKey:taskKey??undefined,policy:policy as ModelPolicy});
   const {source}=resolved;
   let {modelArg,effortArg,fallbackReason}=resolved;
   try{args.push(...toArgs('claude',resolved));}
   catch{modelArg=null;effortArg=null;fallbackReason='Claude 모델·effort 실행 인자를 만들 수 없어요';}
   launch={workType,taskKey,modelArg,effortArg,source,fallbackReason,at:new Date().toISOString()};
  }
  this.child=(options.spawn||((file,args,opts)=>spawn(file,args,opts) as ChatProcess))(options.file,args,{cwd:options.cwd,env:options.env,shell:false,stdio:['pipe','pipe','pipe'],windowsHide:true});
  this.currentSessionId=sessionId;
  if(options.tokenTotals)this.tokenProcessKey=randomUUID();
  this.lastLaunch=launch;
  if(launch){
   const {at,workType,modelArg,effortArg,source,fallbackReason}=launch;
   this.appendUsage({kind:'launch',session:this.usageSession,sessionId,at,workType,modelArg,effortArg,source,fallbackReason});
  }
  this.processStopped=false;
  const child=this.child;
  child.stdout.on('data',(chunk:Buffer|string)=>{if(generation===this.generation)this.read(typeof chunk==='string'?chunk:this.decoder.write(chunk));});
  // stderr may contain command bodies or secrets. Never persist or forward it.
  this.child.stderr.on('data',(chunk:Buffer|string)=>{if(generation===this.generation&&this.personalResumePending)this.personalStderr=(this.personalStderr+chunk.toString()).slice(0,4096);});
  const end=(reason:string,kill=false)=>{
   if(generation!==this.generation)return;
   if(this.restartInterrupted)this.restartInterrupted();else this.exited(reason);
   if(kill)try{child.kill();}catch{}
   if(options.personal&&!(child instanceof ChildProcess))this.processEnded();
  };
  if(options.personal&&resume){
   const pending=()=>{
    if(generation!==this.generation)return;
    this.waitPersonalClose();
   };
   child.on('error',()=>{if(this.personalResumePending)pending();else end('대화 프로세스 오류',true);});
   if(child.stdin instanceof EventEmitter)child.stdin.on('error',()=>{if(this.personalResumePending)pending();else end('대화 입력 연결 종료',true);});
   child.on('exit',(code:number|null)=>{
    if(generation!==this.generation)return;
    this.personalProcessExited=true;
    if(this.personalResumePending)pending();else end(`프로세스 종료 · 코드 ${typeof code==='number'?code:'없음'}`);
   });
   child.once('close',(code:number|null)=>{
    if(generation===this.generation&&this.personalResumePending){
     this.finishPersonalResume(code===1&&this.personalStderr.includes('No conversation found with session ID')?'SESSION_NOT_FOUND':'RESUME_FAILED');
    }else if(generation===this.generation)end(`프로세스 종료 · 코드 ${typeof code==='number'?code:'없음'}`);
    this.processEnded();
   });
   return;
  }
  if(options.personal&&child instanceof ChildProcess)child.once('close',()=>this.processEnded());
  child.on('error',()=>end(this.phase==='none'?'대화 프로세스 오류':'세션 교체 프로세스 오류',true));
  child.stdin instanceof EventEmitter&&child.stdin.on('error',()=>end('대화 입력 연결 종료',true));
  child.on('exit',(code:number|null)=>end(this.phase==='none'?`프로세스 종료 · 코드 ${typeof code==='number'?code:'없음'}`:'세션 교체 중 프로세스 종료'));
 }
 snapshot():ChatSnapshot{return{items:structuredClone(this.items),state:this.state,resumed:this.options.resume===true,reason:this.reason,...(this.failure?{failure:this.failure}:{})};}
 private add(item:ChatItem){
  if(this.options.personal){
   if('text' in item)item={...item,text:item.text.slice(0,4096)};
   if(item.role==='tool')item={...item,name:item.name.slice(0,100)};
  }
  this.items.push(item);
  if(this.items.length>500)this.items.shift();
  if(this.options.personal)while(Buffer.byteLength(JSON.stringify(this.items))>32768)this.items.shift();
  this.events.emit('item',item);
 }
 private change(state:ChatSnapshot['state']){this.state=state;this.events.emit('state',{state,reason:this.reason});}
 private closeTokenProcess(){
  const key=this.tokenProcessKey;
  this.tokenProcessKey=undefined;
  if(key)this.options.tokenTotals?.close(key);
 }
 private exited(reason:string){if(this.state==='exited')return;this.clearResumeTimer();this.closeTokenProcess();this.clearNotices();this.pendingSends.length=0;this.restartInterrupted=undefined;this.resetUsage();this.blocked=true;this.phase='none';this.pendingRotation=false;this.shellTools.clear();this.generation++;this.reason=redactTerminal(reason).slice(0,200);this.buffer='';this.change('exited');}
 send(text:string,key:string){
  if(typeof text!=='string'||!text.trim()||Buffer.byteLength(text,'utf8')>32768||typeof key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(key))throw Error('메시지(32KB 이하)와 중복 방지 키를 확인해 주세요.');
  const hash=createHash('sha256').update(text).digest('hex'),prior=this.sent.get(key);
  if(prior){if(prior!==hash)throw Error('이미 사용한 메시지 키예요.');return;}
  if(this.phase==='restarting')throw Error('세션 다시 시작 중이에요');
  if(this.phase!=='none')throw Error('세션 교체 중이에요.');
  if(this.state==='busy')throw Error('응답 중이에요');if(this.state==='exited')throw Error('종료된 대화예요.');
  const pending=this.pendingSends.find(message=>message.key===key);
  if(pending&&pending.hash!==hash)throw Error('이미 사용한 메시지 키예요.');
  if(!pending&&this.sent.size+this.pendingSends.length>=10000)throw Error('전송 기록 한도에 도달했어요.');
  if(this.processStopped){
   if(!this.canRestart())throw Error('이 대화를 다시 시작할 수 없어요.');
   if(!pending){
    if(this.pendingSends.length>=20)throw Error('다시 시작을 기다리는 메시지가 너무 많아요.');
    this.pendingSends.push({text,key,hash});
   }
   void this.restart(true);return;
  }
  if(pending)return;
  this.sendUser(text,key,hash);
 }
 private sendUser(text:string,key:string,hash:string){
  const generation=this.generation;
  // Record before writing: an uncertain write must never be retried automatically.
  this.sent.set(key,hash);this.pendingRotation=false;this.shellTools.clear();this.reason='';this.failure=undefined;this.change('busy');this.add({role:'user',text:redactTerminal(text)});
  if(generation===this.generation)this.blocked=false;
  try{
   this.child.stdin.write(JSON.stringify({type:'user',message:{role:'user',content:text}})+'\n');
   if(this.options.personal&&!this.sessionNotified&&generation===this.generation&&!this.personalClosing){this.sessionNotified=true;this.events.emit('session-id',this.currentSessionId);}
  }catch{
   if(this.personalResumePending)this.waitPersonalClose();else{this.exited('대화 입력 연결 종료');this.kill();}
   throw Error('전송 여부를 확인할 수 없어요.');
  }
 }
 private kill(){
  try{this.child.kill();}catch{}
  if(this.options.personal&&!(this.child instanceof ChildProcess)&&(!this.personalResumePending||this.exitedState))this.processEnded();
 }
 stop(){if(this.state==='exited')return;this.failure=undefined;this.personalStderr='';this.exited('사용자가 중지했어요');if(!this.processStopped)this.kill();}
 notice(text:string){
  if(this.state==='exited'||this.sentNotices.has(text)||this.notices.some(notice=>notice.text===text))return;
  this.notices.push({text});if(this.notices.length>20)this.notices.shift();
  if(this.processStopped){
   if(this.phase==='none')this.resumeForNotice();
   return;
  }
  this.flushNotice();
 }
 private canRestart(){const rotation=this.options.rotation;return (rotation?.canRestart??rotation?.enabled)?.()??false;}
 private resumeForNotice(){
  if(this.state==='exited'||this.phase!=='none'||!this.notices.length)return;
  if(this.options.rotation?.enabled()&&this.canRestart()){void this.restart(false);return;}
  this.reason=`자동 세션 교체 꺼짐 · 알림 ${this.notices.length}건 보관 · 보내기로 다시 시작`;
  this.showStoredNotices();this.change(this.state);
 }
 private showStoredNotices(){
  for(const notice of this.notices){
   if(notice.shown)continue;
   notice.shown=true;this.add({role:'system-note',text:redactTerminal(notice.text)});
  }
 }
 private clearNotices(){this.notices.length=0;this.sentNotices.clear();}
 private flushNotice(){
  if(this.state!=='idle'||this.phase!=='none'||this.processStopped||this.pendingRotation)return;
  const pending=this.pendingSends.shift();
  if(pending){try{this.sendUser(pending.text,pending.key,pending.hash);}catch{/* sendUser already reports the failure. */}return;}
  const notice=this.notices.shift();if(!notice)return;
  this.sentNotices.add(notice.text);
  try{this.autoSend(notice.text,!notice.shown);}catch{this.exited('대화 입력 연결 종료');try{this.child.kill();}catch{}}
 }
 private autoSend(text:string,show=true){
  this.shellTools.clear();this.pendingRotation=false;this.change('busy');if(show)this.add({role:'system-note',text});
  this.child.stdin.write(JSON.stringify({type:'user',message:{role:'user',content:text}})+'\n');
 }
 private stopRotation(reason:string){this.blocked=true;this.phase='none';this.shellTools.clear();this.pendingRotation=false;this.reason=reason;this.change(this.state);this.flushNotice();}
 private async prepareRotation(){
  const generation=this.generation;
  try{
   // Capture the finished queue item before the fixed instruction advances it.
   if(this.previousNext===null)this.firstCompleted=nextHandoffItem(await(this.options.rotation!.readHandoff?.()??readHandoff(this.options.cwd)))??'';
   if(generation!==this.generation||this.state==='exited')return;
   if(!this.options.rotation!.enabled()){this.stopRotation('자동 세션 교체 꺼짐');return;}
   this.phase='handoff';this.autoSend(rotationInstruction);
  }catch(e){
   if(generation!==this.generation)return;
   if(this.phase==='handoff'){this.exited('세션 교체 입력 실패');try{this.child.kill();}catch{}}
   else this.stopRotation(e instanceof Error&&e.message==='HANDOFF 크기 제한 초과'?e.message:'HANDOFF 읽기 실패');
  }
 }
 private async killForRotation(){
  this.resetUsage();
  const child=this.child;this.generation++;this.processStopped=true;
  await new Promise<void>((resolve,reject)=>{
   const done=()=>{clearTimeout(timer);child.off('exit',done);this.closeTokenProcess();resolve();};
   const timer=setTimeout(()=>{child.off('exit',done);reject(Error('세션 교체 종료 실패'));},5000);
   child.once('exit',done);
   try{if(!child.kill()){clearTimeout(timer);child.off('exit',done);reject(Error('세션 교체 종료 실패'));}}
   catch{clearTimeout(timer);child.off('exit',done);reject(Error('세션 교체 종료 실패'));}
  });
 }
 private startNewSession():ChatSession{
  const oldId=this.currentSessionId,newId=randomUUID();
  this.startProcess(newId);
  return {claudeSessionId:newId,previousClaudeSessionIds:[...(this.options.desk.previousClaudeSessionIds??[]),oldId].slice(-10)};
 }
 private async restart(manual:boolean){
  const rotation=this.options.rotation!;
  const allowed=()=>this.canRestart()&&(manual||rotation.enabled());
  const previousId=this.currentSessionId;
  this.phase='restarting';
  // Let the stopped event finish disposing the old process's approval connection.
  await Promise.resolve();
  for(let attempt=0;attempt<2&&this.phase==='restarting'&&allowed();attempt++){
   let interrupted=false;
   const active=()=>this.phase==='restarting'&&!interrupted&&allowed();
   try{
    if(rotation.prepareRestart)this.options.settings=await rotation.prepareRestart(active);
    if(!active())throw Error();
    this.restartInterrupted=()=>{interrupted=true;this.generation++;this.processStopped=true;};
    const session=this.startNewSession();
    if(this.child instanceof ChildProcess)await once(this.child,'spawn');
    if(!active())throw Error();
    await rotation.persist(session,active,false);
    if(!active())throw Error();
    Object.assign(this.options.desk,session);
   }catch{
    if(this.phase!=='restarting')return;
    this.restartInterrupted=undefined;
    this.generation++;this.closeTokenProcess();this.resetUsage();this.currentSessionId=previousId;
    if(!this.processStopped)try{this.child.kill();}catch{}
    this.processStopped=true;
    this.events.emit('process-restart-failed');
    continue;
   }
   this.restartInterrupted=undefined;
   this.reason='';this.blocked=false;
   this.phase='none';
   this.events.emit('process-resumed');
   this.flushNotice();return;
  }
  if(this.phase!=='restarting')return;
  this.phase='none';this.blocked=true;
  this.reason='대화 다시 시작 실패 · 다음 알림이나 보내기 때 다시 시도';
  if(!rotation.enabled())this.showStoredNotices();
  this.add({role:'system-note',text:this.reason});this.change('idle');
 }
 private async rotate(){
  const rotation=this.options.rotation!,generation=this.generation;
  const active=()=>generation===this.generation&&this.phase==='reading'&&this.state!=='exited';
  try{
   const next=nextHandoffItem(await(rotation.readHandoff?.()??readHandoff(this.options.cwd)));
   if(!active())return;
   if(!rotation.enabled()){this.stopRotation('자동 세션 교체 꺼짐');return;}
   if(next===null){this.stopRotation('다음 할 일 표시 없음');return;}
   if(next==='없음'){
    let pending:boolean;
    try{pending=await rotation.pendingDecisions?.()??false;}
    catch{if(active())this.stopRotation('선택·승인 대기 확인 실패 · 정지하지 않음');return;}
    if(!active())return;
    if(!rotation.enabled()){this.stopRotation('자동 세션 교체 꺼짐');return;}
    if(pending){this.stopRotation('선택·승인 대기 · 팝업 결과를 기다려요');return;}
    this.sentNotices.clear();this.phase='starting';const stopping=this.generation+1;await this.killForRotation();
    if(stopping!==this.generation||this.state==='exited')return;
    this.stopRotation('다음 할 일 없음 · 대기');this.events.emit('process-stopped');this.resumeForNotice();return;
   }
   if(next===this.previousNext){this.stopRotation('대기열 갱신 없음');return;}
   await rotation.reserve();if(!active())return;
   const modelContext=this.modelContext;
   if(modelContext&&this.options.modelSettings?.reload){
    let policy=modelContext.policy;
    try{policy=await this.options.modelSettings.reload();}catch{}
    if(!active())return;
    modelContext.policy=policy;
   }
   if(!rotation.enabled()){this.stopRotation('자동 세션 교체 꺼짐');return;}
   this.clearNotices();this.phase='starting';const stopping=this.generation+1;await this.killForRotation();
   if(stopping!==this.generation)return;
   if(modelContext)Object.assign(modelContext,workTypeOf(next));
   const session=this.startNewSession();
   const started=this.generation;await rotation.persist(session,undefined,true);
   if(this.generation!==started)return;
   Object.assign(this.options.desk,session);
   let detail:ReturnType<typeof queueItemDetail>=null;
   try{detail=queueItemDetail(await(rotation.readQueueDetails?.()??readQueueDetails(this.options.cwd)),next);}catch{}
   if(this.generation!==started)return;
   let lanes='';
   if(this.supervisorDir)try{
    const folder=await this.supervisorDir();
    if(folder)lanes=redactTerminal(await readRotationLanes(folder));
   }catch{}
   if(this.generation!==started)return;
   this.rotationNumber++;this.add({role:'rotation',number:this.rotationNumber,completed:redactTerminal(this.previousNext??this.firstCompleted).slice(0,120)});
   this.previousNext=next;this.reason='';this.autoSend(rotationFirstMessage(this.rotationNumber,next,detail,lanes));this.phase='none';
  }catch(e){
   if(this.state==='exited')return;
   const reason=e instanceof Error&&['HANDOFF 크기 제한 초과','자동 세션 교체 꺼짐'].includes(e.message)?e.message:this.phase==='starting'?'세션 교체 시작 실패':'HANDOFF 읽기 또는 교체 저장 실패';
   if(this.phase==='starting'){this.exited(reason);try{this.child.kill();}catch{}}
   else this.stopRotation(reason);
  }
 }
 private read(chunk:string){
  if(this.state==='exited')return;
  let offset=0;
  while(offset<chunk.length){
   const end=chunk.indexOf('\n',offset),part=chunk.slice(offset,end===-1?undefined:end);
   if(!this.droppingLine){
    this.bufferBytes+=Buffer.byteLength(part,'utf8');
    if(this.bufferBytes>1024*1024){this.buffer='';this.bufferBytes=0;this.droppingLine=true;}
    else this.buffer+=part;
   }
   if(end===-1)break;
   if(!this.droppingLine)try{this.parse(JSON.parse(this.buffer));}catch(e){this.options.errorLog?.('header-chat.stdout-parse',errorClass(e));}
   this.buffer='';this.bufferBytes=0;this.droppingLine=false;offset=end+1;
  }
 }
 private resetUsage(){
  this.pendingUsage=undefined;this.usageToolNames.clear();this.usageTools.clear();this.usageCalls=0;this.usageFirst=true;
  this.sessionCalls=0;this.sessionContextTokens=0;this.sessionLimitNotified=false;
 }
 private appendUsage(fields:Record<string,unknown>){
  const file=this.options.usageFile;if(!file||this.usageFull)return;
  const line=JSON.stringify({at:new Date().toISOString(),...fields})+'\n';
  this.usageWrites=this.usageWrites.then(async()=>{
   if(this.usageFull)return;
   await mkdir(dirname(file),{recursive:true});
   let size=0;try{size=(await stat(file)).size;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
   if(size>=20*1024*1024){this.usageFull=true;return;}
   await appendFile(file,line,'utf8');
  }).catch(e=>{this.options.errorLog?.('header-chat.usage-write',errorClass(e));});
 }
 private flushUsage(){
  if(!this.pendingUsage)return;
  const {id:_,...usage}=this.pendingUsage;
  this.appendUsage({kind:'call',session:this.usageSession,sessionId:this.currentSessionId,first:this.usageFirst,...usage});
  this.pendingUsage=undefined;this.usageFirst=false;this.usageCalls++;this.sessionCalls++;
 }
 private parseUsage(value:any){
  const {usageFile,rotation}=this.options;
  if(!usageFile&&!rotation)return;
  const message=value?.message;
  if(value?.type==='assistant'){
   if(typeof message?.id==='string'){
    if(this.pendingUsage&&this.pendingUsage.id!==message.id)this.flushUsage();
    if(message.usage&&typeof message.usage==='object'){
     const count=(key:string)=>typeof message.usage[key]==='number'&&Number.isFinite(message.usage[key])?message.usage[key]:0;
     this.pendingUsage={id:message.id,input:count('input_tokens'),cacheCreation:count('cache_creation_input_tokens'),cacheRead:count('cache_read_input_tokens'),output:count('output_tokens')};
    }
   }
   if(usageFile&&Array.isArray(message?.content))for(const block of message.content){
    if(block?.type==='tool_use'&&typeof block.id==='string'&&typeof block.name==='string')this.usageToolNames.set(block.id,/^[A-Za-z0-9_.:-]{1,100}$/.test(block.name)?block.name:'other');
   }
  }
  if(usageFile&&value?.type==='user'&&Array.isArray(message?.content))for(const block of message.content){
   if(block?.type!=='tool_result')continue;
   const name=this.usageToolNames.get(block.tool_use_id)??'unknown',total=this.usageTools.get(name)??{count:0,bytes:0};
   total.count++;total.bytes+=Buffer.byteLength(JSON.stringify(block.content??''),'utf8');this.usageTools.set(name,total);
  }
  if(value?.type==='result'){
   this.flushUsage();this.appendUsage({kind:'turn',session:this.usageSession,sessionId:this.currentSessionId,calls:this.usageCalls,isError:value.is_error===true,tools:Object.fromEntries(this.usageTools)});
   this.usageCalls=0;this.usageTools.clear();
  }
 }
 private parse(value:any){
  if(this.personalClosing)return;
  if(this.personalResumePending&&value?.type==='result'){
   if(value.is_error===true){this.waitPersonalClose();return;}
   this.clearResumeTimer();this.personalResumePending=false;this.personalStderr='';
  }
  if(value?.type==='system'&&value.subtype==='init'&&typeof value.model==='string'&&validateModelId('claude',value.model).ok&&this.lastLaunch&&this.lastLaunch.observedModel!==value.model){
   this.lastLaunch.observedModel=value.model;
   this.change(this.state);
  }
  this.parseUsage(value);
  const rotation=this.options.rotation;
  const detect=!!rotation&&rotation.enabled()&&!this.blocked&&this.phase==='none';
  if(detect&&value?.type==='user'&&Array.isArray(value.message?.content))for(const block of value.message.content){
   if(block?.type==='tool_result'&&typeof block.tool_use_id==='string'&&this.shellTools.delete(block.tool_use_id)&&block.is_error!==true)this.pendingRotation=true;
  }
  if(value?.type==='assistant'&&Array.isArray(value.message?.content))for(const block of value.message.content){
   if(block?.type==='text'&&typeof block.text==='string')this.add({role:'assistant',text:redactTerminal(block.text)});
   if(block?.type==='tool_use'&&typeof block.name==='string'){
    if(detect&&/^(?:Bash|PowerShell|powershell)$/i.test(block.name)&&typeof block.id==='string'&&typeof block.input?.command==='string'&&block.input.command.includes('npm run handoff:rotate'))this.shellTools.add(block.id);
    this.add({role:'tool',name:redactTerminal(block.name),summary:this.options.personal?'':(JSON.stringify(block.input??{},(_key,v)=>typeof v==='string'?redactTerminal(v):v)??'{}').slice(0,200)});
   }
  }
  if(value?.type==='result'){
   const {tokenTotals}=this.options;
   const processKey=this.tokenProcessKey,modelUsage=value.modelUsage;
   if(tokenTotals&&processKey&&modelUsage&&typeof modelUsage==='object'&&!Array.isArray(modelUsage)){
    for(const [model,usage] of Object.entries<Record<string,unknown>|null>(modelUsage)){
     tokenTotals.record('header-chat',processKey,model,{
      input:usage?.inputTokens,output:usage?.outputTokens,
      cacheRead:usage?.cacheReadInputTokens,cacheCreation:usage?.cacheCreationInputTokens,
     });
    }
   }
   const iterations=value.usage?.iterations;const usage=Array.isArray(iterations)&&iterations.length?iterations.at(-1):value.usage;
   const count=(key:string)=>typeof usage?.[key]==='number'&&Number.isFinite(usage[key])?usage[key]:0;
   const contextTokens=count('input_tokens')+count('cache_read_input_tokens')+count('cache_creation_input_tokens');
   this.sessionContextTokens=Math.max(this.sessionContextTokens,contextTokens);
   const model=value.modelUsage&&typeof value.modelUsage==='object'?Object.values(value.modelUsage)[0] as any:undefined;
   this.add({role:'result',contextTokens,contextWindow:typeof model?.contextWindow==='number'&&Number.isFinite(model.contextWindow)&&model.contextWindow>0?model.contextWindow:null,isError:value.is_error===true});this.change('idle');
   this.shellTools.clear();
   if(this.phase==='handoff'){
    if(value.is_error===true){this.stopRotation('세션 교체 지시 실패');return;}
    this.phase='reading';void this.rotate();
   }else if(this.phase==='none'&&rotation?.enabled()&&!this.blocked){
    if(this.pendingRotation){
     this.pendingRotation=false;this.phase='preparing';void this.prepareRotation();
    }else if(!this.sessionLimitNotified&&(this.sessionCalls>=this.limitCalls||this.sessionContextTokens>=this.limitContext)){
     const {sessionCalls:calls,sessionContextTokens:contextTokens,limitCalls,limitContext}=this;
     this.sessionLimitNotified=true;
     this.appendUsage({kind:'session-limit',session:this.usageSession,sessionId:this.currentSessionId,calls,contextTokens,limitCalls,limitContext});
     this.notice(`[세션 상한] 이번 세션 호출 ${calls}회 · 대화 약 ${Math.round(contextTokens/1000)}K(상한 ${limitCalls}회/${limitContext/1000}K). 지금 과제를 승인·커밋까지 마친 뒤, 남은 과제는 대기열에 두고 HANDOFF 맨 위 '- 다음 할 일:'을 갱신하고 \`npm run handoff:rotate\`를 실행하세요. 과제 중간이면 그 과제만 마치세요.`);
    }
   }
   this.pendingRotation=false;
   this.flushNotice();
  }
 }
}
