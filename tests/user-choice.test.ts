import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {appendFile,mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {UserChoice} from '../backend/user-choice.js';
import {hashDigest} from '../backend/user-approval.js';
import {approvalFixture} from './approval-fixture.js';

await import(new URL('../supervisor-poc/next/test/dispatch-choose.test.mjs',import.meta.url).href);

test('choice verification details distinguish missing, stale and invalid records without exposing signatures',async t=>{
 const f=await approvalFixture(t),project=async()=>({projectRoot:f.root,supervisorDir:f.dir});
 const directory=join(f.dir,'pick'),log=join(f.root,'data','user-choices.jsonl');
 const question='Choose',options=['Left','Right'];
 const query={task:2,dir:'pick',optionsDigest:createHash('sha256').update(JSON.stringify({options,question})).digest('hex')};
 await mkdir(join(directory,'run'),{recursive:true});
 await writeFile(join(directory,'task.json'),JSON.stringify({id:2,kind:'choice',agent:'claude',title:question,options}));
 await writeFile(join(directory,'run','summary.json'),JSON.stringify({task:2,kind:'choice',status:'CHOICE_PENDING'}));
 await appendFile(join(f.dir,'tasks.jsonl'),JSON.stringify({task:2,dir:'pick',status:'CHOICE_PENDING',action:'choice-asked',kind:'choice'})+'\n');
 const choice=new UserChoice(project);
 const failure=(detail:string)=>({ok:false,reason:'NOT_FOUND',detail});
 assert.deepEqual(await choice.verify(query),failure('NO_RECORD'));
 assert.deepEqual(await new UserChoice(async()=>null).verify(query),failure('NO_PROJECT'));
 assert.deepEqual(await choice.verify({...query,optionsDigest:'0'.repeat(64)}),failure('NO_CANDIDATE'));
 assert.deepEqual(await choice.verify({...query,task:1}),failure('NO_CANDIDATE'));
 assert.deepEqual(await choice.verify({...query,dir:'elsewhere'}),failure('NO_CANDIDATE'));
 assert.deepEqual(await choice.verify(null),{ok:false,reason:'INVALID_REQUEST'});
 assert.deepEqual(await choice.choose(2,1),{ok:true});
 const first=JSON.parse((await readFile(log,'utf8')).trim());
 const restarted=new UserChoice(project),stale=await restarted.verify(query);
 assert.deepEqual(stale,failure('OTHER_LAUNCH'));
 const tampered={...first,mac:(first.mac[0]==='0'?'1':'0')+first.mac.slice(1)};
 await writeFile(log,JSON.stringify(tampered)+'\n');
 const invalid=await choice.verify(query);
 assert.deepEqual(invalid,failure('INVALID_RECORD'));
 for(const result of [stale,invalid]){
  const serialized=JSON.stringify(result);
  for(const value of [first.nonce,first.mac,first.launch,restarted.launch])assert.equal(serialized.includes(value),false);
  for(const field of ['nonce','mac','launch'])assert.equal(Object.hasOwn(result,field),false);
 }
 assert.deepEqual(await choice.choose(2,2),{ok:true});
 const last=JSON.parse((await readFile(log,'utf8')).trim().split('\n').at(-1)!);
 const expected={ok:true,choice:2,nonce:last.nonce};
 assert.deepEqual(await choice.verify(query),expected);
 await appendFile(log,JSON.stringify(tampered)+'\n');
 assert.deepEqual(await choice.verify(query),expected);
 const foreign={...first,launch:restarted.launch},unrelated={...first,task:3};
 for(const rows of [[tampered,foreign,unrelated],[foreign,tampered],[foreign,unrelated],[unrelated],[]]){
  await writeFile(log,rows.map(row=>JSON.stringify(row)+'\n').join(''));
  assert.deepEqual(await choice.verify(query),failure(rows.includes(tampered)?'INVALID_RECORD':rows.includes(foreign)?'OTHER_LAUNCH':'NO_RECORD'));
 }
 for(const change of [{v:2},{type:'approval'},{choice:0},{choice:3},{nonce:'bad'},{mac:'bad'}]){
  await writeFile(log,JSON.stringify({...first,...change})+'\n');
  assert.deepEqual(await choice.verify(query),failure('INVALID_RECORD'));
 }
 for(const content of ['{broken\n','x'.repeat(4097)+'\n']){
  await writeFile(log,content);
  assert.deepEqual(await choice.verify(query),failure('INVALID_RECORD'));
 }
});

test('choices bind the current question, use an independent key and return the latest valid record',async t=>{
 const f=await approvalFixture(t);
 const project=async()=>({projectRoot:f.root,supervisorDir:f.dir});
 const directory=join(f.dir,'pick'), spec=join(directory,'task.json');
 const index=join(f.dir,'tasks.jsonl'), log=join(f.root,'data','user-choices.jsonl');
 const question='어느 쪽?', options=['왼쪽','오른쪽'];
 const optionsDigest=createHash('sha256').update(JSON.stringify({options,question})).digest('hex');
 const task={id:2,kind:'choice',agent:'claude',title:question,options};
 const row={task:2,dir:'pick',status:'CHOICE_PENDING',action:'choice-asked',kind:'choice'};
 await mkdir(join(directory,'run'),{recursive:true});
 await writeFile(spec,JSON.stringify(task));
 await writeFile(join(directory,'run','summary.json'),JSON.stringify({task:2,kind:'choice',status:'CHOICE_PENDING'}));
 await appendFile(index,JSON.stringify(row)+'\n');
 const choice=new UserChoice(project),query={task:2,dir:'pick',optionsDigest};
 assert.deepEqual(await choice.pending(),[{...query,question,options}]);
 assert.deepEqual((await f.approvals.pending()).map(item=>item.task),[1]);
 assert.equal((await choice.choose(2,0)).ok,false);
 assert.equal((await choice.choose(2,3)).ok,false);
 assert.equal((await choice.choose(2,1,()=>{throw Error('sender changed');})).ok,false);
 assert.equal((await choice.choose(2,1)).ok,true);
 assert.equal((await choice.choose(2,2)).ok,true);
 const records=(await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
 assert.equal(records.length,2);
 const last=records[1],expected={ok:true,choice:2,nonce:last.nonce};
 assert.deepEqual(Object.keys(last).sort(),['at','choice','dir','launch','mac','nonce','optionsDigest','task','type','v']);
 assert.deepEqual(await choice.verify(query),expected);
 assert.equal((await choice.verify({...query,optionsDigest:'0'.repeat(64)})).ok,false);
 assert.equal((await new UserChoice(project).verify(query)).ok,false);
 await appendFile(log,JSON.stringify({...last,choice:1})+'\n');
 assert.deepEqual(await choice.verify(query),expected);
 await writeFile(log,JSON.stringify({...last,choice:1})+'\n');
 assert.equal((await choice.verify(query)).ok,false);
 await writeFile(log,JSON.stringify(last)+'\n');
 await writeFile(spec,JSON.stringify({...task,options:[...options].reverse()}));
 assert.equal((await choice.verify(query)).ok,false);
 assert.notEqual((await choice.pending())[0].optionsDigest,optionsDigest);
 assert.deepEqual(await choice.choose(2,1,()=>{},optionsDigest),{ok:false,reason:'QUESTION_CHANGED'});
 await writeFile(spec,JSON.stringify(task));
 assert.equal((await f.approvals.approve([1],'button'))[0].ok,true);
 const approval=JSON.parse(await readFile(f.log,'utf8'));
 await writeFile(log,JSON.stringify({...approval,...query,type:'choice',choice:2,launch:choice.launch})+'\n');
 assert.equal((await choice.verify(query)).ok,false);
 await writeFile(f.log,JSON.stringify({...last,task:1,dir:'one',hashDigest:hashDigest(f.fileHashes),launch:f.approvals.launch,via:'button'})+'\n');
 assert.equal((await f.approvals.verify({task:1,dir:'one',hashDigest:hashDigest(f.fileHashes)})).ok,false);
 await appendFile(index,JSON.stringify({...row,status:'CHOICE_ANSWERED',action:'choice-answered'})+'\n');
 assert.deepEqual(await choice.pending(),[]);
});
