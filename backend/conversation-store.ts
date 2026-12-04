import {constants,type BigIntStats} from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {basename,dirname,join} from 'node:path';
import {normalizeProjectRoot,type ProviderId} from '../shared/workplace.js';
import {CONVERSATION_FILE_LIMIT,HEADER_SESSION_LIMIT,PERSONAL_SESSION_LIMIT,ConversationValidationError,
 isConversationUUID,validateConversations,type Conversation,type ConversationFile,type ConversationSession} from '../shared/conversations.js';

export type ConversationStoreCode='NOT_OPEN'|'READ_ONLY'|'REVISION_CONFLICT'|'NOT_FOUND'|'INVALID'|'DUPLICATE_SESSION'|'HEADER_EXISTS'|
 'CONVERSATION_LIMIT'|'SESSION_LIMIT'|'FILE_LIMIT'|'CURRENT_CHANGED'|'CURRENT_SESSION'|'EXTERNAL_CHANGE'|'WRITE_FAILED'|'NAME_CHANGED'|
 'CONVERSATION_CHANGED'|'CONVERSATION_BUSY'|'NOT_LINKABLE';
export type ConversationCheck=(conversation:Conversation)=>void;
export type ConversationEdit={action:'delete'}|{action:'session';session:Pick<ConversationSession,'provider'|'id'>}|
 {action:'rebind';deskId:number;projectId?:never}|{action:'rebind';projectId:string;deskId?:never};
export class ConversationStoreError extends Error {
 constructor(public readonly code:ConversationStoreCode){super(code);this.name='ConversationStoreError';}
}
export type ConversationStoreFs=Pick<typeof nodeFs,'open'|'rename'|'unlink'>&{
 lstat:(path:string,options:{bigint:true})=>Promise<BigIntStats>;
};
interface Options {fs?:Partial<ConversationStoreFs>;now?:()=>Date;randomUUID?:()=>string}
interface RevisionOptions {expectedRevision?:number}
export interface RenameOptions extends RevisionOptions {expectedCustomName?:string|null}
interface AppendOptions extends RevisionOptions {expectedCurrentId:string|null;cwd?:string;dropOldest?:boolean;moveExisting?:boolean}
export interface LegacyHeader {projectId:string|null;deskId:number|null;cwd:string;currentId:string|null;previousIds:string[]}
export interface ImportResult {imported:boolean;skipped:number;conflicts:string[]}
export interface ConversationStoreStatus {readOnly:boolean;reason:ConversationStoreCode|null;backup:string|null}
type Identity=Pick<BigIntStats,'dev'|'ino'|'size'|'mtimeNs'>;
type Change<T>={result:T;changed:boolean};
function fail(code:ConversationStoreCode):never{throw new ConversationStoreError(code);}
function errno(error:unknown,code:string){return (error as NodeJS.ErrnoException)?.code===code;}
function same(a:Identity|null,b:Identity|null){
 return a===null?b===null:b!==null&&a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs;
}
function normalizedId(value:unknown):string{if(!isConversationUUID(value))fail('INVALID');return value.toLowerCase();}

/** This module owns only the metadata file passed by the server, never CLI records. */
export class ConversationStore {
 private readonly fs:ConversationStoreFs;
 private readonly now:()=>Date;
 private readonly uuid:()=>string;
 private value:ConversationFile={version:1,revision:0,conversations:[]};
 private health:ConversationStoreStatus={readOnly:false,reason:null,backup:null};
 private opened=false;
 private opening:Promise<void>|undefined;
 private identity:Identity|null=null;
 private queue:Promise<unknown>=Promise.resolve();
 private importable=false;
 private sequence=0;
 constructor(private readonly file:string,options:Options={}){
  this.fs={lstat:nodeFs.lstat,open:nodeFs.open,rename:nodeFs.rename,unlink:nodeFs.unlink,...options.fs};
  this.now=options.now??(()=>new Date());this.uuid=options.randomUUID??randomUUID;
 }
 get status():ConversationStoreStatus{return{...this.health};}
 get revision(){return this.value.revision;}
 get size(){return this.value.conversations.length;}
 personalDeskId(id:string):number|null|undefined{
  return this.value.conversations.find(c=>c.id===id.toLowerCase()&&c.kind==='personal')?.deskId;
 }
 snapshot():ConversationFile{return structuredClone(this.value);}
 conversation(id:string):Conversation|undefined{
  const row=this.value.conversations.find(c=>c.id===id.toLowerCase());return row?structuredClone(row):undefined;
 }
 headerId(target:{projectId:string|null;deskId:number|null;cwd:string;sessionId?:string}):string|undefined{
  let last:Conversation|undefined;
  for(const row of this.value.conversations){
   if(row.kind!=='header')continue;
   if(target.projectId!==null){if(row.projectId===target.projectId)return row.id;continue;}
   if(row.projectId!==null||row.deskId!==target.deskId||normalizeProjectRoot(row.cwd)!==normalizeProjectRoot(target.cwd))continue;
   if(row.sessions.at(-1)?.provider==='claude-code'&&row.sessions.at(-1)?.id===target.sessionId?.toLowerCase())return row.id;
   last=row;
  }
  return last?.id;
 }
 sessionConversationId(provider:ProviderId,sessionId:string,lastOnly=false,kind?:Conversation['kind']):string|undefined{
  const id=sessionId.toLowerCase();
  return this.value.conversations.find(c=>(kind===undefined||c.kind===kind)&&(lastOnly?
   c.sessions.at(-1)?.provider===provider&&c.sessions.at(-1)?.id===id:c.sessions.some(s=>s.provider===provider&&s.id===id)))?.id;
 }
 open():Promise<void>{
  if(!this.opening)this.opening=this.load();return this.opening;
 }
 private readOnly(reason:ConversationStoreCode){this.health={...this.health,readOnly:true,reason};}
 private async inspect():Promise<BigIntStats|null>{
  try{return await this.fs.lstat(this.file,{bigint:true});}catch(error){if(errno(error,'ENOENT'))return null;throw error;}
 }
 private async load(){
  let bytes:Buffer|undefined;
  try{
   const metadata=await this.inspect();
   if(metadata===null){this.importable=true;return;}
   if(!metadata.isFile()||metadata.isSymbolicLink()){this.readOnly('INVALID');return;}
   if(metadata.size>BigInt(CONVERSATION_FILE_LIMIT)){this.readOnly('FILE_LIMIT');return;}
   const handle=await this.fs.open(this.file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
   try{
    const current=await handle.stat({bigint:true});
    if(!current.isFile()||!same(metadata,current)){this.readOnly('EXTERNAL_CHANGE');return;}
    // A bounded handle read also caps allocation if another process grows the file mid-read.
    const buffer=Buffer.alloc(Number(current.size)+1);let offset=0;
    while(offset<buffer.length){const {bytesRead}=await handle.read(buffer,offset,buffer.length-offset,null);if(bytesRead===0)break;offset+=bytesRead;}
    if(!same(current,await handle.stat({bigint:true}))||!same(current,await this.inspect())||offset!==Number(current.size)){
     this.readOnly('EXTERNAL_CHANGE');return;
    }
    bytes=buffer.subarray(0,offset);this.identity=current;
   }finally{await handle.close();}
   try{
    const parsed:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));
    this.value=validateConversations(parsed);
   }catch{
    this.readOnly('INVALID');await this.backup(bytes);
   }
  }catch{this.readOnly('READ_ONLY');}
  finally{this.opened=true;}
 }
 private async backup(bytes:Buffer){
  const base=basename(this.file)+'.backup';
  for(let suffix=0;;suffix++){
   const name=base+(suffix?'.'+suffix:'');let handle:Awaited<ReturnType<typeof nodeFs.open>>|undefined;
   try{
    handle=await this.fs.open(join(dirname(this.file),name),'wx',0o600);
    await handle.writeFile(bytes);await handle.sync();await handle.close();handle=undefined;
    this.health.backup=name;return;
   }catch(error){
    if(handle){try{await handle.close();}catch{}return;}
    if(errno(error,'EEXIST'))continue;return;
   }
  }
 }
 private check(options:RevisionOptions){
  if(!this.opened)fail('NOT_OPEN');if(this.health.readOnly)fail('READ_ONLY');
  if(options.expectedRevision!==undefined&&options.expectedRevision!==this.value.revision)fail('REVISION_CONFLICT');
 }
 private mutate<T>(options:RevisionOptions,operation:(next:ConversationFile)=>Change<T>):Promise<T>{
  // Capture readiness at invocation so a request during open cannot slip into the queue later.
  if(!this.opened)return Promise.reject(new ConversationStoreError('NOT_OPEN'));
  const settings={...options};
  const request=this.queue.then(async()=>{
   this.check(settings);
   const next=this.snapshot();let change:Change<T>,validated:ConversationFile;
   try{
    change=operation(next);if(!change.changed)return change.result;
    next.revision=this.value.revision+1;validated=validateConversations(next);
   }catch(error){if(error instanceof ConversationValidationError)fail(error.code);if(error instanceof ConversationStoreError)throw error;fail('INVALID');}
   const bytes=Buffer.from(JSON.stringify(validated),'utf8');if(bytes.length>CONVERSATION_FILE_LIMIT)fail('FILE_LIMIT');
   await this.persist(bytes);this.value=validated;this.importable=false;
   return structuredClone(change.result);
  });
  this.queue=request.catch(()=>{});return request;
 }
 private async unchanged(){
  let current:BigIntStats|null;
  try{current=await this.inspect();}catch{this.readOnly('EXTERNAL_CHANGE');fail('EXTERNAL_CHANGE');}
  if(current&&(!current.isFile()||current.isSymbolicLink())||!same(this.identity,current)){
   this.readOnly('EXTERNAL_CHANGE');fail('EXTERNAL_CHANGE');
  }
 }
 private async persist(bytes:Buffer){
  await this.unchanged();
  let tmp:string|undefined,handle:Awaited<ReturnType<typeof nodeFs.open>>|undefined;
  try{
   for(;;){
    const candidate=join(dirname(this.file),`.${basename(this.file)}.${randomUUID()}.${this.sequence++}.tmp`);
    try{handle=await this.fs.open(candidate,'wx',0o600);tmp=candidate;break;}catch(error){if(!errno(error,'EEXIST'))throw error;}
   }
   await handle.writeFile(bytes);await handle.sync();
   await handle.close();handle=undefined;
   const identity=await this.fs.lstat(tmp,{bigint:true});
   await this.unchanged();
   await this.fs.rename(tmp,this.file);tmp=undefined;this.identity=identity;
  }catch(error){
   if(error instanceof ConversationStoreError)throw error;fail('WRITE_FAILED');
  }finally{
   if(handle)try{await handle.close();}catch{}
   if(tmp)try{await this.fs.unlink(tmp);}catch{}
  }
 }
 private find(next:ConversationFile,id:string):Conversation{
  const key=normalizedId(id),conversation=next.conversations.find(c=>c.id===key);if(!conversation)fail('NOT_FOUND');return conversation;
 }
 create(input:Pick<Conversation,'kind'|'projectId'|'deskId'|'provider'|'cwd'>,options:RevisionOptions={}):Promise<Conversation>{
  const captured=structuredClone(input);
  return this.mutate(options,next=>{
   const conversation:Conversation={...captured,id:normalizedId(this.uuid()),sessions:[],customName:null,lastUsedAt:null};
   next.conversations.push(conversation);return{result:conversation,changed:true};
  });
 }
 appendSession(id:string,session:ConversationSession,options:AppendOptions):Promise<{conversation:Conversation;dropped:number}>{
  const captured=structuredClone(session),settings={...options};
  return this.mutate(settings,next=>{
   const c=this.find(next,id);
   if(!Object.hasOwn(settings,'expectedCurrentId'))fail('INVALID');
   const expected=settings.expectedCurrentId===null?null:normalizedId(settings.expectedCurrentId);
   if((c.sessions.at(-1)?.id??null)!==expected)fail('CURRENT_CHANGED');
   const sessionId=normalizedId(captured.id);
   if(next.conversations.some(other=>(other.id!==c.id||!settings.moveExisting)&&other.sessions.some(s=>s.provider===captured.provider&&s.id===sessionId)))fail('DUPLICATE_SESSION');
   if(c.kind==='personal'&&c.provider!==captured.provider)fail('INVALID');
   const existing=c.sessions.findIndex(s=>s.provider===captured.provider&&s.id===sessionId);
   if(settings.moveExisting&&existing!==-1){
    if(Object.keys(captured).some(key=>key!=='id'&&key!=='provider'&&key!=='autoStarted')||(captured.autoStarted!==null&&typeof captured.autoStarted!=='boolean'))fail('INVALID');
    const changed=existing!==c.sessions.length-1||(Object.hasOwn(settings,'cwd')&&c.cwd!==settings.cwd);
    const [entry]=c.sessions.splice(existing,1);c.sessions.push(entry);c.provider=entry.provider;
    if(Object.hasOwn(settings,'cwd'))c.cwd=settings.cwd!;
    return{result:{conversation:c,dropped:0},changed};
   }
   let dropped=0;
   if(c.sessions.length>=(c.kind==='header'?HEADER_SESSION_LIMIT:PERSONAL_SESSION_LIMIT)){
    if(c.kind!=='header'||settings.dropOldest!==true)fail('SESSION_LIMIT');c.sessions.shift();dropped=1;
   }
   c.sessions.push({...captured,id:sessionId});c.provider=captured.provider;
   if(Object.hasOwn(settings,'cwd'))c.cwd=settings.cwd!;
   return{result:{conversation:c,dropped},changed:true};
  });
 }
 rename(id:string,customName:string|null,options:RenameOptions={}):Promise<Conversation>{
  const settings={...options};
  return this.mutate(settings,next=>{
   const c=this.find(next,id);
   if(Object.hasOwn(settings,'expectedCustomName')&&settings.expectedCustomName!==c.customName)fail('NAME_CHANGED');
   if(customName!==null&&typeof customName!=='string')fail('INVALID');
   const name=customName===null?null:customName.trim(),changed=c.customName!==name;c.customName=name;return{result:c,changed};
  });
 }
 touch(id:string,options:RevisionOptions={}):Promise<Conversation>{
  return this.mutate(options,next=>{
   const c=this.find(next,id),date=this.now();if(!(date instanceof Date)||!Number.isFinite(date.getTime()))fail('INVALID');
   const changed=c.lastUsedAt===null||date.getTime()>new Date(c.lastUsedAt).getTime();if(changed)c.lastUsedAt=date.toISOString();return{result:c,changed};
  });
 }
 rebind(id:string,fields:Partial<Pick<Conversation,'projectId'|'deskId'|'cwd'>>,options:RevisionOptions={},check?:ConversationCheck):Promise<Conversation>{
  const captured={...fields};
  return this.mutate(options,next=>{
   const c=this.find(next,id);check?.(structuredClone(c));let changed=false;
   for(const key of Object.keys(captured))if(key!=='projectId'&&key!=='deskId'&&key!=='cwd')fail('INVALID');
   if(Object.hasOwn(captured,'projectId')){changed||=c.projectId!==captured.projectId;c.projectId=captured.projectId!;}
   if(Object.hasOwn(captured,'deskId')){changed||=c.deskId!==captured.deskId;c.deskId=captured.deskId!;}
   if(Object.hasOwn(captured,'cwd')){changed||=c.cwd!==captured.cwd;c.cwd=captured.cwd!;}
   return{result:c,changed};
  });
 }
 // Callers must verify that the conversation is not running before explicit removal.
 removeConversation(id:string,options:RevisionOptions={},check?:ConversationCheck):Promise<void>{
  return this.mutate(options,next=>{const c=this.find(next,id);check?.(structuredClone(c));next.conversations.splice(next.conversations.indexOf(c),1);return{result:undefined,changed:true};});
 }
 removeSession(id:string,session:Pick<ConversationSession,'provider'|'id'>,options:RevisionOptions={},check?:ConversationCheck):Promise<void>{
  const captured={...session};
  return this.mutate(options,next=>{
   const c=this.find(next,id);check?.(structuredClone(c));
   const key=normalizedId(captured.id),index=c.sessions.findIndex(s=>s.id===key&&s.provider===captured.provider);
   if(index===-1)fail('NOT_FOUND');if(index===c.sessions.length-1)fail('CURRENT_SESSION');
   c.sessions.splice(index,1);return{result:undefined,changed:true};
  });
 }
 importHeaders(rows:LegacyHeader[],options:RevisionOptions={}):Promise<ImportResult>{
  const captured=structuredClone(rows);
  return this.mutate<ImportResult>(options,next=>{
   if(!this.importable)return{result:{imported:false,skipped:0,conflicts:[]},changed:false};
   if(!Array.isArray(captured))fail('INVALID');
   const projects=new Set<string>(),owners=new Map<string,number>();let skipped=0;
   const prepared=captured.map(row=>{
    if(!row||typeof row!=='object'||!Array.isArray(row.previousIds)||(row.projectId!==null&&typeof row.projectId!=='string'))fail('INVALID');
    if(row.projectId!==null){if(projects.has(row.projectId))fail('INVALID');projects.add(row.projectId);}
    // Validate even empty legacy rows rather than silently accepting malformed bindings.
    validateConversations({version:1,revision:0,conversations:[{id:'00000000-0000-0000-0000-000000000000',kind:'header',
     projectId:row.projectId,deskId:row.deskId,cwd:row.cwd,provider:'claude-code',sessions:[],customName:null,lastUsedAt:null}]});
    const ids=new Set<string>(),current=isConversationUUID(row.currentId)?row.currentId.toLowerCase():null;
    for(const raw of [...row.previousIds,...(row.currentId===null?[]:[row.currentId])]){
     if(!isConversationUUID(raw)){skipped++;continue;}
     const id=raw.toLowerCase();if(id===current)ids.delete(id);ids.add(id);
    }
    for(const id of ids)owners.set(id,(owners.get(id)??0)+1);
    return{row,ids:[...ids]};
   });
   const conflicts=[...owners].filter(([,count])=>count>1).map(([id])=>id);
   for(const {row,ids} of prepared){
    const sessions=ids.filter(id=>owners.get(id)===1).map(id=>({id,provider:'claude-code' as const,autoStarted:null}));
    if(sessions.length)next.conversations.push({id:normalizedId(this.uuid()),kind:'header',projectId:row.projectId,deskId:row.deskId,cwd:row.cwd,
     provider:'claude-code',sessions,customName:null,lastUsedAt:null});
   }
   return{result:{imported:true,skipped,conflicts},changed:true};
  });
 }
}
