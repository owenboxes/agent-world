import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWorldServer } from '../backend/server.js';
import { WorldStore } from '../backend/store.js';
import { SupervisorRequests, SupervisorRequestError } from '../backend/supervisor-requests.js';

async function fixture(t:TestContext, enabled=true) {
  const root=await mkdtemp(join(tmpdir(),'aw-requests-')),file=join(root,'inbox.json');
  const server=createWorldServer({store:new WorldStore(),supervisorDir:enabled?root:undefined,supervisorRequestsFile:file});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const {token}=await(await fetch(base+'/api/bootstrap')).json();
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(root,{recursive:true,force:true});});
  const call=(method='GET',body?:unknown,id='',auth=true,origin?:string)=>fetch(base+'/api/supervisor/requests'+(id?'/'+id:''),{method,headers:{'Content-Type':'application/json',...(auth?{'x-agent-world-token':token}:{}),...(origin?{Origin:origin}:{})},body:body===undefined?undefined:JSON.stringify(body)});
  return {root,file,call,inbox:new SupervisorRequests(file)};
}
test('memo add/list/delete persists the atomic inbox shape and trimmed text',async t=>{
  const {call,file,root,inbox}=await fixture(t);
  assert.deepEqual(await(await call()).json(),{requests:[]});
  await inbox.add('  next task  ');
  const {requests}=await(await call()).json();assert.equal(requests.length,1);
  assert.match(requests[0].id,/^[0-9a-f-]{36}$/);assert.ok(Number.isFinite(Date.parse(requests[0].at)));assert.equal(requests[0].text,'next task');
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{requests});assert.deepEqual(await readdir(root),['inbox.json']);
  assert.deepEqual(await inbox.delete(requests[0].id),{ok:true});
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{requests:[]});
  await assert.rejects(inbox.delete(requests[0].id),error=>error instanceof SupervisorRequestError && error.status===404);
});
test('memo validates text, limits concurrent adds to 50 and keeps valid JSON',async t=>{
  const {call,file,inbox}=await fixture(t);
  for(const text of ['', '  ', 'a'.repeat(4001), null, 2])await assert.rejects(inbox.add(text),error=>error instanceof SupervisorRequestError && error.status===400);
  await inbox.add('a'.repeat(4000));
  const responses=await Promise.allSettled(Array.from({length:50},(_,i)=>inbox.add('memo '+i)));
  assert.equal(responses.filter(r=>r.status==='fulfilled').length,49);assert.equal(responses.filter(r=>r.status==='rejected' && r.reason.status===409).length,1);
  const stored=JSON.parse(await readFile(file,'utf8'));assert.equal(stored.requests.length,50);assert.equal(new Set(stored.requests.map((r:{id:string})=>r.id)).size,50);
  assert.equal((await(await call()).json()).requests.length,50);
});
test('HTTP cannot add or delete memos with a valid token',async t=>{
  const {call,inbox}=await fixture(t);const memo=await inbox.add('keep');
  for(const response of [await call('POST',{text:'blocked'}),await call('DELETE',undefined,memo.id)]) {
    assert.equal(response.status,403);assert.deepEqual(await response.json(),{error:'DESKTOP_ONLY'});
  }
  assert.equal((await(await call()).json()).requests.length,1);
});
test('memo endpoints require token and reject foreign origins; disabled routes are 404',async t=>{
  const {call}=await fixture(t);
  for(const method of ['GET','POST','DELETE'])assert.equal((await call(method,method==='POST'?{text:'memo'}:undefined,method==='DELETE'?'id':'',false)).status,403);
  assert.equal((await call('POST',{text:'memo'},'',true,'http://evil.invalid')).status,403);
  const disabled=await fixture(t,false);assert.equal((await disabled.call()).status,404);assert.equal((await disabled.call('POST',{text:'memo'})).status,404);
});
