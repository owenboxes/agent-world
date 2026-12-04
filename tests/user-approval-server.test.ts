import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {request} from 'node:http';
import {approvalFixture} from './approval-fixture.js';
import {createWorldServer} from '../backend/server.js';
import {WorldStore} from '../backend/store.js';
import {UserApproval,hashDigest} from '../backend/user-approval.js';
import {RuntimeManager} from '../backend/runtime.js';
import {EventEmitter} from 'node:events';
test('an endpoint root override preserves the project endpoint through fixture startup and shutdown',async t=>{
 const f=await approvalFixture(t),fixtureRoot=join(f.root,'fixture-data');
 const projectEndpoint=join(f.root,'data','app-endpoint.json'),fixtureEndpoint=join(fixtureRoot,'app-endpoint.json');
 const fixtureApproval=new UserApproval(async()=>({supervisorDir:f.dir,projectRoot:f.root}),undefined,fixtureRoot);
 await f.approvals.writeEndpoint(1234);
 const projectContents=await readFile(projectEndpoint,'utf8');
 assert.deepEqual(JSON.parse(projectContents),{port:1234,launch:f.approvals.launch});
 await fixtureApproval.writeEndpoint(4311);
 assert.equal(await readFile(projectEndpoint,'utf8'),projectContents);
 assert.deepEqual(JSON.parse(await readFile(fixtureEndpoint,'utf8')),{port:4311,launch:fixtureApproval.launch});
 await fixtureApproval.removeEndpoint();
 await assert.rejects(readFile(fixtureEndpoint),{code:'ENOENT'});
 assert.equal(await readFile(projectEndpoint,'utf8'),projectContents);
});
test('HTTP only reads approvals; verification needs no token but retains Host/Origin/body guards',async t=>{
 const f=await approvalFixture(t),server=createWorldServer({store:new WorldStore(),supervisorDir:f.dir,projectRoot:f.root,userApproval:f.approvals});
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,path='/api/supervisor/user-approval/verify';
 const {token}=await (await fetch(base+'/api/bootstrap')).json();
 assert.equal((await fetch(base+'/api/supervisor/approvals')).status,403);
 assert.equal((await fetch(base+'/api/supervisor/approvals',{headers:{'X-Agent-World-Token':token}})).status,200);
 const query={task:1,dir:'one',hashDigest:hashDigest(f.fileHashes)};
 const post=(body=JSON.stringify(query),headers:Record<string,string>={})=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body});
 assert.equal((await (await post()).json()).ok,false);
 assert.equal((await post('{}',{Origin:'https://evil.test'})).status,403);
 const badHost=await new Promise<number>(r=>request(base+path,{method:'POST',headers:{Host:'evil.test'}},res=>{res.resume();r(res.statusCode!);}).end('{}'));assert.equal(badHost,403);
 assert.equal((await post(' '.repeat(4097))).status,413);assert.equal((await post('{')).status,400);
 for(const route of ['/api/supervisor/approvals','/api/supervisor/user-approval','/api/supervisor/approve','/api/workplace/chat/send'])await fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json','X-Agent-World-Token':token},body:JSON.stringify({taskIds:[1],via:'chat',deskId:0,text:'승인',key:'approval-test-key-123'})});
 await assert.rejects(readFile(f.log));
 await f.approvals.approve([1],'button');assert.equal((await (await post()).json()).ok,true);
 await f.approvals.writeEndpoint((server.address() as {port:number}).port);
 const endpoint=join(f.root,'data','app-endpoint.json');assert.deepEqual(JSON.parse(await readFile(endpoint,'utf8')),{port:(server.address() as {port:number}).port,launch:f.approvals.launch});
 await writeFile(endpoint,JSON.stringify({port:1,launch:'other'}));await f.approvals.removeEndpoint();assert.equal(JSON.parse(await readFile(endpoint,'utf8')).launch,'other');
 await f.approvals.writeEndpoint(1234);await f.approvals.removeEndpoint();await assert.rejects(readFile(endpoint));
 await writeFile(endpoint,'invalid');await f.approvals.removeEndpoint();assert.equal(await readFile(endpoint,'utf8'),'invalid');
});
test('a successfully delivered approval phrase through HTTP chat cannot create a user approval',async t=>{
 const f=await approvalFixture(t),store=new WorldStore(),lines:string[]=[];
 const child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),stdin:{write:(line:string)=>{lines.push(line);return true;}},kill:()=>true});
 const runtime=new RuntimeManager({layoutFile:join(f.root,'layout.json'),providers:[{id:'claude-code',name:'Fake',file:process.execPath,args:[]}],spawn:()=>({write(){},resize(){},kill(){},onData:()=>({dispose(){}}),onExit:()=>({dispose(){}})}),chatSpawn:()=>child});
 const server=createWorldServer({store,runtime,supervisorDir:f.dir,projectRoot:f.root,userApproval:f.approvals});
 try{
 await runtime.initialize();const pty=await runtime.launch({provider:'claude-code',cwd:f.root,deskId:0,key:'approval-chat-launch-123'});await runtime.setHeader(0);runtime.stop(pty.id);
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,{token}=await (await fetch(base+'/api/bootstrap')).json();
 const post=(path:string,body:unknown)=>fetch(base+'/api/workplace/chat/'+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:base,'X-Agent-World-Token':token},body:JSON.stringify(body)});
 assert.equal((await post('start',{deskId:0,key:'approval-chat-start-123'})).status,200);
 assert.equal((await post('send',{deskId:0,text:'승인',key:'approval-chat-send-123'})).status,200);
 assert.equal(JSON.parse(lines[0]).message.content,'승인');await assert.rejects(readFile(f.log));
 }finally{
  try{
   if(server.listening){server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
  }finally{runtime.close();await runtime.cleanup();}
 }
});
