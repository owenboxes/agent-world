import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';
import {open,type FileHandle} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import {redactSecrets} from '../shared/model.js';
import type {SessionHistoryAgent,SessionHistoryEntry,SessionHistoryResponse,SessionHistoryBackwardEntry,SessionHistoryBackwardResponse} from '../shared/session-history.js';
import {checkedPath,findRollout,findTranscript,isSessionRecordId,sameFile} from './pty-token-records.js';

const maxReadBytes=256*1024;
const maxTextBytes=64*1024;
const maxEntries=100;
const maxFieldLength=8000;
const cursorKey=randomBytes(32);
const messages={
 unsupported:'이 에이전트의 대화 기록은 지원 안 함',
 'no-id':'연결된 세션 ID가 없어요',
 'not-found':'이 세션의 대화 기록을 찾을 수 없어요',
 unreadable:'대화 기록을 읽을 수 없어요',
 changed:'대화 기록이 변경됐어요. 처음부터 다시 열어 주세요',
} as const;

type ReaderOptions={
 agent:SessionHistoryAgent;
 id?:string|null;
 roots:{claude:string|undefined;codex:string|undefined};
 cursor?:string|null;
 limits?:{maxEntries?:number};
};
type Position={offset:number;scan?:number;block?:number};
type Cursor=Position&{agent:SessionHistoryAgent;id:string;dev:string;ino:string;birth:string;size:number};

function failure(status:keyof typeof messages):Exclude<SessionHistoryResponse,{status:'ok'}>{
 return {status,message:messages[status]};
}

function sign(payload:Buffer){
 return createHmac('sha256',cursorKey).update(payload).digest();
}

function encodeCursor(cursor:Cursor){
 const payload=Buffer.from(JSON.stringify(cursor));
 return Buffer.concat([sign(payload),payload]).toString('base64url');
}

function decodeCursor(cursor:string):Cursor|undefined{
 if(cursor.length>1024)return;
 const bytes=Buffer.from(cursor,'base64url'),payload=bytes.subarray(32);
 if(!payload.length||bytes.toString('base64url')!==cursor||!timingSafeEqual(bytes.subarray(0,32),sign(payload)))return;
 return JSON.parse(payload.toString('utf8'));
}

function display(kind:SessionHistoryEntry['kind'],at?:string,field?:'text'|'toolName',value?:unknown):SessionHistoryEntry{
 const entry:SessionHistoryEntry=at?{kind,at}:{kind};
 if(!field||typeof value!=='string')return entry;
 const text=redactSecrets(value);
 if(text.length>maxFieldLength){
  const end=/[\uD800-\uDBFF]/.test(text[maxFieldLength-1])?maxFieldLength-1:maxFieldLength;
  entry[field]=text.slice(0,end);
  entry.truncated=true;
 }else entry[field]=text;
 return entry;
}

function* parseLine(agent:'claude'|'codex',line:string):Generator<SessionHistoryEntry>{
 let row;
 try{row=JSON.parse(line);}catch{return;}
 const timestamp=row?.timestamp;
 const at=typeof timestamp==='string'&&timestamp.length<=40&&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$(?![\s\S])/.test(timestamp)?timestamp:undefined;
 if(agent==='claude'){
  const role=row?.type,content=row?.message?.content;
  if((role!=='user'&&role!=='assistant')||row.isMeta===true)return;
  if(role==='user'&&typeof content==='string')yield display(role,at,'text',content);
  if(!Array.isArray(content))return;
  for(const block of content){
   if(block?.type==='text'&&typeof block.text==='string')yield display(role,at,'text',block.text);
   if(role==='user'&&block?.type==='tool_result')yield {kind:'tool-result'};
   if(role==='assistant'&&block?.type==='tool_use')yield display('tool-call',undefined,'toolName',block.name);
   if(role==='assistant'&&block?.type==='thinking')yield {kind:'thinking'};
  }
  return;
 }
 if(row?.type!=='response_item')return;
 const item=row.payload;
 switch(item?.type){
  case 'message':{
   const role=item.role;
   if((role!=='user'&&role!=='assistant')||!Array.isArray(item.content))return;
   for(const block of item.content){
    if((block?.type==='input_text'||block?.type==='output_text')&&typeof block.text==='string')
     yield display(role,at,'text',block.text);
   }
   break;
  }
  case 'function_call':
  case 'custom_tool_call':yield display('tool-call',undefined,'toolName',item.name);break;
  case 'function_call_output':
  case 'custom_tool_call_output':yield {kind:'tool-result'};break;
 }
}

async function readChunk(handle:FileHandle,start:number,size:number){
 const buffer=Buffer.allocUnsafe(Math.min(maxReadBytes,size-start));
 let read=0;
 while(read<buffer.length){
  const {bytesRead}=await handle.read(buffer,read,buffer.length-read,start+read);
  if(!bytesRead)return;
  read+=bytesRead;
 }
 return buffer;
}

function pageFromChunk(agent:'claude'|'codex',buffer:Buffer,start:number,position:Position,entryLimit:number){
 const entries:SessionHistoryEntry[]=[];
 let textBytes=0,chunkOffset=0;
 let {offset,scan,block}=position;
 while(chunkOffset<buffer.length&&entries.length<entryLimit&&textBytes<maxTextBytes){
  const lf=buffer.indexOf(10,chunkOffset);
  if(lf<0){
   // Keep the unconsumed line offset until its LF, including across pages of an oversized line.
   if(scan!==undefined||chunkOffset===0&&buffer.length===maxReadBytes)scan=start+buffer.length;
   break;
  }
  if(scan!==undefined){
   entries.push({kind:'skipped'});
   scan=undefined;
  }else{
   const entryCount=entries.length;
   let index=0;
   const end=buffer[lf-1]===13?lf-1:lf;
   for(const entry of parseLine(agent,buffer.toString('utf8',chunkOffset,end))){
    if(index++<(block??0))continue;
    const bytes=Buffer.byteLength(entry.text??'')+Buffer.byteLength(entry.toolName??'');
    if(entries.length>=entryLimit||textBytes+bytes>maxTextBytes){
     // Keep a line together when possible. A line larger than a whole page resumes at a block.
     if(entryCount)entries.length=entryCount;
     return {entries,position:{offset,block:entryCount?block:index-1}};
    }
    entries.push(entry);
    textBytes+=bytes;
   }
   block=undefined;
  }
  chunkOffset=lf+1;
  offset=start+chunkOffset;
 }
 return {entries,position:{offset,scan,block}};
}

function missing(error:unknown){
 return (error as NodeJS.ErrnoException)?.code==='ENOENT';
}

export async function readSessionHistory({agent,id,roots,cursor,limits}:ReaderOptions):Promise<SessionHistoryResponse>{
 if(agent==='agy')return failure('unsupported');
 if(id==null||id==='')return failure('no-id');
 if(typeof id!=='string'||!isSessionRecordId(id))return failure('unreadable');
 const saved=cursor==null?undefined:decodeCursor(cursor);
 if(cursor!=null&&(!saved||saved.agent!==agent||saved.id!==id))return failure('changed');
 const configured=roots[agent];
 if(!configured||!isAbsolute(configured)||configured.includes('\0')||
  configured.split(process.platform==='win32'?/[\\/]/:'/').includes('..'))return failure('unreadable');
 const root=resolve(configured);
 const requested=limits?.maxEntries;
 const entryLimit=requested&&Number.isSafeInteger(requested)&&requested>0?Math.min(maxEntries,requested):maxEntries;
 try{
  const file=await (agent==='claude'?findTranscript:findRollout)(root,id,true);
  if(!file)return failure(saved?'changed':'not-found');
  const before=await checkedPath(root,file);
  const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
   const current=await handle.stat({bigint:true});
   if(!current.isFile()||current.nlink!==1n)return failure('unreadable');
   const dev=String(current.dev),ino=String(current.ino),birth=String(current.birthtimeNs);
   const size=Number(current.size),position:Position=saved??{offset:0};
   const start=position.scan??position.offset;
   const opened=await checkedPath(root,file);
   if(!sameFile(before,current)||!sameFile(current,opened)||current.size<before.size||opened.size<current.size||
    size<(saved?.size??0)||start>size||saved&&(dev!==saved.dev||ino!==saved.ino||birth!==saved.birth))
    return failure('changed');
   if(!Number.isSafeInteger(size))return failure('unreadable');
   if(opened.nlink!==1n)return failure('unreadable');
   const buffer=await readChunk(handle,start,size);
   if(!buffer)return failure('changed');
   const final=await handle.stat({bigint:true}),observed=await checkedPath(root,file);
   if(!sameFile(current,observed)||final.size<opened.size||observed.size<final.size)return failure('changed');
   if(final.nlink!==1n||observed.nlink!==1n||!Number.isSafeInteger(Number(observed.size)))return failure('unreadable');
   const page=pageFromChunk(agent,buffer,start,position,entryLimit);
   const done=page.position.offset===Number(observed.size);
   return {status:'ok',entries:page.entries,done,
    cursor:done?null:encodeCursor({...page.position,agent,id,dev,ino,birth,size:Number(observed.size)})};
  }finally{await handle.close();}
 }catch(error){
  return failure(missing(error)?saved?'changed':'not-found':'unreadable');
 }
}

const backwardReadBytes=4*1024*1024;
const backwardLineBytes=1024*1024;
type BackwardOptions=Omit<ReaderOptions,'limits'>&{
 binding?:string;
 limits?:{maxEntries?:number;maxReadBytes?:number;maxMillis?:number;now?:()=>number};
};
type BackwardCursor={
 agent:SessionHistoryAgent;id:string;dev:string;ino:string;birth:string;size:number;
 binding:string;snapshotEnd:number|null;before:number;
 // seek discards an unfinished tail; skip discards an oversized complete line.
 phase:'seek'|'line'|'skip';end?:number;block?:number;
};
function backwardSign(payload:Buffer){
 return createHmac('sha256',cursorKey).update('session-history-backward\0').update(payload).digest();
}
function backwardEncode(cursor:BackwardCursor){
 const payload=Buffer.from(JSON.stringify(cursor));
 return Buffer.concat([backwardSign(payload),payload]).toString('base64url');
}
function backwardDecode(value:string):BackwardCursor|undefined{
 try{
  if(typeof value!=='string'||value.length>1024||!/^[A-Za-z0-9_-]+$/.test(value))return;
  const bytes=Buffer.from(value,'base64url'),payload=bytes.subarray(32);
  if(bytes.length<=32||bytes.toString('base64url')!==value||!timingSafeEqual(bytes.subarray(0,32),backwardSign(payload)))return;
  const c=JSON.parse(payload.toString('utf8'));
  const integer=(n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
  if(!c||typeof c!=='object'||!['claude','codex'].includes(c.agent)||typeof c.id!=='string'||
   !['dev','ino','birth'].every(k=>typeof c[k]==='string'&&/^[0-9]+$/.test(c[k]))||
   typeof c.binding!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(c.binding)||
   !integer(c.size)||!integer(c.before)||c.before>c.size||
   !['seek','line','skip'].includes(c.phase))return;
  if(c.phase==='seek'){
   if(c.snapshotEnd!==null||c.end!==undefined||c.block!==undefined)return;
  }else{
   if(!integer(c.snapshotEnd)||c.snapshotEnd>c.size||c.before>c.snapshotEnd)return;
   if(c.phase==='skip'){
    if(!integer(c.end)||c.end<=c.before||c.end>c.snapshotEnd||c.end-c.before<=backwardLineBytes||c.block!==undefined)return;
   }else if(c.end!==undefined||c.block!==undefined&&(!integer(c.block)||c.block===0||c.before===0))return;
  }
  return c;
 }catch{return;}
}
function backwardLimit(value:number|undefined,maximum:number){
 return value!==undefined&&Number.isSafeInteger(value)&&value>0?Math.min(value,maximum):maximum;
}
const backwardChanged=Symbol('changed');
const backwardBounded=Symbol('bounded');

export async function readSessionHistoryBackward({agent,id,roots,cursor,binding='',limits}:BackwardOptions):Promise<SessionHistoryBackwardResponse>{
 if(agent==='agy')return failure('unsupported');
 if(id==null||id==='')return failure('no-id');
 if(typeof id!=='string'||!isSessionRecordId(id)||typeof binding!=='string'||binding.length>200)return failure('unreadable');
 const bindingHash=createHmac('sha256',cursorKey).update('history-binding\0').update(binding).digest('base64url');
 const saved=cursor==null?undefined:backwardDecode(cursor);
 if(cursor!=null&&(!saved||saved.agent!==agent||saved.id!==id||saved.binding!==bindingHash))return failure('changed');
 const configured=roots[agent];
 if(!configured||!isAbsolute(configured)||configured.includes('\0')||
  configured.split(process.platform==='win32'?/[\\/]/:'/').includes('..'))return failure('unreadable');
 const root=resolve(configured),entryLimit=backwardLimit(limits?.maxEntries,maxEntries);
 const readLimit=backwardLimit(limits?.maxReadBytes,backwardReadBytes),millis=backwardLimit(limits?.maxMillis,200);
 const now=limits?.now??Date.now;
 try{
  const file=await (agent==='claude'?findTranscript:findRollout)(root,id,true);
  if(!file)return failure(saved?'changed':'not-found');
  const before=await checkedPath(root,file);
  const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
   const current=await handle.stat({bigint:true}),opened=await checkedPath(root,file);
   if(!current.isFile()||current.nlink!==1n||opened.nlink!==1n)return failure('unreadable');
   const size=Number(current.size),dev=String(current.dev),ino=String(current.ino),birth=String(current.birthtimeNs);
   if(!Number.isSafeInteger(size))return failure('unreadable');
   if(!sameFile(before,current)||!sameFile(current,opened)||current.size<before.size||opened.size<current.size||
    saved&&(size<saved.size||dev!==saved.dev||ino!==saved.ino||birth!==saved.birth))return failure('changed');
   const state:BackwardCursor=saved?{...saved}:{agent,id,dev,ino,birth,size,binding:bindingHash,snapshotEnd:null,before:size,phase:'seek'};
   let readBytes=0,cache=Buffer.alloc(0),cacheStart=0,bounded=false,textBytes=0,progressed=false;
   let started:number|undefined;
   const entries:SessionHistoryBackwardEntry[]=[];
   const read=async(start:number,length:number)=>{
    if(readBytes+length>backwardReadBytes)throw backwardBounded;
    const buffer=Buffer.allocUnsafe(length);
    let offset=0;
    while(offset<length){
     const {bytesRead}=await handle.read(buffer,offset,length-offset,start+offset);
     if(!bytesRead)throw backwardChanged;
     offset+=bytesRead;readBytes+=bytesRead;
    }
    return buffer;
   };
   // These boundaries must remain LF even when an earlier page stopped inside a line.
   for(const boundary of new Set([state.snapshotEnd,state.phase==='line'?state.before:state.end])){
    if(boundary!=null&&boundary>0&&(await read(boundary-1,1))[0]!==10)throw backwardChanged;
   }
   const load=async(position:number,finishing:boolean)=>{
    if(position>cacheStart&&position<=cacheStart+cache.length)return;
    // Drain cached lines; only finish across a soft limit when this request has not advanced.
    const budgetHit=started!==undefined&&(readBytes>=readLimit||now()-started>=millis);
    if(cache.length&&budgetHit&&(!finishing||progressed))throw backwardBounded;
    const length=Math.min(maxReadBytes,position,backwardReadBytes-readBytes,
     readLimit+backwardLineBytes+maxReadBytes-readBytes,
     finishing?maxReadBytes:Math.max(1,readLimit-readBytes));
    if(!length)throw backwardBounded;
    started??=now();
    cacheStart=position-length;cache=await read(cacheStart,length);
   };
   const key=(offset:number,block:number)=>createHmac('sha256',cursorKey).update('history-entry\0')
    .update(JSON.stringify([dev,ino,birth,offset,block])).digest('base64url');
   try{
    while(state.before>0){
     if(state.phase==='seek'||state.phase==='skip'){
      await load(state.before,false);
      const end=state.before-cacheStart,lf=cache.lastIndexOf(10,end-1);
      state.before=lf<0?cacheStart:cacheStart+lf+1;
      progressed=true;
      if(lf>=0||state.before===0){
       if(state.phase==='seek'){
        state.snapshotEnd=state.before;state.phase='line';
        continue;
       }else{
        entries.unshift({kind:'skipped',entryKey:key(state.before,0)});
        state.phase='line';delete state.end;
       }
      }
     }else{
      const lineEnd=state.before;
      let position=lineEnd-1,length=0;
      const pieces:Buffer[]=[];
      let oversized=false;
      while(position>0){
       await load(position,true);
       const end=position-cacheStart,lf=cache.lastIndexOf(10,end-1),start=lf<0?0:lf+1;
       const part=cache.subarray(start,end);
       length+=part.length;
       position=cacheStart+start;
       if(length>backwardLineBytes){
        pieces.length=0;oversized=true;
        if(lf<0&&position>0){state.phase='skip';state.end=lineEnd;state.before=position;}
        break;
       }
       pieces.push(part);
       if(lf>=0)break;
      }
      if(state.phase==='skip')continue;
      let blocks:SessionHistoryEntry[];
      if(oversized)blocks=[{kind:'skipped'}];
      else{
       const bytes=Buffer.concat(pieces.reverse(),length);
       blocks=Array.from(parseLine(agent,bytes.toString('utf8',0,bytes[bytes.length-1]===13?bytes.length-1:bytes.length)));
      }
      const remaining=state.block??blocks.length;
      if(remaining>blocks.length)throw backwardChanged;
      let start=remaining,bytes=0;
      while(start>0&&remaining-start<entryLimit-entries.length){
       const entry=blocks[start-1],count=Buffer.byteLength(entry.text??'')+Buffer.byteLength(entry.toolName??'');
       if(textBytes+bytes+count>maxTextBytes)break;
       bytes+=count;start--;
      }
      if(start>0&&entries.length)break;
      entries.unshift(...blocks.slice(start,remaining).map((entry,index)=>({...entry,entryKey:key(position,start+index)})));
      textBytes+=bytes;
      if(start>0){state.block=start;break;}
      state.before=position;delete state.block;
      progressed=true;
     }
     if(entries.length>=entryLimit||textBytes>=maxTextBytes)break;
    }
   }catch(error){
    if(error!==backwardBounded)throw error;
    bounded=true;
   }
   const final=await handle.stat({bigint:true}),observed=await checkedPath(root,file);
   if(!sameFile(current,final)||!sameFile(current,observed)||final.size<opened.size||observed.size<final.size)return failure('changed');
   if(final.nlink!==1n||observed.nlink!==1n||!Number.isSafeInteger(Number(observed.size)))return failure('unreadable');
   state.size=Number(observed.size);
   const done=state.before===0;
   return {status:'ok',entries,cursor:done?null:backwardEncode(state),done,bounded:done?false:bounded};
  }finally{await handle.close();}
 }catch(error){
  if(error===backwardChanged)return failure('changed');
  return failure(missing(error)?saved?'changed':'not-found':'unreadable');
 }
}
