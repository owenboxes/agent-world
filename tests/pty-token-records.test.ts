import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {appendFile,mkdir,mkdtemp,realpath,rename,rm,rmdir,symlink,truncate,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {ClaudeTokenRecords,CodexTokenRecords,claudeTokenRoot,codexTokenRoot} from '../backend/pty-token-records.js';
import {TokenTotals} from '../backend/token-totals.js';

const thread='11111111-1111-4111-8111-111111111111';
const similar='11111111-1111-4111-8111-111111111112';
const before='2020-01-01T00:00:00Z',after='2099-01-01T00:00:00.123456Z';
const fields={input_tokens:10,cached_input_tokens:4,cache_write_input_tokens:2,output_tokens:3,reasoning_output_tokens:1,total_tokens:13};
const model=(value:unknown='codex.fixture')=>JSON.stringify({type:'turn_context',payload:{model:value}});
const count=(total:number,last:unknown=fields,timestamp:unknown=after)=>JSON.stringify({
 type:'event_msg',timestamp,payload:{type:'token_count',info:{total_token_usage:{...fields,total_tokens:total},last_token_usage:last}},
});
const item=(input=6,model='codex.fixture')=>({source:'app-pty-codex',model,input,output:3,cacheRead:4,cacheCreation:2});

const claudeFields={input_tokens:10,cache_read_input_tokens:4,cache_creation_input_tokens:2,output_tokens:3};
const assistant=(id:unknown='msg-1',usage:unknown=claudeFields,timestamp:unknown=after,model:unknown='claude.fixture')=>
 JSON.stringify({type:'assistant',timestamp,message:{id,model,usage}});
const claudeItem=(output=3,model='claude.fixture')=>({source:'app-pty-claude',model,input:10,output,cacheRead:4,cacheCreation:2});

async function claudeFixture(t:TestContext){
 const temp=await mkdtemp(join(await realpath(tmpdir()),'claude-usage-fixture-'));
 t.after(()=>rm(temp,{recursive:true,force:true}));
 const root=join(temp,'fake-home'),projects=join(root,'projects'),folder=join(projects,'opaque-project');
 await mkdir(folder,{recursive:true});
 const file=join(folder,thread+'.jsonl');
 const totals=new TokenTotals(),records=new ClaudeTokenRecords(totals);
 records.register('pty',root,thread);
 return {temp,projects,folder,file,totals,records};
}

test('validates CLAUDE_CONFIG_DIR from the child environment',()=>{
 const root=join(homedir(),'fixture');
 assert.equal(claudeTokenRoot({}),join(homedir(),'.claude'));
 assert.equal(claudeTokenRoot({CLAUDE_CONFIG_DIR:root}),root);
 for(const bad of ['relative','',root+'/../other',root+'\0'])assert.equal(claudeTokenRoot({CLAUDE_CONFIG_DIR:bad}),undefined);
 if(process.platform==='win32'){
  assert.equal(claudeTokenRoot({Claude_Config_Dir:root}),root);
  assert.equal(claudeTokenRoot({CLAUDE_CONFIG_DIR:root,Claude_Config_Dir:root+'/other'}),undefined);
 }
});

test('waits for a single exact Claude session filename exactly one project level down',async t=>{
 const {projects,folder,file,totals,records}=await claudeFixture(t);
 const rows=assistant()+'\n',nested=join(folder,'nested');
 await mkdir(nested);
 await writeFile(join(nested,thread+'.jsonl'),rows);
 await writeFile(join(projects,thread+'.jsonl'),rows);
 await writeFile(join(folder,similar+'.jsonl'),rows);
 await writeFile(join(folder,'prefix-'+thread+'.jsonl'),rows);
 await writeFile(join(folder,thread+'.jsonl.bak'),rows);
 await records.refresh();
 assert.equal(records.unavailable,true);
 assert.deepEqual(totals.snapshot().items,[]);
 await writeFile(file,rows);
 await records.refresh();
 assert.equal(records.unavailable,false);
 assert.deepEqual(totals.snapshot().items,[claudeItem()]);
});

test('rejects ambiguous Claude matches across projects',async t=>{
 const {projects,file,totals,records}=await claudeFixture(t);
 const second=join(projects,'other');
 await mkdir(second);
 await writeFile(file,assistant()+'\n');
 await writeFile(join(second,thread+'.jsonl'),assistant()+'\n');
 await records.refresh();
 assert.equal(records.unavailable,true);
 assert.deepEqual(totals.snapshot().items,[]);
});

test('keeps Claude reads within the root at lookup and after linking',async t=>{
 const {temp,folder,file,totals,records}=await claudeFixture(t);
 const outside=join(temp,'outside'),linkType=process.platform==='win32'?'junction':'dir';
 await mkdir(outside);
 await writeFile(join(outside,thread+'.jsonl'),assistant('outside')+'\n');
 await rmdir(folder);
 await symlink(outside,folder,linkType);
 await records.refresh();
 assert.equal(records.unavailable,true);
 assert.deepEqual(totals.snapshot().items,[]);
 await rm(folder);
 await mkdir(folder);
 await writeFile(file,assistant()+'\n');
 await records.refresh();
 assert.equal(records.unavailable,false);
 await rename(folder,join(temp,'old-folder'));
 await symlink(outside,folder,linkType);
 await records.refresh();
 assert.equal(records.unavailable,true);
 assert.deepEqual(totals.snapshot().items,[claudeItem()]);
});

test('replaces overlapping Claude usage by message ID across reads and resumes',async t=>{
 const {projects,file,totals,records}=await claudeFixture(t);
 const next=assistant('msg-1',{...claudeFields,output_tokens:8});
 await writeFile(file,[assistant('earlier',claudeFields,before),assistant('synthetic',null,null,'<synthetic>'),
  JSON.stringify({type:'user',message:{content:'fixture text'}}),assistant(),assistant(),next.slice(0,-1)].join('\r\n'));
 await records.refresh();
 assert.equal(records.unavailable,false);
 assert.deepEqual(totals.snapshot().items,[claudeItem()]);
 await appendFile(file,next.slice(-1)+'\r\n');
 await records.finish('pty');
 records.register('resumed',dirname(projects),thread);
 await appendFile(file,[next,assistant('msg-2',claudeFields,after,'claude.other'),''].join('\r\n'));
 await records.refresh();
 assert.equal(records.unavailable,false);
 assert.deepEqual(totals.snapshot().items,[claudeItem(8),claudeItem(3,'claude.other')]);
});

test('preserves verified Claude totals and flags regressing, malformed and oversized samples',async t=>{
 const {file,totals,records}=await claudeFixture(t);
 await writeFile(file,assistant()+'\n');
 await records.refresh();
 assert.equal(records.unavailable,false);
 await appendFile(file,[assistant('msg-1',{...claudeFields,output_tokens:2}),
  assistant('msg-1',claudeFields,after,'claude.changed'),
  assistant('bad-date',claudeFields,'2026-02-30T00:00:00Z'),assistant('no-date',claudeFields,null),
  ...[null,'','a'.repeat(201)].map(id=>assistant(id)),
  assistant('bad-model',claudeFields,after,'bad/model'),
  ...Object.keys(claudeFields).flatMap(key=>[undefined,-1,1.5,'1',Number.MAX_SAFE_INTEGER+1]
   .map(value=>assistant('invalid-count',{...claudeFields,[key]:value}))),
  JSON.stringify({...JSON.parse(assistant('oversized')),content:'x'.repeat(1024*1024)}),
  assistant('msg-1',{...claudeFields,output_tokens:5}),''].join('\n'));
 await records.refresh();
 assert.equal(records.unavailable,true);
 assert.deepEqual(totals.snapshot().items,[claudeItem(5)]);
});

async function fixture(t:TestContext){
 const temp=await mkdtemp(join(await realpath(tmpdir()),'codex-usage-fixture-'));
 t.after(()=>rm(temp,{recursive:true,force:true}));
 const root=join(temp,'fake-home'),folder=join(root,'sessions','2026','11','20');
 await mkdir(folder,{recursive:true});
 const file=(id=thread,name='rollout-fixture')=>join(folder,`${name}-${id}.jsonl`);
 const totals=new TokenTotals(),records=new CodexTokenRecords(totals);
 records.register('pty',root,thread);
 return {root,folder,temp,file,totals,records};
}

test('uses only the absolute Codex root from the child environment or the default home',()=>{
 const root=join(homedir(),'fixture');
 assert.equal(codexTokenRoot({CODEX_HOME:root}),root);
 assert.equal(codexTokenRoot({CODEX_HOME:'relative'}),undefined);
 assert.equal(codexTokenRoot({}),join(homedir(),'.codex'));
 assert.equal(codexTokenRoot({Codex_Home:root}),process.platform==='win32'?root:join(homedir(),'.codex'));
});

test('waits for a unique exact UUID match in the dated sessions tree',async t=>{
 const {root,file,totals,records}=await fixture(t);
 const rows=[model(),count(13),''].join('\n');
 await writeFile(file(similar),rows);
 await writeFile(file(thread,'unrelated'),rows);
 await writeFile(file(thread+'-extra'),rows);
 await writeFile(file('x'+thread),rows);
 records.register('pty',root,'../not-a-uuid');
 await records.refresh();
 assert.deepEqual(totals.snapshot().items,[]);
 assert.equal(records.unavailable,true);
 await writeFile(file(),rows);
 await records.refresh();
 assert.deepEqual(totals.snapshot().items,[item()]);
});

test('ambiguous exact matches stay unavailable after one is removed',async t=>{
 const {file,totals,records}=await fixture(t);
 const rows=[model(),count(13),''].join('\n');
 await writeFile(file(),rows);
 await writeFile(file(thread,'rollout-duplicate'),rows);
 await records.refresh();
 await rm(file(thread,'rollout-duplicate'));
 await records.refresh();
 assert.equal(records.unavailable,true);
 assert.deepEqual(totals.snapshot().items,[]);
});

test('rejects a linked root, dated directory junction and linked file',async t=>{
 const {root,temp,folder,file,totals,records}=await fixture(t);
 const outside=join(temp,'outside');
 await mkdir(outside);
 const target=join(outside,'base.jsonl');
 await writeFile(target,[model(),count(13),''].join('\n'));
 const rootAlias=join(temp,'alias');
 const linkType=process.platform==='win32'?'junction':'dir';
 await symlink(root,rootAlias,linkType);
 const rootRecords=new CodexTokenRecords(totals);
 rootRecords.register('pty',rootAlias,thread);
 await writeFile(file(),[model(),count(13),''].join('\n'));
 await rootRecords.refresh();
 assert.equal(rootRecords.unavailable,true);
 assert.deepEqual(totals.snapshot().items,[]);
 await rm(file());
 await rmdir(folder);
 await symlink(outside,folder,linkType);
 await rename(target,join(outside,`rollout-fixture-${thread}.jsonl`));
 await records.refresh();
 assert.equal(records.unavailable,true);
 assert.deepEqual(totals.snapshot().items,[]);
 if(process.platform!=='win32'){
  await rm(folder);
  const newFolder=join(dirname(folder),'21');
  await mkdir(newFolder);
  await symlink(join(outside,`rollout-fixture-${thread}.jsonl`),join(newFolder,`rollout-linked-${thread}.jsonl`));
  const fileRecords=new CodexTokenRecords(totals);
  fileRecords.register('pty',root,thread);
  await fileRecords.refresh();
  assert.equal(fileRecords.unavailable,true);
  assert.deepEqual(totals.snapshot().items,[]);
 }
});

test('filters by since, deduplicates resumed totals, tracks model changes and retries an incomplete CRLF line',async t=>{
 const {file,totals,records}=await fixture(t);
 const next=count(39,{...fields,input_tokens:12});
 const nullInfo=JSON.stringify({type:'event_msg',payload:{type:'token_count',info:null}});
 await writeFile(file(),[model(),count(13,fields,before),count(13),count(26),count(26),nullInfo,model('codex.other'),next.slice(0,-1)].join('\r\n'));
 await records.refresh();
 assert.deepEqual(totals.snapshot().items,[item()]);
 assert.equal(records.unavailable,false);
 await appendFile(file(),next.slice(-1)+'\r\n');
 await records.refresh();
 await records.refresh();
 assert.deepEqual(totals.snapshot().items,[item(),item(8,'codex.other')]);
});

test('drops oversized lines and validates timestamps, model IDs and all usage counters',async t=>{
 const {file,totals,records}=await fixture(t);
 const invalids=[-1,1.5,Number.MAX_SAFE_INTEGER+1,'1',undefined];
 const rows=[model(),count(13),'x'.repeat(1024*1024+1),count(14,fields,'2026-02-30T00:00:00Z'),
  count(15,fields,null),count(16,{...fields,input_tokens:3}),
  ...invalids.map((value,index)=>count(20+index,{...fields,cache_write_input_tokens:value})),
  model('invalid/model'),count(30),model(),count(43),''];
 await writeFile(file(),rows.join('\n'));
 await records.refresh();
 assert.equal(records.unavailable,true);
 assert.deepEqual(totals.snapshot().items,[{...item(12),output:6,cacheRead:8,cacheCreation:4}]);
});

test('preserves totals and refuses to restart after truncation or replacement',async t=>{
 for(const change of ['truncate','replace']){
  const {file,totals,records}=await fixture(t);
  await writeFile(file(),[model(),count(13),''].join('\n'));
  await records.refresh();
  if(change==='truncate')await truncate(file(),0);
  else{
   await rename(file(),file()+'.old');
   await writeFile(file(),[model(),count(26),''].join('\n'));
  }
  await records.refresh();
  await appendFile(file(),[model(),count(39),''].join('\n'));
  await records.refresh();
  assert.equal(records.unavailable,true);
  assert.deepEqual(totals.snapshot().items,[item()]);
 }
});

test('limits each read to 4 MiB, then resumes without counting ignored records',async t=>{
 const {file,totals,records}=await fixture(t);
 const ignored=JSON.stringify({type:'response_item',payload:'x'.repeat(512*1024)});
 await writeFile(file(),[model(),count(13),...Array(8).fill(ignored),count(26),''].join('\n'));
 await records.refresh();
 assert.deepEqual(totals.snapshot().items,[item()]);
 await records.refresh();
 assert.equal(records.unavailable,false);
 assert.deepEqual(totals.snapshot().items,[{...item(12),output:6,cacheRead:8,cacheCreation:4}]);
});
