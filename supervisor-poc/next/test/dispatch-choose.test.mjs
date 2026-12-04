import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {appServer,runCli,nonce} from './approval-fixture.mjs';

test('choose validates inputs and choice records an answer once',async t=>{
  const root=fs.mkdtempSync(fileURLToPath(new URL('../choice-fixture-',import.meta.url)));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
  const here=path.join(root,'supervisor-poc','next');
  fs.mkdirSync(here,{recursive:true});
  fs.copyFileSync(new URL('../dispatch.mjs',import.meta.url),path.join(here,'dispatch.mjs'));
  fs.copyFileSync(new URL('../queue.mjs',import.meta.url),path.join(here,'queue.mjs'));
  const index=path.join(here,'tasks.jsonl'),original='{"task":12}\n';
  const cli=(...args)=>runCli(here,args);
  const read=file=>JSON.parse(fs.readFileSync(path.join(here,file),'utf8'));
  fs.writeFileSync(index,original);
  for(const args of [
    ['../bad','--question','Q','--options','a|b'], ['pick\n','--question','Q','--options','a|b'],
    ['pick','--question',' ','--options','a|b'], ['pick','--question','x'.repeat(501),'--options','a|b'],
    ...['a','a||b','a| |b','a|b|c|d|e|f','a|'+'x'.repeat(201)].map(value=>['pick','--question','Q','--options',value]),
    ['pick','--question','Q'], ['pick','--question','Q','--question','a|b'],
  ]){
    assert.equal((await cli('choose',...args)).status,2);
    assert.equal(fs.readFileSync(index,'utf8'),original);
    assert.deepEqual(fs.readdirSync(here).sort(),['dispatch.mjs','queue.mjs','tasks.jsonl']);
  }
  const question='어느 쪽?',options=['왼쪽','오른쪽'];
  const asked=await cli('choose','pick','--options',options.join('|'),'--question',question);
  assert.equal(asked.status,0,asked.stderr);
  assert.deepEqual(read('pick/task.json'),{id:13,kind:'choice',agent:'claude',title:question,options});
  assert.deepEqual(read('pick/run/summary.json'),{task:13,status:'CHOICE_PENDING',kind:'choice'});
  assert.equal((await cli('choose','pick','--question','Q','--options','a|b')).status,2);
  let response={ok:false,reason:'NOT_FOUND'};
  const requests=[];
  await appServer(t,root,async(req,res)=>{
    let body='';
    for await(const chunk of req)body+=chunk;
    requests.push({method:req.method,url:req.url,body:JSON.parse(body)});
    res.end(JSON.stringify(response));
  });
  const waiting=await cli('choice','pick');
  assert.equal(waiting.status,3,waiting.stderr);
  assert.equal(waiting.stdout.trim(),'아직 선택 없음');
  assert.deepEqual(requests,[{method:'POST',url:'/api/supervisor/user-choice/verify',body:{
    task:13,dir:'pick',optionsDigest:createHash('sha256').update(JSON.stringify({options,question})).digest('hex')
  }}]);
  const records=['tasks.jsonl','pick/run/summary.json','queue.json'];
  const snapshot=()=>records.map(file=>fs.readFileSync(path.join(here,file),'utf8'));
  const before=snapshot();
  for(const [detail,message] of [
    [undefined,'아직 선택 없음'],
    ['NO_RECORD','아직 선택 없음'],
    ['OTHER_LAUNCH','아직 선택 없음 — 앱 재시작으로 이전 선택 무효, 팝업에서 다시 선택'],
    ['NO_CANDIDATE','아직 선택 없음 — 앱 대기 질문과 불일치(질문 기록·팝업 확인)'],
    ['NO_PROJECT','아직 선택 없음 — 앱에 열린 프로젝트 없음'],
    ['INVALID_RECORD','아직 선택 없음 — 앱 선택 기록 무효, 팝업에서 다시 선택'],
    ['X<script>','아직 선택 없음'],
  ]){
    await t.test(`NOT_FOUND detail ${detail ?? 'absent'}`,async()=>{
      response={ok:false,reason:'NOT_FOUND',...(detail===undefined?{}:{detail})};
      const result=await cli('choice','pick');
      assert.equal(result.status,3,result.stderr);
      assert.equal(result.stdout,message+'\n');
      assert.equal(result.stderr,'');
      assert.equal(result.stdout.includes('X'),false);
      assert.deepEqual(snapshot(),before);
    });
  }
  response={ok:true,choice:2,nonce};
  const results=await Promise.all([cli('choice','pick'),cli('choice','pick')]);
  assert.deepEqual(results.map(r=>r.status).sort(),[0,2]);
  assert.equal(results.find(r=>r.status===0).stdout.trim(),'선택: 2 — 오른쪽');
  assert.deepEqual(read('pick/run/summary.json'),{task:13,status:'CHOICE_ANSWERED',kind:'choice'});
  const rows=()=>fs.readFileSync(index,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows().slice(1).map(({at,...entry})=>entry),[
    {task:13,dir:'pick',action:'choice-asked',status:'CHOICE_PENDING',kind:'choice'},
    {task:13,dir:'pick',action:'choice-answered',status:'CHOICE_ANSWERED',choice:2,nonce},
  ]);
  fs.writeFileSync(path.join(here,'pick/run/summary.json'),JSON.stringify({task:13,kind:'choice',status:'CHOICE_PENDING'}));
  assert.equal((await cli('choice','pick')).status,2);
  assert.equal(read('pick/run/summary.json').status,'CHOICE_ANSWERED');
  assert.equal((await cli('choose','other','--question','다시?','--options','a|b')).status,0);
  const replay=await cli('choice','other');
  assert.equal(replay.status,2);
  assert.match(replay.stderr,/재사용/);
  assert.equal(rows().filter(r=>r.action==='choice-answered').length,1);
});

test('choice reports an unreachable app without changing records',async t=>{
  const root=fs.mkdtempSync(fileURLToPath(new URL('../choice-fixture-',import.meta.url)));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
  const here=path.join(root,'supervisor-poc','next');
  fs.mkdirSync(here,{recursive:true});
  for(const file of ['dispatch.mjs','queue.mjs']){
    fs.copyFileSync(new URL('../'+file,import.meta.url),path.join(here,file));
  }
  const asked=await runCli(here,['choose','pick','--question','Q','--options','a|b']);
  assert.equal(asked.status,0,asked.stderr);
  const {server}=await appServer(t,root);
  await new Promise(resolve=>server.close(resolve));
  const snapshot=()=>['tasks.jsonl','pick/run/summary.json','queue.json']
    .map(file=>fs.readFileSync(path.join(here,file),'utf8'));
  const before=snapshot();
  const result=await runCli(here,['choice','pick']);
  assert.equal(result.status,2);
  assert.equal(result.stdout,'');
  assert.match(result.stderr,/앱 접속 실패 — 앱이 꺼졌거나 재시작 중, 앱을 켜고 다시 확인/);
  assert.deepEqual(snapshot(),before);
});

for(const [choice,status,qaFailure,expected] of [
  [1,'NEEDS_USER',true,0],
  [2,'NEEDS_USER',true,0],
  [3,'NEEDS_USER',true,0],
  [2,'REVIEW_PENDING',true,2],
  [2,'NEEDS_USER',false,2],
]){
  test(`QA choice ${choice} for ${status} (qaFailure=${qaFailure}) exits ${expected}`,async t=>{
    const root=fs.mkdtempSync(fileURLToPath(new URL('../choice-fixture-',import.meta.url)));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
    const here=path.join(root,'supervisor-poc','next');
    const write=(file,value)=>fs.writeFileSync(path.join(here,file),JSON.stringify(value)+'\n');
    const read=file=>JSON.parse(fs.readFileSync(path.join(here,file),'utf8'));
    const cli=(...args)=>runCli(here,args);
    fs.mkdirSync(path.join(here,'job/run'),{recursive:true});
    fs.copyFileSync(new URL('../dispatch.mjs',import.meta.url),path.join(here,'dispatch.mjs'));
    fs.copyFileSync(new URL('../queue.mjs',import.meta.url),path.join(here,'queue.mjs'));
    write('tasks.jsonl',{task:12,dir:'job',action:'run',status});
    write('job/task.json',{id:12});
    const original={task:12,status,qaFailure,why:'QA failed',checks:[{pass:true}]};
    write('job/run/summary.json',original);
    const asked=await cli('choose','job-qa','--question','QA?','--options','재검증|건너뛰기|보류');
    assert.equal(asked.status,0,asked.stderr);
    write('job-qa/task.json',{...read('job-qa/task.json'),qaFor:'job',qaForTask:12});
    await appServer(t,root,(_req,res)=>res.end(JSON.stringify({ok:true,choice,nonce})));

    const result=await cli('choice','job-qa');
    assert.equal(result.status,expected,result.stderr);
    const rows=()=>fs.readFileSync(path.join(here,'tasks.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    const skips=()=>rows().filter(row=>row.action==='qa-skipped').map(({at,...row})=>row);
    if(expected===2){
      assert.equal(result.stderr.trim().split('\n').length,1);
      assert.equal(result.stdout,'');
    }
    if(choice===2&&expected===0){
      assert.deepEqual(read('job/run/summary.json'),{
        ...original,status:'REVIEW_PENDING',why:'QA 생략(사용자 선택 #13) · 사용자 화면 확인 필요 · 다음: Claude diff 리뷰',
        qaSkipped:{choiceTask:13},
      });
      assert.equal((await cli('choice','job-qa')).status,2);
      assert.deepEqual(skips(),[{task:12,dir:'job',action:'qa-skipped',status:'REVIEW_PENDING',choiceTask:13}]);
    }else{
      assert.deepEqual(read('job/run/summary.json'),original);
      assert.deepEqual(skips(),[]);
      if(choice===1) assert.equal(result.stdout.trim(),'dispatch verify job');
      if(choice===3) assert.equal(result.stdout.trim(),'dispatch close job --reason "QA 보류(선택 #13)"');
    }
  });
}

for (const choice of [1, 2, 3]) {
  test(`live CLI handles QA answer ${choice} to a question created by next finish`, async t => {
    const project = fs.mkdtempSync(fileURLToPath(new URL('../choice-fixture-', import.meta.url)));
    t.after(() => fs.rmSync(project, {recursive:true, force:true, maxRetries:10, retryDelay:100}));
    const live = path.join(project, 'supervisor-poc'), next = path.join(live, 'next');
    fs.mkdirSync(path.join(live, 'job/run'), {recursive:true});
    fs.mkdirSync(next);
    for (const file of ['dispatch.mjs', 'queue.mjs']) {
      fs.copyFileSync(new URL('../../' + file, import.meta.url), path.join(live, file));
      fs.copyFileSync(new URL('../' + file, import.meta.url), path.join(next, file));
    }
    const write = (file, value) => fs.writeFileSync(path.join(live, file), JSON.stringify(value) + '\n');
    const read = file => JSON.parse(fs.readFileSync(path.join(live, file), 'utf8'));
    const entries = () => fs.readFileSync(path.join(live, 'tasks.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const original = {task:12, status:'NEEDS_USER', qaFailure:true};
    const originBlock = {task:12, reason:'NEEDS_USER', owns:['src'], evidence:'QA failed'};
    const unrelatedBlock = {task:11, reason:'NEEDS_USER', owns:['other'], evidence:'unrelated'};
    write('job/task.json', {id:12, owns:['src']});
    write('job/run/summary.json', original);
    write('tasks.jsonl', {task:12, dir:'job', action:'run', status:'NEEDS_USER'});
    write('queue.json', {blocked:[originBlock, unrelatedBlock], done:[10], failed:[11, 12], running:[], interrupted:[],
      items:[{id:12, dir:'job', status:'failed'}]});
    fs.mkdirSync(path.join(project, 'data'));
    fs.writeFileSync(path.join(project, 'data/auto-approve.json'), '{"enabled":true}');
    const asked = await runCli(next, ['finish', 'job']);
    assert.equal(asked.status, 0, asked.stderr);
    assert.match(asked.stdout, /node supervisor-poc\/dispatch\.mjs choice job-qa/);
    assert.deepEqual(read('queue.json').blocked.map(block => block.task), [12, 11, 13]);
    await appServer(t, project, (_req, res) => res.end(JSON.stringify({ok:true, choice, nonce})));

    const result = await runCli(live, ['choice', 'job-qa']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read('job-qa/run/summary.json').status, 'CHOICE_ANSWERED');
    const replay = await runCli(live, ['choice', 'job-qa']);
    assert.equal(replay.status, 2);
    assert.match(replay.stderr, /재사용/);
    assert.deepEqual(entries().filter(row => row.action === 'choice-answered').map(({task, dir, choice, nonce}) =>
      ({task, dir, choice, nonce})), [{task:13, dir:'job-qa', choice, nonce}]);
    const state = read('queue.json');
    if (choice === 2) {
      assert.deepEqual(read('job/run/summary.json'), {...original, status:'REVIEW_PENDING',
        why:'QA 생략(사용자 선택 #13) · 사용자 화면 확인 필요 · 다음: Claude diff 리뷰', qaSkipped:{choiceTask:13}});
      assert.deepEqual(entries().filter(row => row.action === 'qa-skipped').map(({at, ...row}) => row),
        [{task:12, dir:'job', action:'qa-skipped', status:'REVIEW_PENDING', choiceTask:13}]);
      assert.deepEqual(state.blocked, [unrelatedBlock]);
      assert.deepEqual(state.done, [10, 12]);
      assert.deepEqual(state.failed, [11]);
      assert.equal(state.items.find(item => item.id === 12).status, 'done');
      const auto = await runCli(live, ['approve', 'job', '--auto', '--review', 'critical=0,important=0']);
      assert.equal(auto.status, 2, auto.stdout);
      assert.match(auto.stderr, /QA 생략/);
    } else {
      assert.equal(result.stdout.trim(), choice === 1 ? 'dispatch verify job' : 'dispatch close job --reason "QA 보류(선택 #13)"');
      assert.deepEqual(read('job/run/summary.json'), original);
      assert.deepEqual(state.blocked, [originBlock, unrelatedBlock]);
      assert.deepEqual(state.failed, [11, 12]);
      assert.equal(entries().some(row => row.action === 'qa-skipped'), false);
    }
    assert.equal(fs.existsSync(path.join(next, 'tasks.jsonl')), false);
    assert.equal(fs.existsSync(path.join(next, 'queue.json')), false);
  });
}
