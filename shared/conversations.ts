import {normalizeProjectRoot,isPersonalDesk,type Desk,type Project,type ProviderId} from './workplace.js';
import type {SessionHistoryBackwardEntry} from './session-history.js';

export interface ConversationSession {id:string;provider:ProviderId;autoStarted:boolean|null}
export interface Conversation {
 id:string;kind:'header'|'personal';projectId:string|null;deskId:number|null;provider:ProviderId;cwd:string;
 sessions:ConversationSession[];customName:string|null;lastUsedAt:string|null;
}
export interface ConversationFile {version:1;revision:number;conversations:Conversation[]}
export type ConversationItem=Omit<Conversation,'sessions'>&{stateKey:string;sessionCount:number;historySupported:boolean;linked:boolean};
export interface ConversationList {revision:number;readOnly:boolean;items:ConversationItem[]}
export interface ConversationRename {revision:number;conversation:ConversationItem}
export interface ConversationDelete {revision:number}
export interface ConversationSessionDelete {revision:number;conversation:ConversationItem}
export interface ConversationRebind {revision:number;conversation:ConversationItem}
export function conversationLinked(row:Conversation,desks:Desk[],projects:Project[]):boolean{
 const folder=normalizeProjectRoot(row.cwd);
 const sameFolder=(desk:Desk)=>folder!==null&&normalizeProjectRoot(desk.projectCwd)!==null&&normalizeProjectRoot(desk.projectCwd)===folder;
 return row.kind==='header'?(row.projectId!==null?
  projects.some(p=>p.id===row.projectId)&&desks.some(d=>d.projectId===row.projectId&&d.header&&d.provider==='claude-code'):
  desks.some(d=>d.id===row.deskId&&!d.projectId&&d.header&&d.provider==='claude-code'&&sameFolder(d))):
  desks.some(d=>d.id===row.deskId&&!d.header&&isPersonalDesk(d,projects)&&d.provider===row.provider&&sameFolder(d));
}
export interface ConversationTopic {topic:string|null}
export interface ConversationHistorySection {
 sessionKey:string;provider:ProviderId;autoStarted:boolean|null;
 state:'ok'|'not-found'|'unsupported'|'unreadable';complete:boolean;entries:SessionHistoryBackwardEntry[];
}
export type ConversationHistory=
 |{status:'ok';sections:ConversationHistorySection[];cursor:string|null;done:boolean;bounded:boolean}
 |{status:'changed';message:'대화 기록이 변경됐어요. 처음부터 다시 열어 주세요'};
export const HEADER_CONVERSATION_LIMIT=64;
export const PERSONAL_CONVERSATION_LIMIT=512;
export const HEADER_SESSION_LIMIT=1000;
export const PERSONAL_SESSION_LIMIT=64;
export const CONVERSATION_FILE_LIMIT=16777216;
export type ConversationValidationCode='INVALID'|'DUPLICATE_SESSION'|'HEADER_EXISTS'|'CONVERSATION_LIMIT'|'SESSION_LIMIT';
export class ConversationValidationError extends Error {
 constructor(public readonly code:ConversationValidationCode){super(code);this.name='ConversationValidationError';}
}
function reject(code:ConversationValidationCode='INVALID'):never{throw new ConversationValidationError(code);}
export function isConversationUUID(value:unknown):value is string{
 return typeof value==='string'&&value.length===36&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}
function uuid(value:unknown):string{if(!isConversationUUID(value))reject();return value.toLowerCase();}
function record(value:unknown,keys:string[]):Record<string,unknown>{
 if(value===null||typeof value!=='object'||Array.isArray(value))reject();
 const row=value as Record<string,unknown>;
 if(Object.keys(row).length!==keys.length||keys.some(key=>!Object.hasOwn(row,key)))reject();
 return row;
}
function provider(value:unknown):ProviderId{
 if(value!=='codex'&&value!=='claude-code'&&value!=='antigravity')reject();return value;
}

/** Validate every row and return a detached copy with lowercase UUIDs; never recover partial files. */
export function validateConversations(value:unknown):ConversationFile{
 const file=record(value,['version','revision','conversations']);
 if(file.version!==1||!Number.isSafeInteger(file.revision)||(file.revision as number)<0||!Array.isArray(file.conversations))reject();
 const ids=new Set<string>(),sessions=new Set<string>(),projects=new Set<string>();let headers=0,personal=0;
 const conversations=Array.from(file.conversations,(value):Conversation=>{
  const c=record(value,['id','kind','projectId','deskId','provider','cwd','sessions','customName','lastUsedAt']);
  const id=uuid(c.id),p=provider(c.provider);
  if(ids.has(id))reject();ids.add(id);
  if(c.kind!=='header'&&c.kind!=='personal')reject();
  if(c.projectId!==null&&typeof c.projectId!=='string')reject();
  if(c.deskId!==null&&(!Number.isInteger(c.deskId)||(c.deskId as number)<0||(c.deskId as number)>11))reject();
  if(normalizeProjectRoot(c.cwd)===null||!Array.isArray(c.sessions))reject();
  if(c.customName!==null&&(typeof c.customName!=='string'||c.customName!==c.customName.trim()||c.customName.length<1||c.customName.length>80||/[\u0000-\u001f\u007f-\u009f]/.test(c.customName)))reject();
  if(c.lastUsedAt!==null){
   if(typeof c.lastUsedAt!=='string')reject();
   const date=new Date(c.lastUsedAt);
   if(!Number.isFinite(date.getTime())||date.toISOString()!==c.lastUsedAt)reject();
  }
  if(c.kind==='personal'){
   if(c.projectId!==null)reject();if(++personal>PERSONAL_CONVERSATION_LIMIT)reject('CONVERSATION_LIMIT');
  }else{
   if(++headers>HEADER_CONVERSATION_LIMIT)reject('CONVERSATION_LIMIT');
   if(c.projectId!==null){if(projects.has(c.projectId as string))reject('HEADER_EXISTS');projects.add(c.projectId as string);}
  }
  if(c.sessions.length>(c.kind==='header'?HEADER_SESSION_LIMIT:PERSONAL_SESSION_LIMIT))reject('SESSION_LIMIT');
  const entries=Array.from(c.sessions,(value):ConversationSession=>{
   const s=record(value,['id','provider','autoStarted']),sessionId=uuid(s.id),sp=provider(s.provider);
   if(s.autoStarted!==null&&typeof s.autoStarted!=='boolean')reject();
   if(c.kind==='personal'&&sp!==p)reject();
   const key=sp+':'+sessionId;if(sessions.has(key))reject('DUPLICATE_SESSION');sessions.add(key);
   return{id:sessionId,provider:sp,autoStarted:s.autoStarted as boolean|null};
  });
  return{id,kind:c.kind,projectId:c.projectId as string|null,deskId:c.deskId as number|null,provider:p,cwd:c.cwd as string,
   sessions:entries,customName:c.customName as string|null,lastUsedAt:c.lastUsedAt as string|null};
 });
 return{version:1,revision:file.revision as number,conversations};
}
