import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {dirname,join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {RuntimeManager} from '../backend/runtime.js';
import {createWorldServer} from '../backend/server.js';
import {WorldStore} from '../backend/store.js';
import {SupervisorFeed} from '../backend/supervisor-feed.js';

const current='11111111-1111-4111-8111-111111111111';
const previous='11111111-1111-4111-8111-111111111112';
const other='11111111-1111-4111-8111-111111111113';
const unknown='11111111-1111-4111-8111-111111111114';
const thread='22222222-2222-4222-8222-222222222222';
const secondThread='22222222-2222-4222-8222-222222222223';
const otherThread='22222222-2222-4222-8222-222222222224';
const tasks='/api/supervisor/tasks';
const desk=(id:number|string)=>`/api/workplace/desks/${id}/history`;
const task=(dir:string)=>`${tasks}/${dir}/history`;
const jsonl=(rows:unknown[])=>rows.map(row=>JSON.stringify(row)+'\n').join('');
const messages=Array.from({length:101},(_,i)=>`synthetic message ${i+1}`);
const reviewSummary={status:'REVIEW_PENDING',codexThread:thread,agyConversation:other,checks:[],qa:null};
const reviewDiff='synthetic diff\n';
function signedTurn(threadId:string,secret:string){
  const event={type:'agent-turn-complete' as const,threadId,turnId:randomUUID()};
  const nonce=randomUUID(),at=Date.now();
  const proof=createHmac('sha256',secret).update(nonce+':'+at+':'+JSON.stringify(event)).digest('hex');
  return {event,nonce,at,proof};
}

async function fixture(t:TestContext, dynamic=false, codexDesks=false){
  const root=await mkdtemp(join(await realpath('.'),'.session-history-api-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const roots={claude:join(root,'claude'),codex:join(root,'codex')};
  const supervisorDir=join(root,'supervisor-poc');
  const write=async(file:string,text:string)=>{
    await mkdir(dirname(file),{recursive:true});
    await writeFile(file,text);
  };
  const claude=(id:string,texts:string[])=>write(join(roots.claude,'projects','x',id+'.jsonl'),
    jsonl(texts.map(content=>({type:'user',message:{content},cwd:root}))));
  await claude(current,messages);
  await claude(previous,['previous message']);
  await claude(other,['other desk message']);
  const codex=(id:string,texts:string[])=>write(join(roots.codex,'sessions','2026','01','02',`rollout-2026-01-02T00-00-00-${id}.jsonl`),
    jsonl(texts.map(text=>({type:'response_item',payload:{type:'message',role:'assistant',
      content:[{type:'output_text',text}],cwd:root}}))));
  await codex(thread,messages);
  const summaries={review:reviewSummary,agy:{agyConversation:other},'no-id':{},unlisted:reviewSummary};
  for(const [dir,summary] of Object.entries(summaries)){
    await write(join(supervisorDir,dir,'run','summary.json'),JSON.stringify(summary));
  }
  const index=(dirs:string[])=>jsonl(dirs.map((dir,i)=>({dir,task:i+1,action:'created'})));
  await write(join(supervisorDir,'tasks.jsonl'),index(['review','agy','no-id','alias']));
  await write(join(supervisorDir,'review','run','review.diff'),reviewDiff);
  await write(join(supervisorDir,'dispatch.mjs'),'');
  await write(join(root,'next','supervisor-poc','dispatch.mjs'),'');

  const ptys:{secret:string|undefined;exit?: (event:{exitCode:number})=>void}[]=[];
  const runtime=new RuntimeManager(codexDesks?{
    providers:[{id:'codex',name:'Codex',file:process.execPath,args:['--dangerously-bypass-approvals-and-sandbox']}],
    usageLimits:{spawn:()=>{throw Error('fixture has no Codex limits process');}},
    spawn:(_file,_args,options)=>{
      const pty:typeof ptys[number]={secret:options.env.AGENT_WORLD_EVENT_SECRET};
      ptys.push(pty);
      return {write(){},resize(){},kill(){},onData:()=>({dispose(){}}),onExit(fn){pty.exit=fn;return {dispose(){}};}};
    },
  }:{providers:[]});
  t.after(async()=>{runtime.close();await runtime.cleanup();});
  const launch=async(deskId:number)=>{
    const previousHome=process.env.CODEX_HOME;
    process.env.CODEX_HOME=roots.codex;
    try{
      const terminal=await runtime.launch({provider:'codex',cwd:root,deskId,key:randomUUID()});
      const pty=ptys.at(-1)!;
      return {terminal,secret:pty.secret,exit:()=>pty.exit!({exitCode:0})};
    }finally{
      if(previousHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previousHome;
    }
  };
  if(codexDesks)await runtime.initialize();
  const snapshot=runtime.snapshot();
  const desks=snapshot.desks;
  Object.assign(desks[1],{provider:'claude-code',claudeSessionId:current,previousClaudeSessionIds:[previous],projectCwd:root});
  Object.assign(desks[2],{provider:'claude-code',claudeSessionId:other});
  Object.assign(desks[3],{provider:'codex'});
  Object.assign(desks[4],{provider:'antigravity'});
  Object.assign(desks[5],{provider:'claude-code'});
  const actualSnapshot=runtime.snapshot.bind(runtime);
  const runtimeSnapshot=t.mock.method(runtime,'snapshot',codexDesks?actualSnapshot:()=>structuredClone(snapshot));
  const server=createWorldServer({store:new WorldStore(),runtime,sessionHistoryRoots:roots,
    ...(dynamic?{}:{supervisorDir})});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  await server.supervisorReady();
  const {port}=server.address() as {port:number};

  // A raw request keeps dot segments intact for the route guard.
  const send=(path:string,headers:Record<string,string>={},method='GET',payload?:string)=>new Promise<{
    status:number; body:any; cache:string|undefined;
  }>((resolve,reject)=>{
    request({hostname:'127.0.0.1',port,path,method,headers},async res=>{
      try{
        let text='';
        for await(const chunk of res.setEncoding('utf8'))text+=chunk;
        assert.ok(!text.includes(JSON.stringify(root).slice(1,-1)),'response includes the fixture root');
        resolve({status:res.statusCode!,body:JSON.parse(text),cache:res.headers['cache-control']});
      }catch(error){reject(error);}
    }).on('error',reject).end(payload);
  });
  const {token}= (await send('/api/bootstrap')).body;
  const auth={'X-Agent-World-Token':token};
  const get=(path:string)=>send(path,auth);
  const notify=(terminalId:string,threadId:string,secret:string)=>{
    const {event,nonce,at,proof}=signedTurn(threadId,secret);
    return send('/api/hooks/activity',{'Content-Type':'application/json',
      'X-Agent-World-Event-Terminal':terminalId,'X-Agent-World-Event-Nonce':nonce,
      'X-Agent-World-Event-At':String(at),'X-Agent-World-Event-Proof':proof},'POST',JSON.stringify(event));
  };
  return {root,supervisorDir,runtime,runtimeSnapshot,snapshot,server,send,get,auth,codex,launch,notify,actualSnapshot,
    disableNotify:()=>write(join(roots.codex,'config.toml'),'notify = ["existing"]\n')};
}

test('history routes require the token and GET and preserve Host and Origin checks',async t=>{
  const {send,auth}=await fixture(t);
  for(const [path,missing] of [[desk(1),desk(99)],[task('review'),task('unlisted')]]){
    for(const headers of [{},{'X-Agent-World-Token':'wrong'}] as Record<string,string>[]){
      const denied=await send(path,headers);
      assert.equal(denied.status,403);
      assert.ok(!Object.hasOwn(denied.body,'entries'));
      assert.deepEqual(await send(missing,headers),denied);
    }
    assert.equal((await send(path,auth,'POST')).status,405);
    for(const headers of [{Host:'example.test'},{Origin:'https://example.test'}] as Record<string,string>[]){
      const denied=await send(path,{...headers,...auth});
      const existing=await send('/api/snapshot',headers);
      assert.equal(denied.status,403);
      assert.deepEqual(denied.body,existing.body);
    }
  }
});

test('history rejects invalid queries, desk IDs and unregistered task directories',async t=>{
  const {supervisorDir,get}=await fixture(t);
  assert.equal((await get(task('unlisted'))).status,404);
  for(const dir of ['../review','review/../review','%2e%2e','review%2f..'])assert.equal((await get(task(dir))).status,400);
  await symlink(join(supervisorDir,'unlisted'),join(supervisorDir,'alias'),process.platform==='win32'?'junction':'dir');
  const alias=await get(task('alias'));
  assert.equal(alias.status,403);
  assert.ok(!Object.hasOwn(alias.body,'entries'));
  for(const id of ['00','01','-1','1.0','1.5','1e0','abc','','%31','1%0a','9007199254740992'])assert.equal((await get(desk(id))).status,400);
  for(const path of [desk(1),task('review')]){
    for(const query of ['cursor=a&cursor=b','session=a&session=b','cursor='+'a'.repeat(8193)]){
      const result=await get(path+'?'+query);
      assert.equal(result.status,400);
      assert.ok(!Object.hasOwn(result.body,'entries'));
    }
  }
});

test('desk history accepts desk ID 0 with a stored Claude session',async t=>{
  const {get,snapshot}=await fixture(t);
  Object.assign(snapshot.desks[0],{provider:'claude-code',claudeSessionId:current});
  const result=await get(desk(0));
  assert.equal(result.status,200);
  assert.equal(result.body.status,'ok');
});

test('Claude history only selects IDs stored on the requested desk',async t=>{
  const {get}=await fixture(t);
  const previousPage=await get(desk(1)+'?session='+previous);
  assert.equal(previousPage.status,200);
  assert.deepEqual(previousPage.body.entries,[{kind:'user',text:'previous message'}]);
  const denied=await get(desk(1)+'?session='+other);
  assert.equal(denied.status,404);
  assert.ok(!Object.hasOwn(denied.body,'entries'));
  assert.deepEqual(await get(desk(1)+'?session='+unknown),denied);
  assert.equal((await get(desk(99))).status,404);
});

test('desk and task history return no-store pages with a continuation cursor',async t=>{
  const {get}=await fixture(t);
  for(const [path,kind] of [[desk(1),'user'],[task('review'),'assistant']]){
    const first=await get(path);
    assert.equal(first.status,200);
    assert.equal(first.cache,'no-store');
    assert.equal(first.body.status,'ok');
    assert.deepEqual(first.body.entries,messages.slice(0,100).map(text=>({kind,text})));
    assert.equal(first.body.done,false);
    assert.ok(first.body.cursor);
    const second=await get(path+'?cursor='+encodeURIComponent(first.body.cursor));
    assert.equal(second.status,200);
    assert.equal(second.cache,'no-store');
    assert.deepEqual(second.body,{status:'ok',entries:[{kind,text:messages[100]}],cursor:null,done:true});
  }
});

test('history reports missing bindings and unsupported agents without entries',async t=>{
  const {get}=await fixture(t);
  for(const [path,status] of [[desk(3),'no-id'],[desk(4),'unsupported'],[desk(5),'no-id'],
    [task('agy'),'unsupported'],[task('no-id'),'no-id']]){
    const response=await get(path);
    assert.equal(response.status,200);
    assert.equal(response.body.status,status);
    assert.equal(typeof response.body.message,'string');
    assert.ok(!Object.hasOwn(response.body,'entries'));
  }
});

test('Codex desk history selects only threads observed by its current notify-enabled PTY',async t=>{
  const {get,codex,launch,notify,disableNotify}=await fixture(t,false,true);
  await codex(secondThread,['second thread message']);
  await codex(otherThread,['other desk thread message']);
  const first=await launch(3),otherDesk=await launch(6);
  assert.equal(first.terminal.notifySupported,true);
  assert.ok(first.secret);
  assert.ok(otherDesk.secret);
  const noId=async(id:number)=>{
    const response=await get(desk(id));
    assert.equal(response.status,200);
    assert.equal(response.body.status,'no-id');
    assert.ok(!Object.hasOwn(response.body,'entries'));
  };
  await noId(3);
  assert.equal((await notify(first.terminal.id,thread,'wrong-key')).status,403);
  await noId(3);
  assert.equal((await notify(first.terminal.id,'not-a-session-uuid',first.secret)).status,200);
  await noId(3);

  assert.equal((await notify(first.terminal.id,thread,first.secret)).status,200);
  const firstPage=await get(desk(3));
  assert.equal(firstPage.status,200);
  assert.equal(firstPage.body.status,'ok');
  assert.deepEqual(firstPage.body.entries,messages.slice(0,100).map(text=>({kind:'assistant',text})));
  assert.equal((await notify(first.terminal.id,secondThread,first.secret)).status,200);
  assert.equal((await notify(otherDesk.terminal.id,otherThread,otherDesk.secret)).status,200);
  assert.deepEqual((await get(desk(3))).body,{status:'ok',entries:[{kind:'assistant',text:'second thread message'}],cursor:null,done:true});
  assert.deepEqual((await get(desk(3)+'?session='+thread)).body,firstPage.body);
  for(const [id,deniedThread] of [[3,unknown],[3,otherThread],[6,thread]]){
    const denied=await get(desk(id)+'?session='+deniedThread);
    assert.equal(denied.status,404);
    assert.ok(!Object.hasOwn(denied.body,'entries'));
  }

  first.exit();
  await noId(3);
  assert.equal((await get(desk(3)+'?session='+thread)).status,404);
  const replacement=await launch(3);
  assert.notEqual(replacement.terminal.id,first.terminal.id);
  await noId(3);
  assert.equal((await get(desk(3)+'?session='+secondThread)).status,404);

  await disableNotify();
  const unsupported=await launch(7);
  assert.equal(unsupported.terminal.notifySupported,false);
  assert.equal((await notify(unsupported.terminal.id,thread,'unused-key')).status,403);
  await noId(7);
});

test('Codex desk history discards a page when the default thread or current PTY changes during the read',async t=>{
  const {get,launch,notify,runtime,runtimeSnapshot,actualSnapshot}=await fixture(t,false,true);
  const {terminal,secret,exit}=await launch(3);
  assert.ok(secret);
  assert.equal((await notify(terminal.id,thread,secret)).status,200);
  const assertChanged=async(change:()=>void)=>{
    let first=true;
    runtimeSnapshot.mock.mockImplementation(()=>{
      const snapshot=actualSnapshot();
      if(first){first=false;queueMicrotask(change);}
      return snapshot;
    });
    const response=await get(desk(3));
    assert.equal(response.status,200);
    assert.equal(response.body.status,'changed');
    assert.ok(!Object.hasOwn(response.body,'entries'));
  };
  await assertChanged(()=>{
    const {event,nonce,at,proof}=signedTurn(secondThread,secret);
    runtime.activity.receive(terminal.id,nonce,at,proof,event);
  });
  assert.equal((await notify(terminal.id,thread,secret)).status,200);
  await assertChanged(exit);
});

test('desk history discards a page when the selected binding changes during the read',async t=>{
  const {get,runtimeSnapshot,snapshot}=await fixture(t);
  const before=structuredClone(snapshot);
  const after=structuredClone(snapshot);
  after.desks[1].claudeSessionId=other;
  let reads=0;
  runtimeSnapshot.mock.mockImplementation(()=>reads++===0?before:after);
  const response=await get(desk(1));
  assert.equal(response.status,200);
  assert.equal(response.body.status,'changed');
  assert.ok(!Object.hasOwn(response.body,'entries'));
});

test('task history discards a page when the Supervisor project changes during the read',async t=>{
  const {get,root,runtime,snapshot,server}=await fixture(t,true);
  const original=SupervisorFeed.prototype.historyTarget;
  assert.equal(typeof original,'function');
  t.mock.method(SupervisorFeed.prototype,'historyTarget',async function(this:SupervisorFeed,dir:string){
    const target=await original.call(this,dir);
    snapshot.desks[1].projectCwd=join(root,'next');
    runtime.events.emit('change');
    await server.supervisorReady();
    return target;
  });
  const response=await get(task('review'));
  assert.equal(response.status,409);
  assert.ok(!Object.hasOwn(response.body,'entries'));
});

test('task history rejects a project change while Supervisor replacement is deferred',async t=>{
  const {get,root,runtime,snapshot,server}=await fixture(t,true);
  assert.ok(server.supervisorActions);
  t.mock.method(server.supervisorActions,'hasRunning',()=>true);
  snapshot.desks[1].projectCwd=join(root,'next');
  runtime.events.emit('change');
  await server.supervisorReady();
  const response=await get(task('review'));
  assert.equal(response.status,409);
  assert.ok(!Object.hasOwn(response.body,'entries'));
});

test('task detail and diff retain their existing response contracts',async t=>{
  const {get}=await fixture(t);
  const detail=await get(tasks+'/review');
  assert.equal(detail.status,200);
  assert.deepEqual(detail.body,{
    task:{id:1,dir:'review',title:null,agent:'codex',status:'REVIEW_PENDING',active:null,approved:false,
      rework:null,seconds:null,tokens:null,lastEventAt:null,
      progress:{phase:null,phaseLabel:'리뷰 대기',state:'waiting',nextActions:['review']}},
    summary:reviewSummary,events:[],timeline:[],checks:[],qa:null,reviewDiffBytes:Buffer.byteLength(reviewDiff),
  });
  const diff=await get(tasks+'/review/diff');
  assert.equal(diff.status,200);
  assert.deepEqual(diff.body,{text:reviewDiff,truncated:false,bytes:Buffer.byteLength(reviewDiff)});
});
