import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { SupervisorRequest, SupervisorRequestsResponse } from '../shared/supervisor.js';

export class SupervisorRequestError extends Error {
  constructor(readonly status:number) {super('REQUEST_INBOX');}
}
export class SupervisorRequests {
  private queue:Promise<unknown>=Promise.resolve();
  constructor(private file:string) {}
  private serialize<T>(operation:()=>Promise<T>):Promise<T> {
    const next=this.queue.then(operation);this.queue=next.catch(()=>{});return next;
  }
  private async read():Promise<SupervisorRequestsResponse> {
    try {
      const value=JSON.parse(await readFile(this.file,'utf8'));
      if(!value || !Array.isArray(value.requests))throw new Error('Invalid inbox');
      return value;
    } catch(error) {if((error as NodeJS.ErrnoException).code==='ENOENT')return {requests:[]};throw error;}
  }
  private async write(value:SupervisorRequestsResponse) {
    await mkdir(dirname(this.file),{recursive:true});
    const temporary=this.file+'.'+randomUUID()+'.tmp';
    try {await writeFile(temporary,JSON.stringify(value),{encoding:'utf8',mode:0o600});await rename(temporary,this.file);}
    finally {await rm(temporary,{force:true});}
  }
  list() {return this.serialize(()=>this.read());}
  add(text:unknown):Promise<SupervisorRequest> {
    return this.serialize(async()=>{
      if(typeof text!=='string' || !text.trim() || text.trim().length>4000)throw new SupervisorRequestError(400);
      const value=await this.read();
      if(value.requests.length>=50)throw new SupervisorRequestError(409);
      const request={id:randomUUID(),at:new Date().toISOString(),text:text.trim()};
      value.requests.push(request);await this.write(value);return request;
    });
  }
  delete(id:string) {
    return this.serialize(async()=>{
      const value=await this.read(),index=value.requests.findIndex(request=>request.id===id);
      if(index===-1)throw new SupervisorRequestError(404);
      value.requests.splice(index,1);await this.write(value);
      return {ok:true};
    });
  }
}
