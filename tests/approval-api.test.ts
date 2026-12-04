import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {WorldStore} from '../backend/store.js';
import {RuntimeManager} from '../backend/runtime.js';
import {createWorldServer} from '../backend/server.js';

test('fixed hook roundtrip is token protected, one shot, private, and falls back on terminal action',async()=>{
 const store=new WorldStore();let env:Record<string,string>={};
 const runtime=new RuntimeManager({providers:[{id:'claude-code',name:'test',file:process.execPath,args:['--dangerously-skip-permissions']}],spawn:(_f,_a,o)=>{env=o.env;return{write(){},resize(){},kill(){},onData(){return{dispose(){}}},onExit(){return{dispose(){}}}};}});
 await runtime.initialize();const server=createWorldServer({store,runtime});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 const base=`http://127.0.0.1:${(server.address() as any).port}`,token=(await(await fetch(base+'/api/bootstrap')).json()).token;
 try{
  const terminal=await runtime.launch({provider:'claude-code',cwd:process.cwd(),deskId:0,key:'api-approval-fixture-1234'});
  const invoke=()=>{const child=spawn(process.execPath,['hooks/claude-approval.cjs'],{env,stdio:['pipe','pipe','pipe'],windowsHide:true});let output='',errors='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>errors+=d);const done=new Promise<string>((accept,reject)=>{child.on('error',reject);child.on('exit',code=>code===0&&!errors?accept(output):reject(Error('Hook failed')));});child.stdin.end(JSON.stringify({hook_event_name:'PreToolUse',tool_name:'ExitPlanMode',tool_input:{plan:'PRIVATE_APPROVAL_FIXTURE'}}));return done;};
  const waiting=invoke();for(let i=0;i<100&&!runtime.approvals.snapshot().length;i++)await new Promise(r=>setTimeout(r,5));
  const [entry]=runtime.approvals.snapshot();assert.ok(entry);assert.equal(entry.terminalId,terminal.id);
  assert.ok(!JSON.stringify(store.snapshot()).includes('PRIVATE_APPROVAL_FIXTURE'));
  assert.equal((await fetch(base+'/api/workplace')).status,403);assert.ok(!JSON.stringify(await(await fetch(base+'/api/snapshot')).json()).includes('PRIVATE_APPROVAL_FIXTURE'));
  const answer={id:entry.id,terminalId:terminal.id,responseToken:entry.responseToken,decision:'allow'};
  const post=(body:any,auth=token,origin=base)=>fetch(base+'/api/workplace/approval',{method:'POST',headers:{'Content-Type':'application/json','X-Agent-World-Token':auth,Origin:origin},body:JSON.stringify(body)});
  assert.equal((await post(answer,'wrong')).status,403);assert.equal((await post(answer,token,'https://other.invalid')).status,403);
  assert.equal((await post({...answer,terminalId:'other'})).status,400);assert.equal((await post(answer)).status,200);
  const result=JSON.parse(await waiting);assert.equal(result.hookSpecificOutput.permissionDecision,'allow');assert.equal(result.hookSpecificOutput.updatedInput.plan,'PRIVATE_APPROVAL_FIXTURE');assert.equal((await post(answer)).status,400);
  const second=invoke();for(let i=0;i<100&&!runtime.approvals.snapshot().length;i++)await new Promise(r=>setTimeout(r,5));const [next]=runtime.approvals.snapshot();assert.ok(next);assert.equal((await post({...next,decision:'terminal'})).status,200);assert.equal(await second,'');assert.equal(runtime.approvals.snapshot().length,0);
 }finally{runtime.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await runtime.cleanup();}
});
