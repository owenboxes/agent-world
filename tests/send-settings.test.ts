import {test} from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {startWorld} from '../backend/lifecycle.js';
test('world startup ignores old send settings and retains rotation settings',async()=>{
 const root=await mkdtemp(join(tmpdir(),'aw-settings-test-'));try{
  const legacy=join(root,'send-settings.json'),content='{"enabled":true,"confirmed":true}';
  await writeFile(legacy,content);
  const world=await startWorld({port:0,providers:[],layoutFile:join(root,'workplace.json'),approvalDataRoot:root,supervisorRequestsFile:join(root,'requests.json')});
  try{
   await world.runtime.rotation.update(false);
   assert.equal(world.runtime.rotation.snapshot().enabled,false);
   assert.equal(JSON.parse(await readFile(join(root,'header-rotation.json'),'utf8')).enabled,false);
   assert.equal(await readFile(legacy,'utf8'),content);
  }finally{await world.close();}
 }finally{await rm(root,{recursive:true,force:true});}
});
