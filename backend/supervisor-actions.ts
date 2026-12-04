import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readSupervisorQueue } from './supervisor-feed.js';
import { redactTerminal } from './runtime.js';
import { errorClass, type ErrorLog } from './crash-log.js';
import type { SupervisorActionCommand, SupervisorActionResponse, SupervisorActionStarted, SupervisorActionOutput, SupervisorActionSource, SupervisorActionRequest } from '../shared/supervisor.js';
// @ts-expect-error The Supervisor's policy is a plain .mjs module.
import { isExclusive } from '../supervisor-poc/queue.mjs';

export interface SupervisorActionsOptions {
  supervisorDir: string;
  supervisorDispatchFile?: string;
  supervisorNodePath?: string;
  dashboardActionsFile?: string;
  projectRoot?: string;
  isPidAlive?: (pid:number)=>boolean;
  errorLog?: ErrorLog;
}
type Reply = {status:number; body:SupervisorActionStarted | SupervisorActionOutput | {error:string; status?:'PROJECT_BUSY'}};
const commands = new Set(['status','list','verify','rework','recover','recheck']);
const writes = new Set(['verify','rework','recover','recheck']);
const validDir = (dir:unknown):dir is string => typeof dir === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(dir);
function conflicts(dir:string,holder:unknown,owns:unknown) {
  return !validDir(holder) || dir===holder || (owns!==undefined &&
    (!Array.isArray(owns) || !owns.every(scope=>typeof scope==='string'&&scope.length>0) || isExclusive(owns)));
}
function isPidAlive(pid:number):boolean {
  try {process.kill(pid,0);return true;}
  catch(error) {return (error as NodeJS.ErrnoException).code!=='ESRCH';}
}
class ActionError extends Error {
  constructor(readonly status:number, readonly code:string) {super(code);}
}
function tail(text:string) {
  const bytes=Buffer.from(redactTerminal(text));
  let start=Math.max(0,bytes.length-16384);
  while(start<bytes.length && (bytes[start]&0xc0)===0x80)start++;
  return bytes.subarray(start).toString('utf8');
}

export class SupervisorActions {
  private closed=false;
  private writing=false;
  private actions=new Map<string,SupervisorActionResponse>();
  private logQueue:Promise<void>=Promise.resolve();
  private projectRoot:string;
  private pending=0;
  private running=0;
  constructor(private options:SupervisorActionsOptions, private onIdle?:()=>void, private dashboardFiles?:()=>string[]) {this.projectRoot=resolve(options.projectRoot ?? '.');}
  hasRunning() {return this.pending>0 || this.running>0;}
  private idle() {if(!this.hasRunning())this.onIdle?.();}
  close() {this.closed=true;}
  get(id:string):SupervisorActionResponse | undefined {
    const action=this.actions.get(id);return action ? {...action} : undefined;
  }
  private async log(command:string, dir:string|null, result:string, source:SupervisorActionSource) {
    // A shared folder executes once, while each of its project scopes retains its audit file.
    const files=this.dashboardFiles?.()??[this.options.dashboardActionsFile ?? resolve('data/dashboard-actions.jsonl')];
    const line=JSON.stringify({at:new Date().toISOString(),command,dir,result,source})+'\n';
    const pending=this.logQueue.then(async()=>{for(const file of files){await mkdir(dirname(file),{recursive:true});await appendFile(file,line,'utf8');}});
    this.logQueue=pending.catch(()=>{});
    await pending;
  }
  async reject(input:unknown, code:'CANCELLED'|'INVALID_DIR', source:SupervisorActionSource):Promise<Reply> {
    const body=(input && typeof input==='object' ? input : {}) as Record<string,unknown>;
    const command=typeof body.command==='string' && commands.has(body.command) ? body.command : 'invalid';
    await this.log(command,validDir(body.dir)?body.dir:null,'rejected:'+code,source);
    return {status:400,body:{error:code}};
  }
  async confirmationMessage(input:SupervisorActionRequest):Promise<string> {
    const folder=await this.task(input.dir);
    const labels={verify:'검증',rework:'재작업',recover:'복구',recheck:'검사 다시 실행'};
    if(!writes.has(input.command))throw new ActionError(400,'INVALID_COMMAND');
    let message=`${labels[input.command as keyof typeof labels]} (${input.command})\n과제: ${input.dir}`;
    if(input.command==='recover')message+='\n자동 재전송 없음';
    if(input.command==='verify') {
      let tokens:number|undefined;
      try {
        const file=await realpath(join(folder,'run','summary.json')),rel=relative(folder,file);
        if(isAbsolute(rel) || rel==='..' || rel.startsWith('..'+sep))throw new Error();
        const summary=JSON.parse(await readFile(file,'utf8'));
        const value=summary?.tokens?.agy?.input;
        if(typeof value==='number' && Number.isFinite(value) && value>=0)tokens=value;
      } catch { /* Missing or unreadable records do not imply an estimated cost. */ }
      message+=`\nAGY 1회, ${tokens===undefined?'기록 없음':`이전 기록 약 ${tokens}토큰`}`;
    }
    return message;
  }
  private async task(dir:unknown) {
    if(!validDir(dir))throw new ActionError(400,'INVALID_DIR');
    try {
      const root=await realpath(this.options.supervisorDir);
      const folder=await realpath(join(root,dir));
      const task=await realpath(join(folder,'task.json'));
      for(const path of [folder,task]) {
        const rel=relative(root,path);
        if(!rel || isAbsolute(rel) || rel==='..' || rel.startsWith('..'+sep))throw new Error();
      }
      if(!(await stat(task)).isFile())throw new Error();
      return folder;
    } catch {throw new ActionError(400,'INVALID_DIR');}
  }
  private async locked(dir:string,folder:string) {
    const locks=join(this.options.supervisorDir,'locks');
    let entries:Dirent[];
    try {entries=await readdir(locks,{withFileTypes:true});}
    catch(error) {if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;entries=[];}
    const checkPid=this.options.isPidAlive ?? isPidAlive;
    for(const entry of entries) {
      if(entry.isDirectory())continue;
      if(!entry.isFile() || !entry.name.endsWith('.json'))return true;
      let lock:{pid?:unknown;dir?:unknown;owns?:unknown;project?:unknown}|null;
      try {lock=JSON.parse(await readFile(join(locks,entry.name),'utf8'));}
      catch {return true;}
      const pid=lock?.pid;
      if(typeof pid!=='number' || !Number.isInteger(pid) || pid<=0)return true;
      if(!checkPid(pid))continue;
      const held=lock?.dir;
      // The legacy Supervisor reserved the entire project and did not record owns.
      const owns=lock?.owns===undefined&&typeof lock?.project==='string'?['.']:lock?.owns;
      if(typeof held!=='string'||relative(folder,held)===''||conflicts(dir,basename(held).toLowerCase(),owns))return true;
    }
    try {
      const queue=await readSupervisorQueue(this.options.supervisorDir);
      return queue?.running.some(item=>conflicts(dir,item.dir,item.owns))??false;
    } catch {return true;}
  }
  async submit(input:unknown, source:SupervisorActionSource='http-read'):Promise<Reply> {
    this.pending++;
    try {return await this.execute(input,source);}
    finally {this.pending--;this.idle();}
  }
  private async execute(input:unknown, source:SupervisorActionSource):Promise<Reply> {
    const body=(input && typeof input==='object' ? input : {}) as Record<string,unknown>;
    const command=typeof body.command==='string' && commands.has(body.command) ? body.command as SupervisorActionCommand : null;
    const dir=validDir(body.dir) ? body.dir : null;
    let reserved=false, temporary:string|undefined, handedOff=false;
    let result='rejected:INTERNAL';
    let reply:Reply;
    try {
      if(this.closed)throw new ActionError(503,'CLOSED');
      if(!command)throw new ActionError(400,'INVALID_COMMAND');
      const write=writes.has(command);
      if(write && source!=='desktop-dialog')throw new ActionError(403,'DESKTOP_ONLY');
      if(write && body.confirmed!==true)throw new ActionError(400,'CONFIRM_REQUIRED');
      if(command==='rework' && (typeof body.feedback!=='string' || !body.feedback.trim() || body.feedback.trim().length>20000))throw new ActionError(400,'INVALID_FEEDBACK');
      // Reserve synchronously before path and lock I/O, including concurrent different dirs.
      if(write) {
        if(this.writing)throw new ActionError(409,'PROJECT_BUSY');
        this.writing=true;reserved=true;
      }
      const args:string[]=[];
      if(command!=='list' || body.dir!==undefined) {
        const folder=await this.task(body.dir);
        if(command!=='list')args.push(folder);
      }
      if(command==='rework') {
        temporary=await mkdtemp(join(tmpdir(),'aw-feedback-'));
        const file=join(temporary,'feedback.txt');
        await writeFile(file,(body.feedback as string).trim(),{encoding:'utf8',mode:0o600});args.push(file);
      }
      if(write && await this.locked(dir!,args[0]))throw new ActionError(409,'PROJECT_BUSY');
      const action:SupervisorActionResponse={state:'running',exitCode:null,output:''};
      const actionId=randomUUID();
      // No await between this check and spawn: shutdown cannot create a late child.
      if(this.closed)throw new ActionError(503,'CLOSED');
      const child=spawn(this.options.supervisorNodePath ?? process.execPath,[this.options.supervisorDispatchFile ?? resolve('supervisor-poc/dispatch.mjs'),command,...args],{shell:false,windowsHide:true,cwd:this.projectRoot,stdio:['ignore','pipe','pipe'],...(process.versions.electron?{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}}:{})});
      handedOff=true;
      this.running++;
      this.actions.set(actionId,action);
      while(this.actions.size>32)this.actions.delete(this.actions.keys().next().value!);
      let output:Buffer=Buffer.alloc(0),timedOut=false,discardWord=false;
      const collect=(incoming:Buffer)=>{
        let chunk=incoming;
        if(discardWord) {
          const boundary=chunk.findIndex(byte=>byte===32 || (byte>=9 && byte<=13));
          if(boundary<0)return;
          chunk=chunk.subarray(boundary+1);discardWord=false;
        }
        output=Buffer.concat([output,chunk]);
        if(output.length>65536) {
          const kept=output.subarray(-65536),newline=kept.indexOf(10);
          if(newline>=0)output=Buffer.from(kept.subarray(newline+1));
          else {
            const boundary=kept.findIndex(byte=>byte===32 || (byte>=9 && byte<=13));
            discardWord=boundary<0;
            output=boundary<0?Buffer.alloc(0):Buffer.from(kept.subarray(boundary+1));
          }
        }
        action.output=tail(output.toString('utf8'));
      };
      child.stdout.on('data',collect);child.stderr.on('data',collect);
      const completion=new Promise<void>(accept=>{
        let timer:ReturnType<typeof setTimeout>|undefined;
        let failed=false;
        child.once('error',()=>{failed=true;});
        child.once('close',async code=>{
          clearTimeout(timer);
          try {if(temporary)await rm(temporary,{recursive:true,force:true,maxRetries:3});}
          catch { /* Cleanup failures must not crash the server or strand the write reservation. */ }
          finally {
            output=Buffer.alloc(0);
            action.exitCode=failed ? -1 : code;
            if(write) {
              try {await this.log(command,dir,`exit:${action.exitCode ?? -1}`,source);}
              catch(e) {this.options.errorLog?.('supervisor-actions.exit-log',errorClass(e));}
            }
            if(reserved)this.writing=false;
            action.state='exited';this.running--;accept();this.idle();
          }
        });
        if(!write)timer=setTimeout(()=>{timedOut=true;child.kill();},20000);
      });
      if(write) {result='started';reply={status:202,body:{actionId}};}
      else {
        await completion;
        result=timedOut ? 'rejected:TIMEOUT' : `exit:${action.exitCode ?? -1}`;
        reply=timedOut ? {status:504,body:{error:'TIMEOUT'}} : {status:200,body:{exitCode:action.exitCode,output:action.output}};
      }
    } catch(error) {
      const failure=error instanceof ActionError ? error : new ActionError(500,'INTERNAL');
      result='rejected:'+failure.code;
      reply={status:failure.status,body:{error:failure.code,...(failure.code==='PROJECT_BUSY'?{status:'PROJECT_BUSY' as const}:{})}};
    } finally {
      if(!handedOff) {
        if(reserved)this.writing=false;
        if(temporary)await rm(temporary,{recursive:true,force:true});
      }
    }
    await this.log(command ?? 'invalid',dir,result,source);
    return reply;
  }
}
