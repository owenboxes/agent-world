import {open,readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {WORK_TYPES} from '../shared/model-settings.mjs';
import {readSupervisorQueue} from './supervisor-feed.js';

export const rotationInstruction="[자동 세션 교체] HANDOFF.md 맨 위 '▶ 다음 세션 시작점'의 작업 대기열에서 완료 항목을 표시하세요. 그 섹션 마지막 줄에 정확히 `- 다음 할 일: <대기열 다음 항목>` 또는 `- 다음 할 일: 없음`을 쓰세요. 이 작업만 하세요.";
export function rotationFirstMessage(n:number,next:string,detail:{id:string;text:string;truncated:boolean}|null,lanes=''):string{
 const message=`새 세션입니다(자동 교체 #${n}). CLAUDE.md·AGENTS.md 규칙을 따르세요. HANDOFF.md는 필요할 때 해당 부분만 검색해 읽으세요.\n다음 할 일: ${next.slice(0,500)}`;
 const section=detail?`\n\n[대기열 상세 docs/QUEUE_DETAILS.md ## ${detail.id}]\n${detail.text}`+
  (detail.truncated?`\n…(이하 생략 — docs/QUEUE_DETAILS.md '## ${detail.id}' 참조)`:''):
  '\n(대기열 상세 없음 — 필요하면 docs/QUEUE_DETAILS.md 검색)';
 return message+section+(lanes?'\n\n'+lanes:'');
}

export async function readRotationLanes(folder:string):Promise<string>{
 const queue=await readSupervisorQueue(folder);
 if(!queue)return '';
 const pending=queue.items.filter(item=>item.status==='queued'||item.status==='delegate');
 const entries=[...queue.running,...pending,...queue.items];
 const agents=new Set(['codex','agy']);
 if([...entries,...queue.blocked].some(item=>item.agent==='claude'))agents.add('claude');
 const blocks=queue.blocked.map(item=>{
  const match=entries.find(entry=>entry.id===item.task||(typeof item.dir==='string'&&entry.dir===item.dir));
  const agent=item.agent??match?.agent;
  return {agent:typeof agent==='string'&&agents.has(agent)?agent:'공통',reason:item.reason};
 });
 if(blocks.some(block=>block.agent==='공통'))agents.add('공통');
 const id=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0?`#${value}`:'없음';
 return [...agents].map(agent=>{
  const running=queue.running.find(item=>item.agent===agent);
  const slug=running?.dir;
  const next=pending.filter(item=>item.agent===agent);
  const selected=next.find(item=>item.delegate===true||item.status==='delegate')??next[0];
  const blocked=blocks.find(item=>item.agent===agent)?.reason;
  const reason=typeof blocked==='string'?blocked.replace(/[\x00-\x1f\x7f\u0085\u2028\u2029]/g,' ').trim().slice(0,200):'';
  return `줄 ${agent}: 실행 ${id(running?.id)}${typeof slug==='string'&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)?' '+slug:''} · 다음 ${id(selected?.id)} · 차단 ${reason||'없음'}`;
 }).join('\n');
}
export interface RotationOptions {
 enabled:()=>boolean;
 reserve:()=>Promise<void>;
 persist:()=>Promise<void>;
 readHandoff?:()=>Promise<Buffer>;
 readQueueDetails?:()=>Promise<Buffer>;
}
export async function readHandoff(cwd:string):Promise<Buffer>{
 const file=await open(join(cwd,'HANDOFF.md'),'r');
 try{
  const info=await file.stat();if(!info.isFile())throw Error('HANDOFF 읽기 실패');
  if(info.size>65536)throw Error('HANDOFF 크기 제한 초과');
  const buffer=Buffer.alloc(65537);let length=0;
  while(length<buffer.length){const {bytesRead}=await file.read(buffer,length,buffer.length-length,null);if(!bytesRead)break;length+=bytesRead;}
  if(length>65536)throw Error('HANDOFF 크기 제한 초과');return buffer.subarray(0,length);
 }finally{await file.close();}
}
export async function readQueueDetails(cwd:string):Promise<Buffer>{
 const file=await open(join(cwd,'docs','QUEUE_DETAILS.md'),'r');
 try{
  const info=await file.stat();if(!info.isFile())throw Error('QUEUE_DETAILS 읽기 실패');
  if(info.size>65536)throw Error('QUEUE_DETAILS 크기 제한 초과');
  const buffer=Buffer.alloc(65537);let length=0;
  while(length<buffer.length){const {bytesRead}=await file.read(buffer,length,buffer.length-length,null);if(!bytesRead)break;length+=bytesRead;}
  if(length>65536)throw Error('QUEUE_DETAILS 크기 제한 초과');return buffer.subarray(0,length);
 }finally{await file.close();}
}
const queueItemId=(next:string)=>/^([A-Za-z0-9][A-Za-z0-9-]*)/.exec(next)?.[1]??null;
export function workTypeOf(next:string):{workType:string;taskKey:string|null}{
 const marker=/\[업무:([^\]\r\n]+)\]/.exec(next)?.[1];
 return{workType:WORK_TYPES.find(type=>type===marker)??'unknown',taskKey:queueItemId(next)};
}
export function queueItemDetail(buffer:Buffer,next:string):{id:string;text:string;truncated:boolean}|null{
 const id=queueItemId(next);if(!id)return null;
 const lines=buffer.toString('utf8').split(/\r?\n/),heading=lines.findIndex(line=>line.trimEnd()===`## ${id}`);
 if(heading===-1)return null;
 let end=heading+1;while(end<lines.length&&!lines[end].startsWith('## '))end++;
 const text=lines.slice(heading+1,end).join('\n').trim();if(!text)return null;
 const bytes=Buffer.from(text,'utf8');if(bytes.length<=4096)return{id,text,truncated:false};
 let limit=4096;while((bytes[limit]&0xc0)===0x80)limit--;
 return{id,text:bytes.subarray(0,limit).toString('utf8'),truncated:true};
}
export function nextHandoffItem(buffer:Buffer):string|null{
 if(buffer.length>65536)throw Error('HANDOFF 크기 제한 초과');
 let section=false,next:string|null=null;
 for(const line of buffer.toString('utf8').split(/\r?\n/)){
  if(line.startsWith('## ')){if(section)break;section=true;continue;}
  if(section){const match=/^- 다음 할 일: (.+)$/.exec(line);if(match)next=match[1];}
 }
 return next;
}
// Only the policy and count are persisted. Queue text and chat bodies stay in memory.
export class HeaderRotation {
 private enabled=true;private day='';private count=0;private failed=false;
 private queue:Promise<unknown>=Promise.resolve();
 private initialization?:Promise<void>;
 constructor(private options:{file?:string;now?:()=>Date}={}){}
 initialize(){return this.initialization??=this.load();}
 private async load(){if(!this.options.file)return;try{
  const v=JSON.parse(await readFile(this.options.file,'utf8'));
  if(typeof v.enabled!=='boolean'||typeof v.day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v.day)||!Number.isSafeInteger(v.count)||v.count<0)throw Error();
  this.enabled=v.enabled;this.day=v.day;this.count=v.count;
 }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')this.failed=true;}}
 snapshot(){return{enabled:this.enabled&&!this.failed};}
 private today(){const d=this.options.now?.()??new Date();return`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;}
 private run(work:()=>Promise<void>){const result=this.queue.catch(()=>{}).then(async()=>{await this.initialize();await work();});this.queue=result;return result;}
 private async save(enabled:boolean,day:string,count:number){
  if(this.failed)throw Error('교체 설정 읽기 실패');
  if(this.options.file){await mkdir(dirname(this.options.file),{recursive:true});await writeFile(this.options.file+'.tmp',JSON.stringify({enabled,day,count}),{mode:0o600});await rename(this.options.file+'.tmp',this.options.file);}
  this.enabled=enabled;this.day=day;this.count=count;
 }
 update(enabled:boolean){return this.run(async()=>{if(typeof enabled!=='boolean')throw Error('자동 세션 교체 설정을 확인해 주세요.');await this.save(enabled,this.day||this.today(),this.count);});}
 reserve(){return this.run(async()=>{
  if(!this.snapshot().enabled)throw Error('자동 세션 교체 꺼짐');
  const day=this.today(),count=day===this.day?this.count:0;
  await this.save(this.enabled,day,count+1);
 });}
}
