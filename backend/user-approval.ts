import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {execFile} from 'node:child_process';
import {createReadStream} from 'node:fs';
import {appendFile,mkdir,readFile,realpath,stat,unlink,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative} from 'node:path';
import {createInterface} from 'node:readline';
import {promisify} from 'node:util';
import {SupervisorFeed} from './supervisor-feed.js';
import type {ApproveTaskResult,PendingApproval} from '../shared/supervisor.js';

type Project={supervisorDir:string;projectRoot:string;generation?:number;projectId?:string|null};
const sameProject=(a:Project|null,b:Project)=>!!a&&a.projectRoot===b.projectRoot&&a.supervisorDir===b.supervisorDir&&a.generation===b.generation;
type Verification={ok:true;nonce:string}|{ok:false;reason:string};
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const canonical=(value:Record<string,unknown>)=>JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])));
export const hashDigest=(hashes:Record<string,string|null>)=>createHash('sha256').update(canonical(hashes)).digest('hex');
const safeRelative=(path:string)=>!!path&&!isAbsolute(path)&&!path.split(/[\\/]/).some(part=>part==='..'||part==='.')&&!path.includes(':')&&!path.includes('\0');
const git=promisify(execFile);
async function registeredWorktrees(projectRoot:string,base:string):Promise<string[]>{
 try{
  const env:NodeJS.ProcessEnv={...process.env,GIT_OPTIONAL_LOCKS:'0'};
  for(const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR','GIT_NAMESPACE'])delete env[key];
  const {stdout}=await git('git',['worktree','list','--porcelain','-z'],{cwd:projectRoot,env,shell:false,windowsHide:true,timeout:5000});
  const [main,...linked]=stdout.split('\0\0').map(row=>row.split('\0'));
  if(!main[0].startsWith('worktree ')||relative(base,await realpath(main[0].slice(9)))!=='')return [];
  const paths=linked.filter(row=>row[0].startsWith('worktree ')&&!row.some(field=>field==='prunable'||field.startsWith('prunable ')));
  return (await Promise.all(paths.map(row=>realpath(row[0].slice(9)).catch(()=>null))))
   .filter((path):path is string=>path!==null);
 }catch{return [];}
}
async function matches(root:string,path:string,expected:string|null){
 if(!safeRelative(path)||(expected!==null&&! /^[a-f0-9]{64}$/.test(expected)))return false;
 try{
  const base=await realpath(root),file=await realpath(join(base,path)),rel=relative(base,file);
  if(relative(root,base)!==''||!safeRelative(rel)||!(await stat(file)).isFile())return false;
  const hash=createHash('sha256');for await(const chunk of createReadStream(file))hash.update(chunk);
  return hash.digest('hex')===expected;
 }catch(error){
  if(expected!==null||!['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??''))return false;
  let parent=dirname(join(root,path));
  for(;;){
   try{
    const base=await realpath(root),rel=relative(base,await realpath(parent));
    return relative(root,base)===''&&(rel===''||safeRelative(rel));
   }
   catch(error){if(!['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??''))return false;}
   const next=dirname(parent);if(next===parent)return false;parent=next;
  }
 }
}
export async function pendingApprovals(supervisorDir:string,projectRoot:string,feed=new SupervisorFeed(supervisorDir)):Promise<PendingApproval[]>{
 const base=await realpath(projectRoot),folder=await realpath(supervisorDir);
 if(!safeRelative(relative(base,folder)))return [];
 const items:PendingApproval[]=[];
 let worktrees:Promise<string[]>|undefined;
 for(const {task,dir,spec,summary,review} of await feed.approvalCandidates()){
  let root:string|null=base;
  const declared=spec?.worktree,recorded=summary?.worktree;
  if(declared||recorded){
   root=null;
   if(declared&&object(recorded)&&recorded.path==='aw-impl'){
    const expected=join(folder,dir,'aw-impl'),actual=await realpath(expected).catch(()=>null);
    if(actual&&relative(expected,actual)===''){
     worktrees??=registeredWorktrees(projectRoot,base);
     if((await worktrees).some(path=>relative(path,actual)===''))root=actual;
    }
   }
  }
  const raw=summary?.fileHashes,valid=object(raw)&&Object.values(raw).every(v=>v===null||typeof v==='string');
  const fileHashes=valid?raw as Record<string,string|null>:{};
  const changedFiles=Array.isArray(summary?.changedFiles)?summary.changedFiles.filter((v):v is string=>typeof v==='string'):[];
  const hashMissing=!root||!valid||changedFiles.some(path=>!Object.hasOwn(fileHashes,path.replace(/ \(삭제\)$/,'').replaceAll('\\','/')));
  const hashMismatch:string[]=[];
  if(root)for(const [path,expected] of Object.entries(fileHashes))if(!await matches(root,path,expected))hashMismatch.push(path);
  const first=typeof spec?.prompt==='string'?spec.prompt.split(/\r?\n/,1)[0]:'',risk=/^RISK: (low|mid|high)(?:\s|$)/.exec(first)?.[1] as PendingApproval['risk']|undefined;
  const checks:PendingApproval['checks']=[];
  for(const c of Array.isArray(summary?.checks)?summary.checks:[])if(object(c)&&typeof c.name==='string')checks.push({name:c.name,pass:typeof c.pass==='boolean'?c.pass:null});
  items.push({task,dir,title:typeof spec?.title==='string'?spec.title:null,risk:risk??null,changedFiles,fileHashes,checks,qa:object(summary?.qa)&&typeof summary.qa.verdict==='string'?summary.qa.verdict:null,review,hashMismatch,hashMissing});
 }
 return items;
}
export class UserApproval {
 #key=randomBytes(32);
 readonly launch=randomBytes(16).toString('hex');
 #endpoint:string|undefined;
 #listedProject:Project|undefined;
 constructor(private project:()=>Promise<Project|null>,private dataRoot?:string,private endpointRoot?:string,private feed?:SupervisorFeed){}
 async pending(){
  const p=await this.project();if(!p)return [];
  this.#listedProject=p;
  const items=await pendingApprovals(p.supervisorDir,p.projectRoot,this.feed),pending:PendingApproval[]=[];
  for(const item of items)if(!(await this.verify({task:item.task,dir:item.dir,hashDigest:hashDigest(item.fileHashes)})).ok)pending.push(item);
  if(!sameProject(await this.project(),p))return [];
  return pending;
 }
 private file(p:Project){return join(p.projectRoot,'data','user-approvals.jsonl');}
 async approve(taskIds:number[],via:'button'|'chat',check=()=>{}):Promise<ApproveTaskResult[]>{
  if(!Array.isArray(taskIds)||taskIds.length<1||taskIds.length>20||taskIds.some(id=>!Number.isSafeInteger(id)||id<1)||!['button','chat'].includes(via))throw Error('Invalid approval request');
  const results:ApproveTaskResult[]=[];
  for(const task of [...new Set(taskIds)]){
   try {
   const p=await this.project();if(!p){results.push({task,ok:false,reason:'NOT_PENDING'});continue;}
   if(this.#listedProject&&!sameProject(p,this.#listedProject)){results.push({task,ok:false,reason:'PROJECT_CHANGED'});continue;}
   const item=(await pendingApprovals(p.supervisorDir,p.projectRoot,this.feed)).find(item=>item.task===task);
   if(!item||item.hashMissing||item.hashMismatch.length){results.push({task,ok:false,reason:!item?'NOT_PENDING':item.hashMissing?'HASH_MISSING':'HASH_MISMATCH'});continue;}
   const current=await this.project();
   if(!sameProject(current,p)){results.push({task,ok:false,reason:'PROJECT_CHANGED'});continue;}
   const fields={v:1,task,dir:item.dir,at:new Date().toISOString(),hashDigest:hashDigest(item.fileHashes),nonce:randomBytes(16).toString('hex'),launch:this.launch,via,...(p.generation===undefined?{}:{generation:p.generation})};
   const mac=createHmac('sha256',this.#key).update(canonical(fields)).digest('hex'),file=this.file(p);
   await mkdir(dirname(file),{recursive:true});
   if(!sameProject(await this.project(),p)){results.push({task,ok:false,reason:'PROJECT_CHANGED'});continue;}
   check();await appendFile(file,JSON.stringify({...fields,mac})+'\n');
   results.push(sameProject(await this.project(),p)?{task,ok:true}:{task,ok:false,reason:'PROJECT_CHANGED'});
   }catch{results.push({task,ok:false,reason:'APPROVAL_UNAVAILABLE'});}
  }
  return results;
 }
 async verify(input:unknown):Promise<Verification>{
  if(!object(input)||!Number.isSafeInteger(input.task)||Number(input.task)<1||typeof input.dir!=='string'||!/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.dir)||typeof input.hashDigest!=='string'||!/^[a-f0-9]{64}$/.test(input.hashDigest))return {ok:false,reason:'INVALID_REQUEST'};
  const p=await this.project();if(!p)return {ok:false,reason:'NOT_FOUND'};
  let latest:Verification|undefined,reason='INVALID_RECORD';
  try{
   const stream=createReadStream(this.file(p),{encoding:'utf8'}),lines=createInterface({input:stream,crlfDelay:Infinity});
   try{for await(const line of lines){
    if(line.length>4096)continue;
    try{
     const value:unknown=JSON.parse(line);
     if(!object(value)||value.task!==input.task||value.dir!==input.dir||value.hashDigest!==input.hashDigest)continue;
     reason='INVALID_RECORD';
     if(value.launch!==this.launch||value.generation!==p.generation||value.v!==1||typeof value.nonce!=='string'||typeof value.mac!=='string'||!/^[a-f0-9]{64}$/.test(value.mac))continue;
     const {mac,...fields}=value,expected=createHmac('sha256',this.#key).update(canonical(fields)).digest();
     if(timingSafeEqual(expected,Buffer.from(mac,'hex')))latest={ok:true,nonce:value.nonce};
     else reason='INVALID_MAC';
    }catch{}
   }}finally{lines.close();stream.destroy();}
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')return {ok:false,reason:'UNREADABLE'};}
  if(!sameProject(await this.project(),p))return {ok:false,reason:'PROJECT_CHANGED'};
  return latest??{ok:false,reason};
 }
 async writeEndpoint(port:number){
  const p=await this.project(),root=this.endpointRoot??(p?join(p.projectRoot,'data'):this.dataRoot);if(!root)return;
  await mkdir(root,{recursive:true});this.#endpoint=join(root,'app-endpoint.json');await writeFile(this.#endpoint,JSON.stringify({port,launch:this.launch}));
 }
 async removeEndpoint(){
  if(!this.#endpoint)return;
  try{if(JSON.parse(await readFile(this.#endpoint,'utf8')).launch===this.launch)await unlink(this.#endpoint);}catch(error){if(!(error instanceof SyntaxError)&&(error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 }
}
