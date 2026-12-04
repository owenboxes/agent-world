import {mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {ConversationStore,ConversationStoreError,type ConversationStoreCode,type LegacyHeader,type RenameOptions,type ConversationEdit,type ConversationCheck} from './conversation-store.js';
import {isConversationUUID,type Conversation} from '../shared/conversations.js';
import {normalizeProjectRoot,type Desk,type Project,type ProviderId} from '../shared/workplace.js';
import type {HeaderChat} from './header-chat.js';
import type {ErrorLog} from './crash-log.js';

export interface HeaderConnection {projectId:string|null;deskId:number;cwd:string;sessionId:string;autoStarted:boolean|null}
export interface PersonalConnection {deskId:number;provider:ProviderId;cwd:string;sessionId:string}
type NoteChat=Pick<HeaderChat,'note'|'exitedState'>;
type PersonalRequest=PersonalConnection&{personal:true;chat:NoteChat;createdId?:string};
type Request=HeaderConnection|PersonalRequest;
interface Options {readOnly:()=>boolean;errorLog?:ErrorLog;store?:ConversationStore;mkdir?:typeof mkdir;onChange?:()=>void}
type Note={deskId:number|null;text:string};
const failureText='대화 연결을 저장하지 못했어요. 교체와 대화는 계속되지만 이 세션이 지난 대화 목록에 없을 수 있어요.';
const readOnlyText='대화 연결 파일을 안전하게 저장할 수 없어 이번 실행에서는 기록을 멈췄어요. 교체와 대화는 계속되지만 이 세션이 지난 대화 목록에 없을 수 있어요. 앱을 다시 켜야 저장 상태를 다시 확인해요.';
const personalFailureText='대화 연결을 저장하지 못했어요. 대화는 계속되지만 앱을 다시 켜면 이어갈 수 없을 수 있어요.';

/** Serial metadata writes never participate in CLI launch or rotation completion. */
export class HeaderConversations {
 private readonly store:ConversationStore;
 private opening?:Promise<void>;
 private running?:Promise<void>;
 private renames=new Set<Promise<unknown>>();
 private paused=0;
 private failedWrites=new WeakSet<Request>();
 private pending:Request[]=[];
 private touches=new Map<string,{provider:ProviderId;sessionId:string}>();
 private touchFailures=new Set<ConversationStoreCode>();
 private legacy:LegacyHeader[]=[];
 private disabled=false;
 private ready=false;
 private closed=false;
 private wake=0;
 private notes:Note[]=[];
 private chats=new Map<number,HeaderChat>();
 private failures=new Set<string>();
 private limits=new Set<string>();
 private globals=new Set<string>();
 private personalChats=new Set<NoteChat>();
 private personalFailures=new WeakSet<NoteChat>();
 constructor(private readonly file:string,private readonly options:Options){this.store=options.store??new ConversationStore(file);}
 open(desks:Desk[],projects:Project[]):Promise<void>{
  if(!this.opening){
   // Capture before any asynchronous reads or subsequent workplace edits.
   const rows=structuredClone(desks),registered=structuredClone(projects);
   this.opening=this.initialize(rows,registered).catch(error=>{this.disable(this.code(error));});
  }
  return this.opening;
 }
 private async initialize(desks:Desk[],projects:Project[]){
  if(this.options.readOnly()){await this.store.open();if(this.store.size)this.changed();this.disable('READ_ONLY');return;}
  for(const desk of desks){
   if(!desk.header||desk.provider!=='claude-code')continue;
   const cwd=normalizeProjectRoot(desk.projectCwd)!==null?desk.projectCwd:projects.find(p=>p.id===desk.projectId)?.rootCwd;
   if(normalizeProjectRoot(cwd)===null){this.report(desk.id,'INVALID');continue;}
   const previousIds=[...(desk.previousClaudeSessionIds??[])],currentId=desk.claudeSessionId??null;
   if(![...previousIds,currentId].some(isConversationUUID))continue;
   this.legacy.push({projectId:desk.projectId??null,deskId:desk.id,cwd:cwd!,previousIds,currentId});
  }
  await this.store.open();
  if(this.store.size)this.changed();
  if(this.store.status.readOnly){this.disable(this.store.status.reason??'READ_ONLY');return;}
  this.ready=true;
  this.kick();
 }
 attach(deskId:number,chat:HeaderChat){this.chats.set(deskId,chat);this.flushNotes();}
 attachPersonal(chat:NoteChat){
  this.personalChats.add(chat);
  if(this.disabled||this.options.readOnly())this.reportPersonal(chat,'READ_ONLY');
 }
 private reportPersonal(chat:NoteChat,code:ConversationStoreCode){
  if(this.personalFailures.has(chat))return;this.personalFailures.add(chat);this.log(code);
  if(!chat.exitedState)chat.note((code==='CONVERSATION_LIMIT'?'저장된 대화가 가득 찼어요. ':'')+personalFailureText);
 }
 /** Only a healthy opened store with completed migration may supply resume targets. */
 personal(id:string):Conversation{
  if(!this.ready||this.disabled||this.legacy.length||this.options.readOnly()||this.store.status.readOnly)throw Error('저장된 대화를 확인할 수 없어요.');
  const row=this.store.conversation(id);
  if(!row)throw Error('저장된 대화를 확인할 수 없어요.');
  return row;
 }
 headerId(desk:Desk){
  return desk.provider==='claude-code'&&desk.header?this.store.headerId({projectId:desk.projectId??null,deskId:desk.id,cwd:desk.projectCwd??'',sessionId:desk.claudeSessionId}):undefined;
 }
 personalId(provider:ProviderId,sessionId:string){return this.store.sessionConversationId(provider,sessionId,true,'personal');}
 personalDeskId(id:string){return this.store.personalDeskId(id);}
 conversation(id:string){return this.store.conversation(id);}
 projectHeaderId(projectId:string){return this.store.headerId({projectId,deskId:null,cwd:''});}
 get readOnly(){return this.closed||!this.ready||this.disabled||this.legacy.length>0||this.options.readOnly()||this.store.status.readOnly;}
 private changed(){if(!this.closed)try{this.options.onChange?.();}catch{}}
 saved(){
  const value=this.store.snapshot();
  return{revision:value.revision,conversations:value.conversations,
   readOnly:!this.ready||this.disabled||this.legacy.length>0||this.options.readOnly()||this.store.status.readOnly};
 }
 rename(id:string,customName:string|null,options:RenameOptions={}):Promise<Conversation>{
  if(this.readOnly)return Promise.reject(new ConversationStoreError('READ_ONLY'));
  const settings={...options};
  return this.serial(()=>this.store.rename(id,customName,settings));
 }
 edit(id:string,edit:ConversationEdit,check:ConversationCheck):Promise<Conversation|undefined>{
  if(this.readOnly)return Promise.reject(new ConversationStoreError('READ_ONLY'));
  const captured=structuredClone(edit);
  return this.serial(async()=>{
   const validate:ConversationCheck=row=>{
    if(this.readOnly)throw new ConversationStoreError('READ_ONLY');
    check(row);
    if(this.pending.length)throw new ConversationStoreError(this.pending.some(r=>this.failedWrites.has(r))?'WRITE_FAILED':'CONVERSATION_BUSY');
   };
   if(captured.action==='delete'){await this.store.removeConversation(id,{},validate);return;}
   if(captured.action==='session'){
    await this.store.removeSession(id,captured.session,{},validate);return this.store.conversation(id)!;
   }
   return this.store.rebind(id,captured.deskId===undefined?{projectId:captured.projectId}:{deskId:captured.deskId},{},validate);
  },true);
 }
 private serial<T>(operation:()=>Promise<T>,retry=false):Promise<T>{
  // Pause only between whole writes, including create+append and all header steps.
  this.paused++;
  const batch=new Set(this.pending),wake=this.wake;
  const previous=[...this.renames];
  const request=(async()=>{
   await Promise.allSettled(previous);
   await this.running;
   try{
    if(this.readOnly)throw new ConversationStoreError('READ_ONLY');
    const retried=new Set(this.pending.filter(r=>this.failedWrites.has(r)));
    if(retry||!this.pending.some(r=>batch.has(r)&&this.failedWrites.has(r)))await this.drain(batch);
    const remaining=this.pending.find(r=>batch.has(r));
    if(retry&&remaining&&this.failedWrites.has(remaining)&&!retried.has(remaining))await this.drain(batch);
    if(this.readOnly)throw new ConversationStoreError('READ_ONLY');
    if(retry&&this.pending.some(r=>this.failedWrites.has(r)))throw new ConversationStoreError('WRITE_FAILED');
    const revision=this.store.revision,result=await operation();
    if(this.store.revision!==revision)this.changed();return result;
   }
   catch(error){
    const code=this.code(error);
    if(this.store.status.readOnly||code==='READ_ONLY'&&!this.closed||code==='EXTERNAL_CHANGE')this.disable(code);
    throw error;
   }finally{
    this.paused--;
    if(!this.paused&&(this.pending.length&&(!this.failedWrites.has(this.pending[0])||this.wake!==wake&&this.pending.some(r=>!batch.has(r)))||!this.pending.length&&this.touches.size))this.kick();
   }
  })();
  this.renames.add(request);
  void request.then(()=>this.renames.delete(request),()=>this.renames.delete(request));
  return request;
 }
 recordPersonal(connection:PersonalConnection,chat:NoteChat){
  if(this.closed)return;
  if(this.disabled||this.options.readOnly()){this.reportPersonal(chat,'READ_ONLY');return;}
  this.enqueue({...connection,personal:true,chat});
 }
 private flushNotes(){
  this.notes=this.notes.filter(note=>{
   const chat=note.deskId===null?[...this.chats.values()].find(c=>!c.exitedState):this.chats.get(note.deskId);
   if(!chat||chat.exitedState)return true;
   try{chat.note(note.text);return false;}catch{return true;}
  });
 }
 private notify(deskId:number|null,text:string){
  this.notes.push({deskId,text});if(this.notes.length>50)this.notes.shift();this.flushNotes();
 }
 private log(code:ConversationStoreCode){try{this.options.errorLog?.('header-conversations.store',code);}catch{}}
 private report(deskId:number|null,code:ConversationStoreCode){
  const key=`${deskId}:${code}`;if(this.failures.has(key))return;this.failures.add(key);
  this.log(code);this.notify(deskId,failureText);
 }
 private global(kind:string,text:string){if(this.globals.has(kind))return;this.globals.add(kind);this.notify(null,text);}
 private disable(code:ConversationStoreCode){
  for(const chat of this.personalChats)this.reportPersonal(chat,code);
  for(const request of this.pending)if('personal' in request)this.reportPersonal(request.chat,code);
  this.disabled=true;this.pending=[];this.legacy=[];this.touches.clear();this.log(code);this.global('read-only',readOnlyText);
 }
 private code(error:unknown):ConversationStoreCode{return error instanceof ConversationStoreError?error.code:'WRITE_FAILED';}
 record(connection:HeaderConnection){
  if(this.closed||this.disabled)return;
  if(this.options.readOnly()){this.disable('READ_ONLY');return;}
  this.enqueue({...connection});
 }
 touch(provider:ProviderId,sessionId:string){
  if(this.closed||this.disabled||this.options.readOnly()||this.store.status.readOnly)return;
  if(!isConversationUUID(sessionId))return;
  const id=sessionId.toLowerCase(),key=provider+':'+id;
  if(!this.touches.has(key))this.touches.set(key,{provider,sessionId:id});
  if(this.touches.size>1000)this.touches.delete(this.touches.keys().next().value!);
  this.wake++;this.kick();
 }
 private enqueue(request:Request){
  this.pending.push(request);this.wake++;
  if(this.pending.length>1000){
   const dropped=this.pending.shift()!;
   if('personal' in dropped)this.reportPersonal(dropped.chat,'WRITE_FAILED');
   else this.global('overflow','저장을 기다리는 대화 연결이 너무 많아 가장 오래된 요청부터 제외했어요. '+failureText);
  }
  this.kick();
 }
 private kick(){
  if(this.running||this.disabled||this.paused)return;
  const run=this.drain().catch(error=>{this.disable(this.code(error));});
  this.running=run;
  void run.then(()=>{
   if(this.running===run)this.running=undefined;
   if(!this.closed&&!this.pending.length&&!this.legacy.length&&this.touches.size)this.kick();
  });
 }
 private async drain(batch?:Set<Request>){
  // Opening owns store readiness; requests may arrive while it is still reading.
  if(this.opening)await this.opening;
  while(!this.disabled&&(this.legacy.length||this.pending.length||this.touches.size)){
   if(batch?!this.pending.some(r=>batch.has(r)):this.paused>0)return;
   if(this.options.readOnly()){this.disable('READ_ONLY');return;}
   if(!this.legacy.length&&!this.pending.length){
    if(this.closed){this.touches.clear();return;}
    const [key,request]=this.touches.entries().next().value!;
    this.touches.delete(key);
    try{
     const id=this.store.sessionConversationId(request.provider,request.sessionId);
     if(id&&!this.closed&&!this.disabled&&!this.options.readOnly()&&!this.store.status.readOnly)await this.store.touch(id);
    }catch(error){
     const code=this.code(error);
     if(this.store.status.readOnly||code==='READ_ONLY'||code==='EXTERNAL_CHANGE'){this.disable(code);return;}
     if(!this.touchFailures.has(code)){this.touchFailures.add(code);this.log(code);}
    }
    continue;
   }
   const wake=this.wake,request=(batch?this.pending.find(r=>batch.has(r)):this.pending[0])!,importing=this.legacy.length>0;
   const revision=this.store.revision;
   try{
    await (this.options.mkdir??mkdir)(dirname(this.file),{recursive:true});
    if(this.options.readOnly()){this.disable('READ_ONLY');return;}
    if(importing){
     const result=await this.store.importHeaders(this.legacy);
     this.legacy=[];
     if(result.skipped||result.conflicts.length)this.global('import-counts',`이전 대화 연결 중 제외 ${result.skipped}개, 충돌 ${result.conflicts.length}개가 있어요.`);
    }else{
     if('personal' in request)await this.writePersonal(request);else await this.write(request);
     for(const key of this.failures)if(key.startsWith(`${request.deskId}:`))this.failures.delete(key);
     this.remove(request);
     this.failedWrites.delete(request);
    }
    if(this.store.revision!==revision)this.changed();
   }catch(error){
    const code=this.code(error);
    if(this.store.status.readOnly||code==='READ_ONLY'||code==='EXTERNAL_CHANGE'){this.disable(code);return;}
    if(importing){this.report(null,code);for(const pending of this.pending)if('personal' in pending)this.reportPersonal(pending.chat,code);}
    else if('personal' in request)this.reportPersonal(request.chat,code);
    else this.report(request.deskId,code);
    if(code==='WRITE_FAILED'){
     if(!importing)this.failedWrites.add(request);
     if(!batch&&this.wake!==wake)continue;
     for(const pending of this.pending)if('personal' in pending)this.reportPersonal(pending.chat,code);
     return;
    }
    if(importing){this.disable(code);return;}
    this.remove(request);
   }
  }
 }
 private remove(request:Request){const index=this.pending.indexOf(request);if(index!==-1)this.pending.splice(index,1);}
 private async writePersonal(request:PersonalRequest){
  if(!isConversationUUID(request.sessionId)||normalizeProjectRoot(request.cwd)===null)throw new ConversationStoreError('INVALID');
  const sessionId=request.sessionId.toLowerCase(),rows=this.store.snapshot().conversations;
  if(rows.some(c=>c.id!==request.createdId&&c.sessions.some(s=>s.provider===request.provider&&s.id===sessionId)))throw new ConversationStoreError('DUPLICATE_SESSION');
  if(!request.createdId){
   const row=await this.store.create({kind:'personal',projectId:null,deskId:request.deskId,provider:request.provider,cwd:request.cwd});
   request.createdId=row.id;
  }
  let previousCode:ConversationStoreCode|undefined;
  for(let attempt=0;attempt<2;attempt++)try{
   if(this.options.readOnly())throw new ConversationStoreError('READ_ONLY');
   await this.store.appendSession(request.createdId,{provider:request.provider,id:sessionId,autoStarted:false},{expectedCurrentId:null});return;
  }catch(error){
   const code=this.code(error);
   if(code==='WRITE_FAILED'||code==='READ_ONLY'||code==='EXTERNAL_CHANGE')throw error;
   if(attempt===0){previousCode=code;continue;}
   if(previousCode===code){
    // Only this request's empty row is eligible for rollback.
    const snapshot=this.store.snapshot(),own=snapshot.conversations.find(c=>c.id===request.createdId);
    if(own&&!own.sessions.length&&!this.options.readOnly()&&!this.store.status.readOnly)await this.store.removeConversation(own.id,{expectedRevision:snapshot.revision});
   }
   throw error;
  }
 }
 private async write(request:HeaderConnection){
  if(!isConversationUUID(request.sessionId)||normalizeProjectRoot(request.cwd)===null)throw new ConversationStoreError('INVALID');
  const sessionId=request.sessionId.toLowerCase();
  for(let attempt=0;attempt<2;attempt++){
   const selected=this.store.headerId({...request,sessionId});
   let row=selected?this.store.conversation(selected):undefined;
   const owner=this.store.sessionConversationId('claude-code',sessionId);
   if(owner&&owner!==row?.id)throw new ConversationStoreError('DUPLICATE_SESSION');
   if(!row)row=await this.store.create({kind:'header',provider:'claude-code',projectId:request.projectId,deskId:request.deskId,cwd:request.cwd});
   try{
    if(this.options.readOnly())throw new ConversationStoreError('READ_ONLY');
    if(row.sessions.at(-1)?.provider!=='claude-code'||row.sessions.at(-1)?.id!==sessionId){
     const session={id:sessionId,provider:'claude-code' as const,autoStarted:request.autoStarted};
     const options={expectedCurrentId:row.sessions.at(-1)?.id??null,cwd:request.cwd,moveExisting:true};
     try{await this.store.appendSession(row.id,session,options);}
     catch(error){
      if(this.code(error)!=='SESSION_LIMIT')throw error;
      if(!this.limits.has(row.id)){
       this.limits.add(row.id);this.log('SESSION_LIMIT');this.notify(request.deskId,'대화 연결 1000개가 차서 가장 오래된 연결부터 제외해요. CLI 원본 기록은 지우지 않아요.');
      }
      if(this.options.readOnly())throw new ConversationStoreError('READ_ONLY');
      await this.store.appendSession(row.id,session,{...options,dropOldest:true});
     }
    }
    if(this.options.readOnly())throw new ConversationStoreError('READ_ONLY');
    await this.store.rebind(row.id,{deskId:request.deskId,cwd:request.cwd});return;
   }catch(error){if(this.code(error)==='CURRENT_CHANGED'&&attempt===0)continue;throw error;}
  }
 }
 close(){this.closed=true;this.touches.clear();}
 async cleanup(){await this.opening;await this.running;await Promise.allSettled([...this.renames]);await this.running;}
}
