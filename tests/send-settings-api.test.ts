import {test} from 'node:test';import assert from 'node:assert/strict';import {WorldStore} from '../backend/store.js';import {createWorldServer} from '../backend/server.js';
test('the obsolete send settings endpoint is absent for reads and authenticated writes',async()=>{
 const store=new WorldStore();
 const server=createWorldServer({store});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${(server.address() as any).port}`,token=(await(await fetch(base+'/api/bootstrap')).json()).token;
 const post=(path:string,body:unknown,auth=token,origin=base)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json','X-Agent-World-Token':auth,Origin:origin},body:JSON.stringify(body)});
 try{
  assert.equal((await fetch(base+'/api/settings/send',{headers:{'X-Agent-World-Token':token}})).status,404);
  assert.equal((await post('/api/settings/send',{enabled:true,confirm:true})).status,404);
  assert.ok(!Object.hasOwn(store.snapshot(),'sendEnabled'));
 }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});
