import {spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import type {ProviderId} from '../shared/workplace.js';

export interface OnboardingState {selectedAgents:ProviderId[];firstSetupCompleted:boolean}
type StateResult={ok:true;state:OnboardingState|null}|{ok:false;error:'corrupt'|'invalid'};
type AuthOperation='status'|'login'|'logout';
type AuthStatus={status:'authenticated'|'loggedOut'|'unknown'|'unavailable';expiresAt?:string;error?:'timeout'};
type AuthResult=({ok:true;provider:ProviderId;action?:'guide'|'terminal';guide?:'agy-logout-manual'}&AuthStatus)|{ok:false;error:'busy'};
interface AuthProcess extends EventEmitter {stdout:EventEmitter;stderr:EventEmitter;kill():boolean}
export type AuthSpawn=(file:string,args:string[],options:{env:Record<string,string>;shell:false;windowsHide:true;stdio:['ignore','pipe','pipe']})=>AuthProcess;
interface OnboardingOptions {
 gate?:boolean;
 layoutFile?:string;
 provider:(id:ProviderId)=>{file:string|null;args?:string[]}|undefined;
 environment?:()=>Record<string,string>;
 spawn?:AuthSpawn;
 terminalLogin?:()=>Promise<void>;
 terminalBusy?:()=>boolean;
}
const commands={
 'claude-code':{status:['auth','status'],login:['auth','login'],logout:['auth','logout']},
 codex:{status:['login','status'],login:['login'],logout:['logout']},
 antigravity:{status:['models']},
} as const;
const deadlines={status:15000,login:300000,logout:30000};
export function isOnboardingProvider(value:unknown):value is ProviderId{return value==='claude-code'||value==='codex'||value==='antigravity';}
function stateOf(value:unknown):OnboardingState|null{
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 const state=value as Record<string,unknown>;
 if(Object.keys(state).length!==2||!Object.hasOwn(state,'selectedAgents')||!Object.hasOwn(state,'firstSetupCompleted')||typeof state.firstSetupCompleted!=='boolean'||!Array.isArray(state.selectedAgents)||state.selectedAgents.length<1||![...state.selectedAgents].every(isOnboardingProvider)||new Set(state.selectedAgents).size!==state.selectedAgents.length)return null;
 return{selectedAgents:[...state.selectedAgents],firstSetupCompleted:state.firstSetupCompleted};
}
function project(provider:ProviderId,stdout:string,code:number|null):AuthStatus{
 if(provider==='claude-code'){
  try{
   const parsed:unknown=JSON.parse(stdout);
   if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return{status:'unknown'};
   const {loggedIn,loginExpiresAt}=parsed as {loggedIn?:unknown;loginExpiresAt?:unknown};
   if(loggedIn===true)return{status:'authenticated',...(typeof loginExpiresAt==='string'?{expiresAt:loginExpiresAt}:{})};
   if(loggedIn===false)return{status:'loggedOut'};
  }catch{}
  return{status:'unknown'};
 }
 if(provider==='codex'){
  if(/Not logged in/i.test(stdout))return{status:'loggedOut'};
  return{status:code===0&&stdout.includes('Logged in')?'authenticated':'unknown'};
 }
 return{status:code===0?'authenticated':'unknown'};
}

export class Onboarding {
 private readonly onboardingFile?:string;
 private writes:Promise<void>=Promise.resolve();
 private busy=new Set<ProviderId>();
 private children=new Map<ProviderId,{stop:()=>void;closed:Promise<void>}>();
 private stopped=false;
 constructor(private options:OnboardingOptions){
  if(options.layoutFile)this.onboardingFile=join(dirname(options.layoutFile),'onboarding.json');
 }
 async read():Promise<StateResult&{gate:boolean}>{
  return {...await this.readState(),gate:this.options.gate??true};
 }
 private async readState():Promise<StateResult>{
  await this.writes.catch(()=>{});
  if(!this.onboardingFile)return{ok:true,state:null};
  try{
   const state=stateOf(JSON.parse(await readFile(this.onboardingFile,'utf8')));
   return state?{ok:true,state}:{ok:false,error:'corrupt'};
  }catch(error){return (error as NodeJS.ErrnoException).code==='ENOENT'?{ok:true,state:null}:{ok:false,error:'corrupt'};}
 }
 async save(value:unknown):Promise<StateResult>{
  const state=stateOf(value);
  if(!state)return{ok:false,error:'invalid'};
  const file=this.onboardingFile;
  if(!file)throw Error('unavailable');
  const write=this.writes.catch(()=>{}).then(async()=>{
   await mkdir(dirname(file),{recursive:true});
   await writeFile(file+'.tmp',JSON.stringify(state),{encoding:'utf8',mode:0o600});
   await rename(file+'.tmp',file);
  });
  this.writes=write;await write;
  return{ok:true,state};
 }
 async auth(provider:ProviderId,operation:AuthOperation):Promise<AuthResult>{
  if(this.stopped)return{ok:true,provider,status:'unknown'};
  if(this.busy.has(provider)||this.children.has(provider)||provider==='antigravity'&&this.options.terminalBusy?.())return{ok:false,error:'busy'};
  if(provider==='antigravity'&&operation==='logout')return{ok:true,provider,status:'unknown',action:'guide',guide:'agy-logout-manual'};
  this.busy.add(provider);
  try{
   if(provider==='antigravity'&&operation==='login'){
    if(!this.options.provider(provider)?.file||!this.options.terminalLogin)return{ok:true,provider,status:'unavailable'};
    await this.options.terminalLogin();
    return{ok:true,provider,status:'unknown',action:'terminal'};
   }
   if(operation!=='status'){
    await this.run(provider,operation);
    // A killed process must close before its follow-up status can start.
    const previous=this.children.get(provider);
    if(previous){
     const closed=await new Promise<boolean>(resolve=>{
      const timer=setTimeout(()=>resolve(false),deadlines.status);
      void previous.closed.then(()=>{clearTimeout(timer);resolve(true);});
     });
     if(!closed)return{ok:true,provider,status:'unknown',error:'timeout'};
    }
   }
   return{ok:true,provider,...await this.run(provider,'status')};
  }finally{this.busy.delete(provider);}
 }
 private run(provider:ProviderId,operation:AuthOperation):Promise<AuthStatus>{
  if(this.stopped)return Promise.resolve({status:'unknown'});
  const file=this.options.provider(provider)?.file;
  if(!file)return Promise.resolve({status:'unavailable'});
  const args=provider==='antigravity'?commands.antigravity.status:commands[provider][operation];
  return new Promise(resolve=>{
   let child:AuthProcess;
   try{child=(this.options.spawn??spawn)(file,[...args],{env:this.options.environment?.()??{},shell:false,windowsHide:true,stdio:['ignore','pipe','pipe']});}
   catch(error){resolve({status:(error as NodeJS.ErrnoException).code==='ENOENT'?'unavailable':'unknown'});return;}
   let settled=false,bytes=0;let chunks:Buffer[]=[];
   const finish=(result:AuthStatus)=>{if(settled)return;settled=true;clearTimeout(timer);chunks=[];resolve(result);};
   const stop=(result:AuthStatus)=>{finish(result);try{child.kill();}catch{}};
   const timer=setTimeout(()=>stop({status:'unknown',error:'timeout'}),deadlines[operation]);
   let closed!:()=>void;
   const active={stop:()=>stop({status:'unknown'}),closed:new Promise<void>(resolve=>{closed=resolve;})};
   this.children.set(provider,active);
   const collect=(chunk:Buffer|string)=>{
    if(settled)return;
    const buffer=Buffer.from(chunk);bytes+=buffer.length;
    if(bytes>65536){stop({status:'unknown'});return;}
    if(operation==='status')chunks.push(buffer);
   };
   child.stdout.on('data',collect);
   // Authentication output never enters terminal events, usage records or logs.
   child.stderr.on('data',provider==='codex'&&operation==='status'?collect:()=>{});
   child.on('error',(error:NodeJS.ErrnoException)=>{
    stop({status:error.code==='ENOENT'?'unavailable':'unknown'});
   });
   child.once('close',(code:number|null)=>{
    if(this.children.get(provider)===active)this.children.delete(provider);
    closed();
    if(!settled)finish(operation==='status'?project(provider,Buffer.concat(chunks).toString('utf8'),code):{status:'unknown'});
   });
  });
 }
 close(){this.stopped=true;for(const child of this.children.values())child.stop();}
}
