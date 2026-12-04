import * as filesystem from 'node:fs/promises';
import {constants} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {isAbsolute,join,relative,sep} from 'node:path';

export interface AutoApproveState {available:boolean;enabled:boolean;reason?:string}
export const supervisorUnavailable='Supervisor가 꺼져 있어 자동 승인을 쓸 수 없어요';
const unsafeReason='자동 승인 파일 위치를 확인해 주세요.';
export function parseAutoApprove(bytes:Buffer):boolean {
 if(bytes.length>4096)return false;
 try{const value=JSON.parse(bytes.toString('utf8'));return value?.enabled===true;}catch{return false;}
}
export function insideProject(root:string,path:string){const rel=relative(root,path);return !isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep);}
export class AutoApprove {
 private queue:Promise<unknown>=Promise.resolve();
 private fs:typeof filesystem;
 constructor(private projectRoot:()=>string|undefined|Promise<string|undefined>,private options:{fs?:typeof filesystem;now?:()=>Date}={}){this.fs=options.fs??filesystem;}
 private async paths(projectRoot:string,create=false){
  const root=await this.fs.realpath(projectRoot),data=join(root,'data');
  const check=async(path:string,directory=false)=>{
   try{const info=await this.fs.lstat(path);if(info.isSymbolicLink()||!(directory?info.isDirectory():info.isFile())||!insideProject(root,await this.fs.realpath(path)))throw Error(unsafeReason);}
   catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  };
  await check(data,true);
  if(create){await this.fs.mkdir(data,{recursive:true});await check(data,true);}
  const file=join(data,'auto-approve.json'),log=join(data,'auto-approve-log.jsonl');
  await check(file);await check(log);return {file,log,data,check};
 }
 private async read(file:string){
  try{const handle=await this.fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
   try{const info=await handle.stat();if(!info.isFile()||info.size>4096)return false;const buffer=Buffer.alloc(4097);let length=0;
    while(length<buffer.length){const {bytesRead}=await handle.read(buffer,length,buffer.length-length,null);if(!bytesRead)break;length+=bytesRead;}
    return parseAutoApprove(buffer.subarray(0,length));
   }finally{await handle.close();}
  }catch{return false;}
 }
 async snapshot():Promise<AutoApproveState>{
  await this.queue.catch(()=>{});const root=await this.projectRoot();
  if(!root)return {available:false,enabled:false,reason:supervisorUnavailable};
  try{const {file}=await this.paths(root);return {available:true,enabled:await this.read(file)};}
  catch{return {available:false,enabled:false,reason:unsafeReason};}
 }
 update(enabled:boolean):Promise<void>{
  const result=this.queue.catch(()=>{}).then(async()=>{
   if(typeof enabled!=='boolean')throw Error('자동 승인 설정을 확인해 주세요.');
   const root=await this.projectRoot();if(!root)throw Error(supervisorUnavailable);
   let paths=await this.paths(root);if(await this.read(paths.file)===enabled)return;
   paths=await this.paths(root,true);
   const at=(this.options.now?.()??new Date()).toISOString(),tmp=join(paths.data,`auto-approve-${randomUUID()}.tmp`);
   try{
    await this.fs.writeFile(tmp,JSON.stringify({enabled,changedAt:at}),{flag:'wx',mode:0o600});
    await this.paths(root);await paths.check(tmp);
    await this.fs.rename(tmp,paths.file);
    await this.paths(root);
    const log=await this.fs.open(paths.log,constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
    try{await log.writeFile(JSON.stringify({at,enabled})+'\n','utf8');}finally{await log.close();}
   }finally{await this.fs.unlink(tmp).catch(()=>{});}
  });this.queue=result;return result;
 }
}
