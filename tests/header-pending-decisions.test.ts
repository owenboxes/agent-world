import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RuntimeManager} from '../backend/runtime.js';
import {createWorldServer} from '../backend/server.js';
import {WorldStore} from '../backend/store.js';
import {UserApproval} from '../backend/user-approval.js';

test('HC-2 Supervisor lock files count as pending and check failures propagate',async t=>{
 const projectRoot=await mkdtemp(join(tmpdir(),'header-pending-'));
 const supervisorDir=join(projectRoot,'supervisor-poc'),locks=join(supervisorDir,'locks');
 await mkdir(supervisorDir);
 const runtime=new RuntimeManager({providers:[]});
 let pending!:()=>Promise<boolean>;
 runtime.setPendingDecisions=check=>{pending=()=>check(null);};
 const userApproval=new UserApproval(async()=>null);
 const server=createWorldServer({store:new WorldStore(),runtime,supervisorDir,projectRoot,userApproval});
 t.after(async()=>{server.close();runtime.close();await rm(projectRoot,{recursive:true,force:true});});
 assert.equal(await pending(),false);
 const queue=join(supervisorDir,'queue.json');
 const empty={running:[],items:[],blocked:[],done:[],failed:[],interrupted:[]};
 for(const entries of [
  {running:[{id:1,dir:'one',agent:'codex'}]},
  {items:[{id:2,dir:'two',agent:'codex',status:'queued'}]},
  {items:[{id:3,dir:'three',agent:'agy',status:'queued',delegate:true}]},
  {items:[{id:3,dir:'three',agent:'agy',status:'delegate'}]},
  {blocked:[{task:4,reason:'NEEDS_USER'}]},
 ]){
  await writeFile(queue,JSON.stringify({...empty,...entries}));
  assert.equal(await pending(),true,JSON.stringify(entries));
 }
 await writeFile(queue,JSON.stringify({...empty,items:[{id:1,status:'done'}]}));
 assert.equal(await pending(),false);
 await writeFile(queue,JSON.stringify(empty));
 assert.equal(await pending(),false);
 await writeFile(queue,'{');
 await assert.rejects(pending(),SyntaxError);
 await rm(queue);
 await mkdir(queue);
 await assert.rejects(pending());
 await rm(queue,{recursive:true});
 await mkdir(join(locks,'folder.json'),{recursive:true});
 await writeFile(join(locks,'not-a-lock.txt'),'');
 assert.equal(await pending(),false);
 await writeFile(join(locks,'active.json'),'{}');
 assert.equal(await pending(),true);
 await rm(locks,{recursive:true});
 await writeFile(locks,'');
 await assert.rejects(pending(),{code:'ENOTDIR'});
 await rm(locks);
 userApproval.pending=async()=>{throw Error('fixture approval check failed');};
 await assert.rejects(pending(),/fixture approval check failed/);
});
