import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AutoApprove,insideProject,parseAutoApprove} from '../backend/auto-approve.js';

const at='2026-11-16T00:00:00.000Z';
async function fixture(t:any){const root=await fs.mkdtemp(join(tmpdir(),'auto-approve-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));return root;}
test('auto approve defaults OFF, persists exact contracts and logs only changes in serialized order',async t=>{
 const root=await fixture(t),setting=new AutoApprove(()=>root,{now:()=>new Date(at)});
 assert.deepEqual(await setting.snapshot(),{available:true,enabled:false});
 await setting.update(false);await assert.rejects(fs.readFile(join(root,'data/auto-approve-log.jsonl')));
 await Promise.all([setting.update(true),setting.update(true),setting.update(false),setting.update(true)]);
 assert.deepEqual(JSON.parse(await fs.readFile(join(root,'data/auto-approve.json'),'utf8')),{enabled:true,changedAt:at});
 assert.deepEqual((await fs.readFile(join(root,'data/auto-approve-log.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line)),[true,false,true].map(enabled=>({at,enabled})));
 await fs.unlink(join(root,'data/auto-approve.json'));assert.equal((await setting.snapshot()).enabled,false);
});
test('auto approve rereads edits and treats oversized, invalid and nonboolean files as OFF',async t=>{
 const root=await fixture(t),setting=new AutoApprove(()=>root);await fs.mkdir(join(root,'data'));
 for(const text of [' '.repeat(4096)+'{"enabled":true}','{',JSON.stringify({enabled:'true'}),'null']){
  await fs.writeFile(join(root,'data/auto-approve.json'),text);assert.equal((await setting.snapshot()).enabled,false);
 }
 await fs.writeFile(join(root,'data/auto-approve.json'),'{"enabled":true}');assert.equal((await setting.snapshot()).enabled,true);
});
test('auto approve refuses symlinked data, state and log without touching outside files',async t=>{
 const root=await fixture(t),outside=await fixture(t),setting=new AutoApprove(()=>root);
 await fs.symlink(outside,join(root,'data'),'junction');assert.equal((await setting.snapshot()).enabled,false);await assert.rejects(setting.update(true));
 await fs.unlink(join(root,'data'));await fs.mkdir(join(root,'data'));
 for(const name of ['auto-approve.json','auto-approve-log.jsonl']){
  const target=join(outside,name);await fs.writeFile(target,'{"enabled":true}');
  try{await fs.symlink(target,join(root,'data',name),'file');}catch(e){if((e as NodeJS.ErrnoException).code==='EPERM'){t.diagnostic('file symlinks unavailable on this Windows account');continue;}throw e;}
  assert.equal((await setting.snapshot()).enabled,false);await assert.rejects(setting.update(true));assert.equal(await fs.readFile(target,'utf8'),'{"enabled":true}');await fs.unlink(join(root,'data',name));
 }
});
test('auto approve follows current project root and disables unavailable Supervisor',async t=>{
 const first=await fixture(t),second=await fixture(t);let root:string|undefined=first;const setting=new AutoApprove(()=>root);
 await setting.update(true);root=second;assert.equal((await setting.snapshot()).enabled,false);root=undefined;
 assert.deepEqual(await setting.snapshot(),{available:false,enabled:false,reason:'Supervisor가 꺼져 있어 자동 승인을 쓸 수 없어요'});await assert.rejects(setting.update(true));
});

test('auto approve uses a private temporary file and renames before appending the log',async t=>{
 const root=await fixture(t);let renamed=false,appended=false;
 const setting=new AutoApprove(()=>root,{now:()=>new Date(at),fs:{...fs,
  rename:async(from,to)=>{assert.match(String(from),/\.tmp$/);assert.equal(String(to),join(root,'data/auto-approve.json'));assert.deepEqual(JSON.parse(await fs.readFile(from,'utf8')),{enabled:true,changedAt:at});if(process.platform!=='win32')assert.equal((await fs.stat(from)).mode&0o777,0o600);await fs.rename(from,to);renamed=true;},
  open:async(...args:Parameters<typeof fs.open>)=>{if(String(args[0]).endsWith('.jsonl')){assert.equal(renamed,true);appended=true;}return fs.open(...args);}
 }});
 await setting.update(true);assert.equal(appended,true);assert.deepEqual((await fs.readdir(join(root,'data'))).sort(),['auto-approve-log.jsonl','auto-approve.json']);
});

test('auto-approve parser accepts 4096 bytes and rejects 4097 bytes', () => {
  const json = Buffer.from(JSON.stringify({ enabled: true, label: '한글' }));
  const atLimit = Buffer.alloc(4096, 0x20);
  json.copy(atLimit);
  assert.equal(parseAutoApprove(atLimit), true);
  assert.equal(parseAutoApprove(Buffer.concat([atLimit, Buffer.from(' ')])), false);
});

test('project containment accepts only the root and its descendants', () => {
  const parent = process.platform === 'win32' ? 'C:\\workspace' : '/workspace';
  const root = join(parent, 'project');
  assert.equal(insideProject(root, root), true, 'root');
  assert.equal(insideProject(root, join(root, 'child')), true, 'child');
  assert.equal(insideProject(root, join(root, '..foo')), true, 'child starting with two dots');
  assert.equal(insideProject(root, parent), false, 'parent');
  assert.equal(insideProject(root, join(parent, 'project-sibling')), false, 'sibling');
  if (process.platform === 'win32') {
    assert.equal(insideProject(root, 'D:\\workspace\\project'), false, 'other drive');
  }
});
