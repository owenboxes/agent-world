import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {appendFile,mkdir,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative,sep} from 'node:path';
import {createInterface} from 'node:readline';
import type {ChooseResult,PendingChoice} from '../shared/supervisor.js';
import {SupervisorFeed} from './supervisor-feed.js';

type Project={supervisorDir:string;projectRoot:string;generation?:number;projectId?:string|null};
const sameProject=(a:Project|null,b:Project)=>!!a&&a.projectRoot===b.projectRoot&&a.supervisorDir===b.supervisorDir&&a.generation===b.generation;
type Verification={ok:true;choice:number;nonce:string}|{ok:false;reason:string;detail?:'NO_PROJECT'|'NO_CANDIDATE'|'NO_RECORD'|'OTHER_LAUNCH'|'INVALID_RECORD'};
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const canonical=(value:Record<string,unknown>)=>JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])));
const logPath=(project:Project)=>join(project.projectRoot,'data','user-choices.jsonl');
const validTask=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0;

async function candidates(project:Project,feed=new SupervisorFeed(project.supervisorDir)) {
 const base=await realpath(project.projectRoot),folder=await realpath(project.supervisorDir);
 const rel=relative(base,folder);
 if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))return [];
 return feed.choiceCandidates();
}

export class UserChoice {
 #key=randomBytes(32);
 readonly launch=randomBytes(16).toString('hex');
 #listedProject:Project|undefined;

 constructor(private project:()=>Promise<Project|null>,private feed?:SupervisorFeed){}

 async pending():Promise<PendingChoice[]>{
  const project=await this.project();
  if(!project)return [];
  this.#listedProject=project;
  const items=await candidates(project,this.feed);
  if(!sameProject(await this.project(),project))return [];
  return items;
 }

 async choose(task:number,index:number,check=()=>{},optionsDigest?:string):Promise<ChooseResult>{
  if(!validTask(task)||!Number.isInteger(index)||index<1||index>5)return {ok:false,reason:'INVALID_REQUEST'};
  try{
   const project=await this.project();
   if(!project)return {ok:false,reason:'NOT_PENDING'};
   if(this.#listedProject&&!sameProject(project,this.#listedProject))return {ok:false,reason:'PROJECT_CHANGED'};
   const file=logPath(project);
   const item=(await candidates(project,this.feed)).find(item=>item.task===task);
   if(!item)return {ok:false,reason:'NOT_PENDING'};
   if(optionsDigest!==undefined&&item.optionsDigest!==optionsDigest)return {ok:false,reason:'QUESTION_CHANGED'};
   if(index>item.options.length)return {ok:false,reason:'INVALID_REQUEST'};
   await mkdir(dirname(file),{recursive:true});
   const current=await this.project();
   if(!sameProject(current,project))return {ok:false,reason:'PROJECT_CHANGED'};
   const fields={v:1,type:'choice',task,dir:item.dir,optionsDigest:item.optionsDigest,choice:index,at:new Date().toISOString(),nonce:randomBytes(16).toString('hex'),launch:this.launch,...(project.generation===undefined?{}:{generation:project.generation})};
   const mac=createHmac('sha256',this.#key).update(canonical(fields)).digest('hex');
   check();
   await appendFile(file,JSON.stringify({...fields,mac})+'\n');
   return sameProject(await this.project(),project)?{ok:true}:{ok:false,reason:'PROJECT_CHANGED'};
  }catch{return {ok:false,reason:'CHOICE_UNAVAILABLE'};}
 }

 async verify(input:unknown):Promise<Verification>{
  if(!object(input)||!validTask(input.task)||typeof input.dir!=='string'||!/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.dir)||
    typeof input.optionsDigest!=='string'||!/^[a-f0-9]{64}$/.test(input.optionsDigest))return {ok:false,reason:'INVALID_REQUEST'};
  const project=await this.project();
  if(!project)return {ok:false,reason:'NOT_FOUND',detail:'NO_PROJECT'};
  let latest:Verification|undefined;
  let detail:'NO_RECORD'|'OTHER_LAUNCH'|'INVALID_RECORD'='NO_RECORD';
  try{
   const item=(await candidates(project,this.feed)).find(item=>item.task===input.task&&item.dir===input.dir&&item.optionsDigest===input.optionsDigest);
   if(!item)return {ok:false,reason:'NOT_FOUND',detail:'NO_CANDIDATE'};
   const stream=createReadStream(logPath(project),{encoding:'utf8'}),lines=createInterface({input:stream,crlfDelay:Infinity});
   try{
    for await(const line of lines){
     if(line.length>4096){detail='INVALID_RECORD';continue;}
     let value:unknown;
     try{value=JSON.parse(line);}catch{detail='INVALID_RECORD';continue;}
     if(!object(value)){detail='INVALID_RECORD';continue;}
     if(value.task!==item.task||value.dir!==item.dir||value.optionsDigest!==item.optionsDigest)continue;
     if(value.launch!==this.launch){if(detail==='NO_RECORD')detail='OTHER_LAUNCH';continue;}
     detail='INVALID_RECORD';
     if(value.v!==1||value.generation!==project.generation||value.type!=='choice'||
       !validTask(value.choice)||value.choice>item.options.length||typeof value.nonce!=='string'||!/^[a-f0-9]{32}$/.test(value.nonce)||
       typeof value.mac!=='string'||!/^[a-f0-9]{64}$/.test(value.mac))continue;
     const {mac,...fields}=value,expected=createHmac('sha256',this.#key).update(canonical(fields)).digest();
     if(timingSafeEqual(expected,Buffer.from(mac,'hex')))latest={ok:true,choice:value.choice,nonce:value.nonce};
    }
   }finally{lines.close();stream.destroy();}
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')return {ok:false,reason:'UNREADABLE'};}
  if(!sameProject(await this.project(),project))return {ok:false,reason:'PROJECT_CHANGED'};
  return latest??{ok:false,reason:'NOT_FOUND',detail};
 }
}
