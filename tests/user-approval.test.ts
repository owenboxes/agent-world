import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFile,readFile,appendFile,mkdir,rm,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {UserApproval,pendingApprovals,hashDigest} from '../backend/user-approval.js';

import {approvalFixture} from './approval-fixture.js';

for(const blocker of ['Critical review','live lock'])test(`button approval rechecks a pending task after ${blocker} and writes no record`,async t=>{
 const f=await approvalFixture(t);
 assert.deepEqual((await f.approvals.pending()).map(({task})=>task),[1]);
 if(blocker==='Critical review'){
  await appendFile(join(f.dir,'tasks.jsonl'),JSON.stringify({...f.review,critical:1})+'\n');
 }else{
  const locks=join(f.dir,'locks');
  await mkdir(locks);
  await writeFile(join(locks,'project.json'),JSON.stringify({pid:process.pid,dir:join(f.dir,'one')}));
 }
 const result=await f.approvals.approve([1],'button');
 await assert.rejects(readFile(f.log),{code:'ENOENT'});
 assert.deepEqual(result,[{task:1,ok:false,reason:'NOT_PENDING'}]);
 assert.deepEqual(await f.approvals.pending(),[]);
});

test('button approval accepts an Important review finding',async t=>{
 const f=await approvalFixture(t);
 await appendFile(join(f.dir,'tasks.jsonl'),JSON.stringify({...f.review,critical:0,important:1})+'\n');
 const pending=await f.approvals.pending();
 assert.deepEqual(pending.map(({task})=>task),[1]);
 assert.equal(pending[0].review.important,1);
 assert.deepEqual(await f.approvals.approve([1],'button'),[{task:1,ok:true}]);
 assert.equal((await readFile(f.log,'utf8')).trim().split('\n').length,1);
});
test('pending requires latest pending status and review after latest run; outputs contain metadata only',async t=>{
 const f=await approvalFixture(t),list=await pendingApprovals(f.dir,f.root);
 assert.equal(list.length,1);assert.equal(list[0].risk,'high');assert.deepEqual(list[0].checks,[{name:'test',pass:true}]);
 assert.ok(!JSON.stringify(list).includes('PRIVATE'));assert.deepEqual(list[0].hashMismatch,[]);
 for(const lines of [[f.run],[{...f.review,status:'REVIEW_PENDING'}],[f.review,f.run],[f.run,f.review,{...f.run,action:'approved',status:'APPROVED'}],[f.run,f.review,{...f.run,action:'rework',status:'IMPLEMENTING'}]]){
  await writeFile(join(f.dir,'tasks.jsonl'),lines.map(x=>JSON.stringify(x)).join('\n')+'\n');assert.deepEqual(await pendingApprovals(f.dir,f.root),[]);
 }
 await writeFile(join(f.dir,'tasks.jsonl'),[f.run,f.review,{...f.run,action:'approved',status:'APPROVED'},{...f.run,action:'rework'},f.review].map(x=>JSON.stringify(x)).join('\n')+'\n');assert.equal((await pendingApprovals(f.dir,f.root)).length,1);
});
test('approval binds hashes, authenticates all fields, never consumes, and cannot cross launches',async t=>{
 const f=await approvalFixture(t);assert.deepEqual(await f.approvals.approve([1],'button'),[{task:1,ok:true}]);
 const query={task:1,dir:'one',hashDigest:hashDigest(f.fileHashes)},record=JSON.parse((await readFile(f.log,'utf8')).trim());
 assert.deepEqual(await f.approvals.pending(),[]);
 assert.deepEqual(await f.approvals.verify(query),{ok:true,nonce:record.nonce});assert.deepEqual(await f.approvals.verify(query),{ok:true,nonce:record.nonce});
 assert.equal((await f.approvals.verify({...query,hashDigest:'0'.repeat(64)})).ok,false);
 assert.equal((await new UserApproval(async()=>({supervisorDir:f.dir,projectRoot:f.root})).verify(query)).ok,false);
 for(const field of ['at','via','nonce','launch','mac']){
  await writeFile(f.log,JSON.stringify({...record,[field]:'tampered'})+'\n');assert.equal((await f.approvals.verify(query)).ok,false);
 }
 await writeFile(f.log,JSON.stringify(record)+'\n');
 assert.deepEqual(Object.keys(record).sort(),['at','dir','hashDigest','launch','mac','nonce','task','v','via']);
 assert.equal(record.launch.length,32);assert.equal(record.mac.length,64);
 const files=await readdir(join(f.root,'data'));assert.deepEqual(files,['user-approvals.jsonl']);assert.ok(!(await readFile(f.log,'utf8')).includes('PRIVATE'));
});
for(const kind of ['bad MAC','another launch'])test(`genuine approval survives a later fake line with ${kind}`,async t=>{
 const f=await approvalFixture(t);await f.approvals.approve([1],'button');
 const record=JSON.parse((await readFile(f.log,'utf8')).trim()),query={task:1,dir:'one',hashDigest:hashDigest(f.fileHashes)};
 const fake=kind==='bad MAC'?{...record,mac:(record.mac[0]==='0'?'1':'0')+record.mac.slice(1)}:{...record,launch:'another-launch'};
 await appendFile(f.log,JSON.stringify(fake)+'\n');
 assert.deepEqual(await f.approvals.verify(query),{ok:true,nonce:record.nonce});
});
test('latest genuine approval supplies the nonce',async t=>{
 const f=await approvalFixture(t);await f.approvals.approve([1],'button');await f.approvals.approve([1],'chat');
 const records=(await readFile(f.log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
 assert.notEqual(records[0].nonce,records[1].nonce);
 assert.deepEqual(await f.approvals.verify({task:1,dir:'one',hashDigest:hashDigest(f.fileHashes)}),{ok:true,nonce:records[1].nonce});
});
test('without valid approvals the last matching record determines the failure reason',async t=>{
 const f=await approvalFixture(t);await f.approvals.approve([1],'button');
 const record=JSON.parse((await readFile(f.log,'utf8')).trim()),query={task:1,dir:'one',hashDigest:hashDigest(f.fileHashes)};
 const badMac={...record,mac:(record.mac[0]==='0'?'1':'0')+record.mac.slice(1)},malformed={...record,nonce:1};
 for(const [records,reason] of [
  [[badMac],'INVALID_MAC'],[[malformed],'INVALID_RECORD'],[[],'INVALID_RECORD'],
  [[malformed,badMac],'INVALID_MAC'],[[badMac,malformed],'INVALID_RECORD'],
 ] as const){
  await writeFile(f.log,records.map(value=>JSON.stringify(value)+'\n').join(''));
  assert.deepEqual(await f.approvals.verify(query),{ok:false,reason});
 }
});
test('deleted files use recorded null hashes and reappearing files invalidate approval',async t=>{
 const f=await approvalFixture(t);await rm(join(f.root,'file.txt'));
 await writeFile(join(f.dir,'one','run','summary.json'),JSON.stringify({...f.summary,changedFiles:['file.txt (삭제)'],fileHashes:{'file.txt':null}}));
 assert.equal((await f.approvals.approve([1],'button'))[0].ok,true);
 await writeFile(join(f.root,'file.txt'),'reappeared');assert.equal((await f.approvals.approve([1],'button'))[0].ok,false);
});
test('approval fails closed rather than using an index truncated before newer status lines',async t=>{
 const f=await approvalFixture(t);await appendFile(join(f.dir,'tasks.jsonl'),'{}\n'.repeat(10000)+JSON.stringify({...f.run,status:'APPROVED'})+'\n');
 assert.equal((await f.approvals.approve([1],'button'))[0].ok,false);await assert.rejects(readFile(f.log));
});
test('changed, missing or unsafe hashes and nonpending ids cannot be approved',async t=>{
 const f=await approvalFixture(t);await writeFile(join(f.root,'file.txt'),'changed');
 assert.deepEqual((await pendingApprovals(f.dir,f.root))[0].hashMismatch,['file.txt']);assert.equal((await f.approvals.approve([1],'chat'))[0].ok,false);
 await writeFile(join(f.dir,'one','run','summary.json'),JSON.stringify({...f.summary,fileHashes:undefined}));
 assert.equal((await pendingApprovals(f.dir,f.root))[0].hashMissing,true);assert.equal((await f.approvals.approve([1,99],'button')).some(x=>x.ok),false);
 await writeFile(join(f.dir,'one','run','summary.json'),JSON.stringify({...f.summary,fileHashes:{'../outside':'0'.repeat(64)}}));
 assert.equal((await f.approvals.approve([1],'button'))[0].ok,false);
 await assert.rejects(readFile(f.log));
 await appendFile(join(f.dir,'tasks.jsonl'),JSON.stringify({...f.review,dir:'../outside'})+'\n');assert.equal((await pendingApprovals(f.dir,f.root)).length,1);
});

test('worktree approval binds registered aw-impl hashes and detects changes',async t=>{
 const f=await approvalFixture(t),task=join(f.dir,'one'),worktree=join(task,'aw-impl');
 const git=(...args:string[])=>execFileSync('git',args,{cwd:f.root,shell:false,stdio:'pipe'});
 git('init','-q');
 git('-c','user.name=Approval Fixture','-c','user.email=approval@example.invalid','-c','commit.gpgsign=false',
  '-c','core.hooksPath=nonexistent-hooks','commit','--allow-empty','-qm','fixture');
 git('worktree','add','--detach',worktree,'HEAD');
 try{
  const baseHead=git('rev-parse','HEAD').toString().trim();
  await writeFile(join(task,'task.json'),JSON.stringify({worktree:{baseHead},project:'../unexpected'}));
  await writeFile(join(task,'run','summary.json'),JSON.stringify({...f.summary,worktree:{path:'aw-impl',baseHead}}));
  await writeFile(join(worktree,'file.txt'),'PRIVATE FILE CONTENT');
  await writeFile(join(f.root,'file.txt'),'different main content');
  const [item]=await pendingApprovals(f.dir,f.root);
  assert.equal(item.hashMissing,false);assert.deepEqual(item.hashMismatch,[]);
  assert.deepEqual(await f.approvals.approve([1],'button'),[{task:1,ok:true}]);
  assert.equal((await f.approvals.verify({task:1,dir:'one',hashDigest:hashDigest(f.fileHashes)})).ok,true);
  await writeFile(join(worktree,'file.txt'),'changed worktree content');
  assert.deepEqual((await pendingApprovals(f.dir,f.root))[0].hashMismatch,['file.txt']);
  assert.deepEqual(await f.approvals.approve([1],'button'),[{task:1,ok:false,reason:'HASH_MISMATCH'}]);
 }finally{git('worktree','remove','--force',worktree);}
});

test('worktree approval fails closed for an unregistered aw-impl',async t=>{
 const f=await approvalFixture(t),task=join(f.dir,'one'),worktree=join(task,'aw-impl');
 execFileSync('git',['init','-q'],{cwd:f.root,shell:false,stdio:'pipe'});
 await mkdir(worktree);
 await writeFile(join(worktree,'file.txt'),'PRIVATE FILE CONTENT');
 await writeFile(join(task,'task.json'),JSON.stringify({worktree:true,project:'aw-impl'}));
 await writeFile(join(task,'run','summary.json'),JSON.stringify({...f.summary,worktree:{path:'aw-impl'}}));
 assert.equal((await pendingApprovals(f.dir,f.root))[0].hashMissing,true);
 assert.deepEqual(await f.approvals.approve([1],'button'),[{task:1,ok:false,reason:'HASH_MISSING'}]);
 await assert.rejects(readFile(f.log),{code:'ENOENT'});
});
