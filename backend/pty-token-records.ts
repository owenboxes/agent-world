import {constants,type BigIntStats} from 'node:fs';
import {lstat,open,opendir,realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {isAbsolute,join,parse,relative,resolve,sep} from 'node:path';
import {isCount,tokenModelId,type PtyTokenSource,type TokenTotals,type TokenUsage} from './token-totals.js';

const maxLineBytes=1024*1024;
const maxReadBytes=4*1024*1024;
const maxEntries=10_000;
const maxClaudeMessages=100_000;
const invalidRecord=Symbol();
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function isSessionRecordId(id:string){return id.length===36&&uuid.test(id);}

function tokenRoot(env:NodeJS.ProcessEnv,key:string,defaultFolder:string){
 const keys=process.platform==='win32'
  ?Object.keys(env).filter(name=>name.toUpperCase()===key)
  :[key];
 const configured=keys.length?env[keys[0]]:undefined;
 if(keys.some(key=>env[key]!==configured))return undefined;
 if(configured===undefined)return join(homedir(),defaultFolder);
 if(!isAbsolute(configured)||configured.includes('\0')||configured.split(process.platform==='win32'?/[\\/]/:'/').includes('..'))return undefined;
 return resolve(configured);
}

export function codexTokenRoot(env:NodeJS.ProcessEnv){return tokenRoot(env,'CODEX_HOME','.codex');}
export function claudeTokenRoot(env:NodeJS.ProcessEnv){return tokenRoot(env,'CLAUDE_CONFIG_DIR','.claude');}

function inside(root:string,path:string){
 const child=relative(root,path);
 return !!child&&child!=='..'&&!child.startsWith('..'+sep)&&!isAbsolute(child);
}

export async function checkedPath(root:string,file?:string){
 if(file&&!inside(root,file))throw invalidRecord;
 const path=file??root;
 let part=parse(path).root;
 let metadata=await lstat(part,{bigint:true});
 if(!metadata.isDirectory()||metadata.isSymbolicLink())throw invalidRecord;
 const pieces=path.slice(part.length).split(sep).filter(Boolean);
 for(const [index,piece] of pieces.entries()){
  part=join(part,piece);
  metadata=await lstat(part,{bigint:true});
  if(metadata.isSymbolicLink()||!(file&&index===pieces.length-1?metadata.isFile():metadata.isDirectory()))throw invalidRecord;
 }
 const canonicalRoot=await realpath(root);
 if(relative(root,canonicalRoot)!=='')throw invalidRecord;
 if(file){
  const canonicalFile=await realpath(file);
  if(!inside(canonicalRoot,canonicalFile)||relative(file,canonicalFile)!=='')throw invalidRecord;
 }
 return metadata;
}

function missing(error:unknown){return (error as NodeJS.ErrnoException)?.code==='ENOENT';}

export async function findRollout(root:string,id:string,rejectUnsafeMatch=false){
 const sessions=join(root,'sessions');
 const datePart=[/^\d{4}$(?![\s\S])/, /^\d{2}$(?![\s\S])/, /^\d{2}$(?![\s\S])/] as const;
 const tail=`-${id}.jsonl`;
 let remaining=maxEntries,match:string|undefined;
 async function visit(dir:string,depth:number){
  let entries;
  try{
   if(depth===0)await checkedPath(dir);
   else{
    const metadata=await lstat(dir);
    if(!metadata.isDirectory()||metadata.isSymbolicLink()||relative(dir,await realpath(dir))!=='')return;
   }
   entries=await opendir(dir);
  }catch(error){if(missing(error))return;throw error;}
  for await(const entry of entries){
   if(--remaining<0)throw invalidRecord;
   if(depth<datePart.length){
    if(entry.isDirectory()&&datePart[depth].test(entry.name))await visit(join(dir,entry.name),depth+1);
   }else if(entry.name.startsWith('rollout-')&&entry.name.endsWith(tail)&&entry.name.length>'rollout-'.length+tail.length){
    if(!entry.isFile()){
     if(rejectUnsafeMatch)throw invalidRecord;
     continue;
    }
    if(match)throw invalidRecord;
    match=join(dir,entry.name);
   }
  }
 }
 await visit(sessions,0);
 return match;
}

export async function findTranscript(root:string,id:string,rejectUnsafeMatch=false){
 const projects=join(root,'projects'),basename=id+'.jsonl';
 let remaining=maxEntries,match:string|undefined;
 try{
  await checkedPath(projects);
  for await(const project of await opendir(projects)){
   if(--remaining<0)throw invalidRecord;
   if(!project.isDirectory())continue;
   const folder=join(projects,project.name);
   try{
    await checkedPath(folder);
    for await(const entry of await opendir(folder)){
     if(--remaining<0)throw invalidRecord;
     if(entry.name!==basename)continue;
     if(!entry.isFile()){
      if(rejectUnsafeMatch)throw invalidRecord;
      continue;
     }
     if(match)throw invalidRecord;
     match=join(folder,basename);
    }
   }catch(error){if(!missing(error))throw error;}
  }
 }catch(error){if(missing(error))return;throw error;}
 return match;
}

type FileIdentity=Pick<BigIntStats,'dev'|'ino'|'birthtimeNs'>;
type FileCursor={offset:number;size:number;identity?:FileIdentity;discarding:boolean};
export function sameFile(a:FileIdentity,b:FileIdentity){
 return a.dev===b.dev&&a.ino===b.ino&&a.birthtimeNs===b.birthtimeNs;
}

// Read through the verified handle and commit the cursor only after checking the path again.
async function readLines(root:string,path:string,cursor:FileCursor,onLine:(line:string)=>void,onOversize:()=>void){
 const before=await checkedPath(root,path);
 const handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
 let buffer:Buffer,length:number;
 try{
  const current=await handle.stat({bigint:true});
  const size=Number(current.size);
  const {dev,ino,birthtimeNs}=current,identity={dev,ino,birthtimeNs};
  if(!current.isFile()||!sameFile(before,current)||!sameFile(current,await checkedPath(root,path))
   ||cursor.identity&&!sameFile(cursor.identity,current)||!Number.isSafeInteger(size)||size<cursor.size)throw invalidRecord;
  length=Math.min(size-cursor.offset,maxReadBytes);
  if(!length){
   cursor.identity=identity;
   return !cursor.discarding;
  }
  buffer=Buffer.allocUnsafe(length);
  let read=0;
  while(read<length){
   const {bytesRead}=await handle.read(buffer,read,length-read,cursor.offset+read);
   if(!bytesRead)throw invalidRecord;
   read+=bytesRead;
  }
  const observed=await checkedPath(root,path);
  if(!sameFile(current,observed)||observed.size<current.size||!Number.isSafeInteger(Number(observed.size)))throw invalidRecord;
  cursor.identity=identity;
  cursor.size=Number(observed.size);
 }finally{await handle.close();}
 let start=0;
 while(start<length){
  const lf=buffer.indexOf(10,start);
  const end=lf===-1?length:lf;
  const contentEnd=buffer[end-1]===13?end-1:end;
  const oversize=contentEnd-start>maxLineBytes;
  if(oversize)onOversize();
  if(lf===-1){
   cursor.discarding||=oversize;
   if(cursor.discarding)start=length;
   break;
  }
  if(!cursor.discarding&&!oversize)onLine(buffer.toString('utf8',start,Math.max(start,contentEnd)));
  cursor.discarding=false;
  start=lf+1;
 }
 cursor.offset+=start;
 return cursor.offset>=cursor.size&&!cursor.discarding;
}

const counterKeys=['input_tokens','cached_input_tokens','cache_write_input_tokens','output_tokens','reasoning_output_tokens','total_tokens'] as const;
function counters(value:unknown){
 if(!value||typeof value!=='object')return undefined;
 const counts=counterKeys.map(key=>(value as Record<string,unknown>)[key]);
 return counts.every(isCount)?counts:undefined;
}

function timestampMs(value:unknown){
 if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value))return NaN;
 const day=value.slice(0,10),midnight=Date.parse(day);
 return Number.isFinite(midnight)&&new Date(midnight).toISOString().slice(0,10)===day?Date.parse(value):NaN;
}

type TokenThread<State>={
 root:string;id:string;owners:Set<string>;path?:string;cursor:FileCursor;
 state:State;invalid:boolean;unreadable:boolean;blocked:boolean;finalPending?:boolean;
};
type CodexState={priorTotal?:number[];model?:string};
function parseCodexLine(thread:TokenThread<CodexState>,line:string,since:number,totals:TokenTotals){
 const state=thread.state;
 let row;
 try{row=JSON.parse(line);}catch{state.model=undefined;thread.invalid=true;return;}
 if(row?.type==='turn_context'){
  state.model=tokenModelId(row.payload?.model);
  return;
 }
 if(row?.type!=='event_msg'||row.payload?.type!=='token_count'||row.payload.info==null)return;
 const total=counters(row.payload.info.total_token_usage),timestamp=timestampMs(row.timestamp);
 if(!total||!Number.isFinite(timestamp)){thread.invalid=true;return;}
 if(state.priorTotal?.every((count,index)=>count===total[index]))return;
 state.priorTotal=total;
 if(timestamp<since)return;
 const last=counters(row.payload.info.last_token_usage);
 if(!state.model||!last||last[0]<last[1]||!totals.addPtyCodex(state.model,{
  input:last[0]-last[1],cacheRead:last[1],cacheCreation:last[2],output:last[3],
 }))thread.invalid=true;
}

type ClaudeState=Map<string,{model:string;usage:TokenUsage}>;
function parseClaudeLine(thread:TokenThread<ClaudeState>,line:string,since:number,totals:TokenTotals){
 let row;
 try{row=JSON.parse(line);}catch{thread.invalid=true;return;}
 if(row?.type!=='assistant'||row.message?.model==='<synthetic>')return;
 const timestamp=timestampMs(row.timestamp);
 if(!Number.isFinite(timestamp)){thread.invalid=true;return;}
 if(timestamp<since)return;
 const {id,model:rawModel,usage}=row.message??{},model=tokenModelId(rawModel);
 const {input_tokens:input,cache_read_input_tokens:cacheRead,cache_creation_input_tokens:cacheCreation,output_tokens:output}=usage??{};
 if(typeof id!=='string'||id.length<1||id.length>200||!model||
  !isCount(input)||!isCount(cacheRead)||!isCount(cacheCreation)||!isCount(output)){
  thread.invalid=true;return;
 }
 const previous=thread.state.get(id);
 if(previous?previous.model!==model:thread.state.size>=maxClaudeMessages){thread.invalid=true;return;}
 const last=previous?.usage;
 if(!totals.addPtyClaude(model,{
  input:input-(last?.input??0),cacheRead:cacheRead-(last?.cacheRead??0),
  cacheCreation:cacheCreation-(last?.cacheCreation??0),output:output-(last?.output??0),
 })){thread.invalid=true;return;}
 thread.state.set(id,{model,usage:{input,cacheRead,cacheCreation,output}});
}

type Reader<State>={
 source:PtyTokenSource;
 init:()=>State;
 find:(root:string,id:string)=>Promise<string|undefined>;
 parse:(thread:TokenThread<State>,line:string,since:number,totals:TokenTotals)=>void;
 oversize?:(state:State)=>void;
};

class PtyTokenRecords<State>{
 private readonly threads=new Map<string,TokenThread<State>>();
 private invalidRegistration=false;
 private queue=Promise.resolve();
 private inFlight?:Promise<void>;

 constructor(private readonly totals:TokenTotals,private readonly reader:Reader<State>,private readonly isRunning:(owner:string)=>boolean=()=>true){}

 register(owner:string,root:string|undefined,id:string){
  if(!root||!isSessionRecordId(id)){this.invalidRegistration=true;return;}
  const key=JSON.stringify([process.platform==='win32'?root.toLowerCase():root,id]);
  let thread=this.threads.get(key);
  if(!thread){
   thread={root,id,owners:new Set(),cursor:{offset:0,size:0,discarding:false},state:this.reader.init(),invalid:false,unreadable:true,blocked:false};
   this.threads.set(key,thread);
  }
  thread.owners.add(owner);
 }

 markUnavailable(owner:string){
  for(const thread of this.threads.values())if(thread.owners.has(owner))thread.invalid=true;
 }

 get unavailable(){
  return this.invalidRegistration||[...this.threads.values()].some(thread=>thread.invalid||thread.unreadable)
   ||!this.totals.snapshot().items.some(item=>item.source===this.reader.source);
 }

 private async collect(thread:TokenThread<State>,final=false){
  if(thread.blocked)return;
  const since=Date.parse(this.totals.since);
  try{
   thread.path??=await this.reader.find(thread.root,thread.id);
   if(!thread.path)return;
   const caughtUp=await readLines(thread.root,thread.path,thread.cursor,
    line=>this.reader.parse(thread,line,since,this.totals),()=>{
     this.reader.oversize?.(thread.state);
     thread.invalid=true;
    });
   thread.unreadable=final&&!caughtUp;
  }catch(error){
   thread.blocked=error===invalidRecord||!!thread.path&&missing(error);
   thread.unreadable=true;
  }
 }

 private enqueue(work:()=>Promise<void>){
  const read=this.queue.then(work);
  this.queue=read.catch(()=>{});
  return read;
 }

 refresh():Promise<void>{
  if(this.inFlight)return this.inFlight;
  this.inFlight=this.enqueue(async()=>{
   for(const thread of [...this.threads.values()])if([...thread.owners].some(this.isRunning))await this.collect(thread);
  }).finally(()=>{this.inFlight=undefined;});
  return this.inFlight;
 }

 finish(owner:string){
  const ending=[...this.threads.values()].filter(thread=>thread.owners.delete(owner)&&!thread.owners.size);
  if(!ending.length)return;
  for(const thread of ending)thread.finalPending=true;
  return this.enqueue(async()=>{
   for(const thread of ending){
    if(!thread.finalPending)continue;
    thread.finalPending=false;
    if(!thread.owners.size)await this.collect(thread,true);
   }
  });
 }
}

export class CodexTokenRecords extends PtyTokenRecords<CodexState>{
 constructor(totals:TokenTotals,isRunning?:(owner:string)=>boolean){
  super(totals,{source:'app-pty-codex',init:()=>({}),find:findRollout,parse:parseCodexLine,
   oversize:state=>{state.model=undefined;}},isRunning);
 }
}

export class ClaudeTokenRecords extends PtyTokenRecords<ClaudeState>{
 constructor(totals:TokenTotals,isRunning?:(owner:string)=>boolean){
  super(totals,{source:'app-pty-claude',init:()=>new Map(),find:findTranscript,parse:parseClaudeLine},isRunning);
 }
}
