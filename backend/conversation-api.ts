import type {IncomingMessage,ServerResponse} from 'node:http';
import {createHmac,createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {tokenEquals} from './token-compare.js';
import {ConversationStoreError,type RenameOptions,type ConversationEdit,type ConversationCheck} from './conversation-store.js';
import {readSessionHistory,readSessionHistoryBackward} from './session-history.js';
import {isConversationUUID,conversationLinked,type Conversation,type ConversationSession,type ConversationItem,type ConversationHistory,type ConversationHistorySection} from '../shared/conversations.js';
import {type Desk,type Project} from '../shared/workplace.js';

interface Source {
 savedConversations():{revision:number;readOnly:boolean;conversations:Conversation[]};
 renameConversation(id:string,name:string|null,options:RenameOptions):Promise<Conversation>;
 editConversation(id:string,edit:ConversationEdit,check:ConversationCheck):Promise<Conversation|undefined>;
 snapshot():{desks:Desk[];projects?:Project[]};
}
type Roots=Parameters<typeof readSessionHistory>[0]['roots'];
interface Dependencies {forward?:typeof readSessionHistory;backward?:typeof readSessionHistoryBackward;now?:()=>number}
type Cursor={v:1;id:string;top:string;current:string;distance:number;reader:string|null};
const prefix='/api/workplace/conversations';
const changed:ConversationHistory={status:'changed',message:'대화 기록이 변경됐어요. 처음부터 다시 열어 주세요'};
const messages:Record<string,string>={
 FORBIDDEN:'요청을 확인할 수 없어요.',INVALID:'잘못된 대화 요청이에요.',NOT_FOUND:'저장된 대화를 찾을 수 없어요.',
 METHOD:'허용되지 않은 요청 방식이에요.',CONTENT_TYPE:'JSON 형식으로 요청해 주세요.',TOO_LARGE:'요청 내용이 너무 커요.',
 NAME_CHANGED:'대화 이름이 변경됐어요. 목록을 다시 확인해 주세요.',BUSY:'대화 기록 요청이 많아요. 잠시 후 다시 시도해 주세요.',
 INTERNAL:'대화 요청을 처리하지 못했어요.',READ_ONLY:'대화 이름을 저장할 수 없어요.',NOT_OPEN:'대화 이름을 저장할 수 없어요.',
 EXTERNAL_CHANGE:'대화 이름을 저장할 수 없어요.',FILE_LIMIT:'대화 이름을 저장할 수 없어요.',WRITE_FAILED:'대화 이름을 저장하지 못했어요. 다시 시도해 주세요.',
 CONVERSATION_CHANGED:'대화 상태가 바뀌었어요. 대화 목록을 다시 확인해 주세요.',
 CONVERSATION_BUSY:'이 대화나 연결할 헤더를 사용하고 있어요. 실행 중이면 중지한 뒤 다시 시도해 주세요.',
 CURRENT_SESSION:'현재 세션의 연결은 지울 수 없어요.',NOT_LINKABLE:'이 대화는 선택한 곳에 연결할 수 없어요.',HEADER_EXISTS:'이 프로젝트에는 이미 대화가 있어요.',
};
class ApiError extends Error {constructor(readonly status:number,readonly code:string){super(code);}}
function fail(status:number,code:string):never{throw new ApiError(status,code);}
function json(res:ServerResponse,status:number,data:unknown){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));}
function agent(provider:ConversationSession['provider']){return provider==='claude-code'?'claude':provider==='codex'?'codex':'agy';}
function topicKey(row:Conversation){return JSON.stringify([row.id,row.sessions.map(s=>[s.provider,s.id])]);}
function nameBody(value:unknown):{customName:string|null;expectedCustomName:string|null}{
 if(!value||typeof value!=='object'||Array.isArray(value))fail(400,'INVALID');
 const body=value as Record<string,unknown>;
 if(Object.keys(body).length!==2||!Object.hasOwn(body,'customName')||!Object.hasOwn(body,'expectedCustomName'))fail(400,'INVALID');
 if((body.customName!==null&&typeof body.customName!=='string')||(body.expectedCustomName!==null&&typeof body.expectedCustomName!=='string'))fail(400,'INVALID');
 const customName=typeof body.customName==='string'?body.customName.trim():null;
 if(customName!==null&&(!customName.length||customName.length>80||/[\u0000-\u001f\u007f-\u009f]/.test(customName)))fail(400,'INVALID');
 return{customName,expectedCustomName:body.expectedCustomName as string|null};
}
function body(req:IncomingMessage):Promise<unknown>{
 return new Promise((resolve,reject)=>{
  const chunks:Buffer[]=[];let size=0,failed=false;
  req.on('data',(chunk:Buffer)=>{
   size+=chunk.length;
   if(size>16384){if(!failed){failed=true;chunks.length=0;reject(new ApiError(413,'TOO_LARGE'));}return;}
   if(!failed)chunks.push(chunk);
  });
  req.on('end',()=>{if(!failed)try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{reject(new ApiError(400,'INVALID'));}});
  req.on('error',()=>reject(new ApiError(400,'INVALID')));req.on('aborted',()=>reject(new ApiError(400,'INVALID')));
 });
}

/** Readers and the clock are injected here only; no server option or environment switch. */
export function createConversationApi(source:Source,roots:Roots,dependencies:Dependencies={}){
 const forward=dependencies.forward??readSessionHistory,backward=dependencies.backward??readSessionHistoryBackward,now=dependencies.now??Date.now;
 const sessionSecret=randomBytes(32),cursorSecret=randomBytes(32),aad=Buffer.from('conversation-history-v1');
 const sessionKey=(id:string,s:ConversationSession)=>createHmac('sha256',sessionSecret).update(JSON.stringify(['session',id,s.provider,s.id])).digest('base64url');
 const stateKey=(row:Conversation)=>createHmac('sha256',sessionSecret).update(JSON.stringify(['state',row.id,row.kind,row.projectId,row.deskId,row.provider,row.cwd,
  row.sessions.length,row.sessions.at(-1)?[row.sessions.at(-1)!.provider,row.sessions.at(-1)!.id]:null])).digest('base64url');
 const find=(id:string)=>source.savedConversations().conversations.find(c=>c.id===id);
 const required=(id:string)=>{const row=find(id);if(!row)fail(404,'NOT_FOUND');return row;};
 function item(row:Conversation,layout=source.snapshot()):ConversationItem{
  const {sessions,...fields}=row,{desks,projects=[]}=layout;
  return{...fields,stateKey:stateKey(row),sessionCount:sessions.length,historySupported:sessions.some(s=>s.provider==='claude-code'||s.provider==='codex'),linked:conversationLinked(row,desks,projects)};
 }
 function encode(cursor:Cursor){
  const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',cursorSecret,nonce);cipher.setAAD(aad);
  const encrypted=Buffer.concat([cipher.update(JSON.stringify(cursor),'utf8'),cipher.final()]);
  const value=Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url');
  if(value.length>4096)fail(500,'INTERNAL');return value;
 }
 function decode(value:string,id:string):Cursor|undefined{
  if(!value.length||value.length>4096||!/^[A-Za-z0-9_-]+$/.test(value))return;
  try{
   const bytes=Buffer.from(value,'base64url');if(bytes.length<=28||bytes.toString('base64url')!==value)return;
   const decipher=createDecipheriv('aes-256-gcm',cursorSecret,bytes.subarray(0,12));decipher.setAAD(aad);decipher.setAuthTag(bytes.subarray(12,28));
   const c=JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString('utf8'));
   if(!c||typeof c!=='object'||Array.isArray(c)||Object.keys(c).length!==6||
    !['v','id','top','current','distance','reader'].every(key=>Object.hasOwn(c,key)))return;
   if(c.v!==1||c.id!==id||!isConversationUUID(c.id)||typeof c.top!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(c.top)||
    typeof c.current!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(c.current)||!Number.isInteger(c.distance)||c.distance<0||c.distance>999||
    (c.reader!==null&&(typeof c.reader!=='string'||!c.reader.length||c.reader.length>2048)))return;
   return c as Cursor;
  }catch{return;}
 }
 function locate(row:Conversation,c:Cursor){
  const keys=row.sessions.map(s=>sessionKey(row.id,s)),top=keys.indexOf(c.top),current=keys.indexOf(c.current);
  if(top<0||current<0||top-current!==c.distance)return null;return{top,current};
 }
 let historyActive=0,topicActive=0;
 const topicWaiting:Array<()=>void>=[],inflight=new Map<string,Promise<string|null>>();
 const cache=new Map<string,{topic:string|null;expires:number}>();
 async function acquireTopic(){
  if(topicActive<2){topicActive++;return;}
  if(topicWaiting.length>=64)fail(503,'BUSY');
  await new Promise<void>(resolve=>topicWaiting.push(resolve));
 }
 function releaseTopic(){const next=topicWaiting.shift();if(next)next();else topicActive--;}
 async function readTopic(row:Conversation):Promise<string|null>{
  let pages=0;
  for(const session of row.sessions.slice(0,4)){
   if(session.provider==='antigravity')continue;
   let cursor:string|null=null;
   do{
    const result=await forward({agent:agent(session.provider),id:session.id,roots,cursor});
    if(result.status!=='ok')break;
    pages++;
    for(const entry of result.entries){
     if(entry.kind!=='user'||typeof entry.text!=='string')continue;
     const trimmed=entry.text.trim();
     if(session.provider==='codex'&&trimmed.startsWith('<environment_context>')&&trimmed.endsWith('</environment_context>')&&
      !/<\/?environment_context>/.test(trimmed.slice('<environment_context>'.length,-'</environment_context>'.length)))continue;
     const text=entry.text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu,' ').trim();
     if(text)return Array.from(text).slice(0,24).join('');
    }
    if(result.done||!result.cursor||pages>=2)break;cursor=result.cursor;
   }while(pages<2);
   if(pages>=2)break;
  }
  return null;
 }
 async function topic(row:Conversation){
  if(row.kind==='header')return null;
  const key=topicKey(row),cached=cache.get(key);
  if(cached&&cached.expires>now()){cache.delete(key);cache.set(key,cached);return cached.topic;}
  cache.delete(key);
  const previous=inflight.get(key);if(previous)return previous;
  const work=(async()=>{
   await acquireTopic();
   try{
    const result=await readTopic(row),latest=required(row.id);
    if(topicKey(latest)!==key)return null;
    cache.set(key,{topic:result,expires:now()+60000});
    if(cache.size>128)cache.delete(cache.keys().next().value!);
    return result;
   }finally{releaseTopic();}
  })();
  inflight.set(key,work);
  try{return await work;}finally{if(inflight.get(key)===work)inflight.delete(key);}
 }
 async function history(row:Conversation,value:string|null,send:(data:ConversationHistory)=>void):Promise<void>{
  let cursor:Cursor;
  if(value!==null){const saved=decode(value,row.id);if(!saved||!locate(row,saved))return send(changed);cursor=saved;}
  else{
   const last=row.sessions.at(-1);
   if(!last)return send({status:'ok',sections:[],done:true,cursor:null,bounded:false});
   const key=sessionKey(row.id,last);cursor={v:1,id:row.id,top:key,current:key,distance:0,reader:null};
  }
  if(historyActive>=4)fail(503,'BUSY');historyActive++;
  try{
   const started=now(),sections:ConversationHistorySection[]=[],checks:Array<{cursor:Cursor;session:ConversationSession}>=[];
   let count=0,done=false,bounded=false;
   while(true){
    const latest=required(row.id),position=locate(latest,cursor);if(!position)return send(changed);
    const session=latest.sessions[position.current];
    const result=await backward({agent:agent(session.provider),id:session.id,roots,binding:row.id,cursor:cursor.reader});
    const after=required(row.id),confirmed=locate(after,cursor);
    if(!confirmed||after.sessions[confirmed.current].provider!==session.provider||after.sessions[confirmed.current].id!==session.id)return send(changed);
    if(result.status==='changed')return send(changed);
    if(result.status==='no-id')fail(500,'INTERNAL');
    checks.push({cursor:{...cursor},session});count++;
    const complete=result.status!=='ok'||result.done;
    sections.unshift({sessionKey:cursor.current,provider:session.provider,autoStarted:session.autoStarted,state:result.status,
     complete,entries:result.status==='ok'?result.entries:[]});
    bounded=result.status==='ok'&&result.bounded;
    if(!complete){
     if(result.status!=='ok'||!result.cursor)fail(500,'INTERNAL');
     cursor={...cursor,reader:result.cursor};break;
    }
    if(confirmed.current===0){done=true;break;}
    cursor={...cursor,current:sessionKey(row.id,after.sessions[confirmed.current-1]),distance:cursor.distance+1,reader:null};
    const limited=count>=4||now()-started>=200;
    if(limited)bounded=true;
    if(limited||(result.status==='ok'&&result.entries.length>0))break;
   }
   const latest=required(row.id);
   if(!locate(latest,cursor)||checks.some(check=>{
    const position=locate(latest,check.cursor),s=position?latest.sessions[position.current]:null;
    return !s||s.id!==check.session.id||s.provider!==check.session.provider;
   }))return send(changed);
   send({status:'ok',sections,done,cursor:done?null:encode(cursor),bounded});
  }finally{historyActive--;}
 }
 return async(req:IncomingMessage,res:ServerResponse,path:string,params:URLSearchParams,token:string):Promise<boolean>=>{
  if(path!==prefix&&!path.startsWith(prefix+'/'))return false;
  let editing=false;
  try{
   if(!tokenEquals(req.headers['x-agent-world-token'],token))fail(403,'FORBIDDEN');
   const match=new RegExp('^'+prefix+'/([^/]+)/(name|topic|history|delete|sessions/delete|rebind)$').exec(path);
   if(path!==prefix&&!match)fail(404,'NOT_FOUND');
   const action=match?.[2]??'list';editing=['delete','sessions/delete','rebind'].includes(action);
   const method=action==='name'||editing?'POST':'GET';
   if(req.method!==method){res.setHeader('Allow',method);fail(405,'METHOD');}
   const cursors=params.getAll('cursor');
   if(editing&&req.url?.includes('?')||[...params.keys()].some(key=>action!=='history'||key!=='cursor')||cursors.length>1||(cursors[0]?.length??0)>4096)fail(400,'INVALID');
   let id:string|undefined;
   if(match){if(!isConversationUUID(match[1]))fail(400,'INVALID');id=match[1].toLowerCase();}
   if(action==='list'){
    const saved=source.savedConversations(),layout=source.snapshot();
    const items=saved.conversations.map((row,index)=>({row,index})).sort((a,b)=>{
     const left=a.row.lastUsedAt,right=b.row.lastUsedAt;
     if(left!==right){if(left===null)return 1;if(right===null)return -1;return Date.parse(right)-Date.parse(left);}
     return b.index-a.index;
    }).map(({row})=>item(row,layout));
    json(res,200,{revision:saved.revision,readOnly:saved.readOnly,items});
   }else if(action==='name'){
    if(req.headers.origin!==`http://${req.headers.host}`)fail(403,'FORBIDDEN');
    if(req.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json')fail(415,'CONTENT_TYPE');
    const input=nameBody(await body(req));required(id!);
    const renamed=await source.renameConversation(id!,input.customName,{expectedCustomName:input.expectedCustomName});
    json(res,200,{revision:source.savedConversations().revision,conversation:item(renamed)});
   }else if(editing){
    if(req.headers.origin!==`http://${req.headers.host}`)fail(403,'FORBIDDEN');
    if(req.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json')fail(415,'CONTENT_TYPE');
    const value=await body(req);
    if(!value||typeof value!=='object'||Array.isArray(value))fail(400,'INVALID');
    const input=value as Record<string,unknown>,session=action==='sessions/delete';
    const key=session?'sessionKey':'expectedState';
    if(typeof input[key]!=='string'||input[key].length!==43||!/^[A-Za-z0-9_-]{43}$/.test(input[key] as string))fail(400,'INVALID');
    const keys=Object.keys(input);
    if(action==='rebind'){
     const desk=Object.hasOwn(input,'deskId');
     if(keys.length!==2||!Object.hasOwn(input,'expectedState')||(!desk&&!Object.hasOwn(input,'projectId'))||
      (desk?(!Number.isInteger(input.deskId)||(input.deskId as number)<0||(input.deskId as number)>11):
       (typeof input.projectId!=='string'||input.projectId.length<1||input.projectId.length>200)))fail(400,'INVALID');
    }else if(keys.length!==1||!Object.hasOwn(input,key))fail(400,'INVALID');
    if(source.savedConversations().readOnly)throw new ConversationStoreError('READ_ONLY');
    const row=required(id!);
    const check:ConversationCheck=current=>{
     if(action==='rebind'&&(current.kind==='personal'?!Object.hasOwn(input,'deskId'):!Object.hasOwn(input,'projectId')))throw new ConversationStoreError('INVALID');
     if(session?!current.sessions.some(s=>sessionKey(current.id,s)===input.sessionKey):stateKey(current)!==input.expectedState)throw new ConversationStoreError('CONVERSATION_CHANGED');
    };
    check(row);
    const edit:ConversationEdit=action==='delete'?{action:'delete'}:session?
     {action:'session',session:row.sessions.find(s=>sessionKey(row.id,s)===input.sessionKey)!}:
     Object.hasOwn(input,'deskId')?{action:'rebind',deskId:input.deskId as number}:{action:'rebind',projectId:input.projectId as string};
    const result=await source.editConversation(id!,edit,check);
    json(res,200,{revision:source.savedConversations().revision,...(result?{conversation:item(result)}:{})});
   }else{
    const row=required(id!);
    if(action==='topic')json(res,200,{topic:await topic(row)});
    else await history(row,cursors[0]??null,data=>json(res,200,data));
   }
  }catch(error){
   let status=500,code='INTERNAL';
   if(error instanceof ApiError){status=error.status;code=error.code;}
   else if(error instanceof ConversationStoreError){
    if(error.code==='INVALID'){status=400;code=error.code;}
    else if(error.code==='NOT_FOUND'){status=404;code=error.code;}
    else if(error.code==='NAME_CHANGED'||editing&&['CONVERSATION_CHANGED','CONVERSATION_BUSY','CURRENT_SESSION','NOT_LINKABLE','HEADER_EXISTS'].includes(error.code)){status=409;code=error.code;}
    else if(['READ_ONLY','NOT_OPEN','EXTERNAL_CHANGE','FILE_LIMIT','WRITE_FAILED'].includes(error.code)){status=503;code=error.code;}
   }
   const message=editing&&['READ_ONLY','NOT_OPEN','EXTERNAL_CHANGE','FILE_LIMIT','WRITE_FAILED'].includes(code)?messages[code].replace('대화 이름','대화 연결'):messages[code];
   json(res,status,{error:message,code});
  }
  return true;
 };
}
