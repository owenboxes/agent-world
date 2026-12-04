import {test} from 'node:test';
import assert from 'node:assert/strict';
import {defaultDesks,deskGroups,validateDesks,recoverDesks} from '../shared/workplace.js';

test('recovery preserves valid bindings and drops all binding fields on invalid or incomplete bindings',()=>{
  const binding={projectCwd:process.cwd(),provider:'codex',displayName:''};
  const row={id:0,x:0,z:0};
  assert.deepEqual(recoverDesks([{...row,...binding}]).desks[0],{...row,...binding});
  for(const invalid of [{projectCwd:'relative'},{projectCwd:'/'+'a'.repeat(1024)},{projectCwd:'/bad\0path'},{projectCwd:undefined},{provider:undefined},{provider:'shell'},{displayName:'a'.repeat(81)},{displayName:3}]){
    const result=recoverDesks([{...row,...binding,...invalid}]);
    assert.deepEqual(result.desks[0],row);assert.equal(result.dropped,0);
  }
  assert.deepEqual(validateDesks([{...row,...binding}]),[row]);
});
test('legacy Reason metadata is ignored while local binding fields are recovered',()=>{
  const desk={id:0,x:0,z:0,projectCwd:process.cwd(),provider:'codex'};
  const row={...desk,sessionId:'a'.repeat(64),['use' + 'Reason']:'old-value'};
  assert.deepEqual(recoverDesks([row]).desks[0],desk);
  assert.deepEqual(validateDesks([row]),[{id:0,x:0,z:0}]);
});
test('close desk chains form one group while separated desks stay separate',()=>{
  const desks=defaultDesks();desks[0]={id:0,x:-6,z:0};desks[1]={id:1,x:-3,z:0};desks[2]={id:2,x:0,z:0};
  const groups=deskGroups(desks.slice(0,3));assert.deepEqual(groups.map(g=>g.map(d=>d.id)),[[0,1,2]]);
  assert.equal(deskGroups([{id:0,x:-6,z:0},{id:1,x:6,z:0}]).length,0);
});
test('layout rejects duplicate desks, out-of-floor positions, and arbitrary fields',()=>{
  assert.throws(()=>validateDesks([{id:0,x:NaN,z:0}]));
  assert.throws(()=>validateDesks([{id:0,x:99,z:0}]));
  assert.throws(()=>validateDesks([{id:0,x:0,z:0},{id:0,x:1,z:0}]));
  assert.deepEqual(validateDesks([{id:0,x:1.25,z:1.25,command:'bad'}]),[{id:0,x:1.25,z:1.25}]);
});
import * as workplace from '../shared/workplace.js';

const projectA={id:'11111111-1111-4111-8111-111111111111',name:' A ',rootCwd:'C:\\Work\\Repo\\'};
const projectB={id:'22222222-2222-4222-8222-222222222222',name:'B',rootCwd:'/other'};
test('project desk groups follow registry and desk order regardless of distance and exclude personal desks',()=>{
 const desks=[{id:5,x:0,z:0,projectId:projectA.id},{id:2,x:5,z:7,projectId:projectA.id},{id:3,x:0,z:0},{id:4,x:0,z:0,projectId:'missing'},{id:1,x:0,z:0,projectId:projectB.id}];
 const projects=[projectB,{...projectA,id:'empty'},projectA],before=structuredClone(desks);
 assert.deepEqual(workplace.projectDeskGroups(desks,projects),[{project:projectB,desks:[desks[4]]},{project:projectA,desks:[desks[1],desks[0]]}]);
 assert.deepEqual(desks,before);
 assert.deepEqual(desks.map(d=>workplace.isPersonalDesk(d,projects)),[false,false,true,true,false]);
});
const bound=(id:number,projectId?:string,projectCwd='c:/work/repo')=>({id,x:0,z:0,provider:'claude-code' as const,projectCwd,header:true,...(projectId===undefined?{}:{projectId}),claudeSessionId:'saved-session'});

test('project root keys unify separators and Windows case without filesystem access',()=>{
 assert.equal(workplace.normalizeProjectRoot('C:\\Work\\Repo\\'),'c:/work/repo');
 assert.equal(workplace.normalizeProjectRoot('C:/'),'c:/');
 assert.equal(workplace.normalizeProjectRoot('///'),'/');
 assert.equal(workplace.normalizeProjectRoot('/Case/Path/'),'/Case/Path');
 assert.notEqual(workplace.normalizeProjectRoot('/Case'),workplace.normalizeProjectRoot('/case'));
 for(const path of ['relative','C:relative','/bad\0path','/'+'a'.repeat(1024),''])assert.equal(workplace.normalizeProjectRoot(path),null);
});

test('v2 recovery rejects duplicate projects and limits headers per surviving project',()=>{
 const desks=[bound(0,projectA.id),bound(1,projectA.id),bound(2,projectB.id,'/other'),bound(3),bound(4),bound(5,'missing'),bound(6,projectA.id,'/personal')];
 const recovered=workplace.recoverWorkplace({version:2,projects:[projectA,projectB,{...projectB,rootCwd:'/duplicate-id'},{...projectB,id:'33333333-3333-4333-8333-333333333333',rootCwd:'c:/WORK/REPO'},{...projectB,id:'invalid'}],desks});
 assert.deepEqual(recovered.projects,[{...projectA,name:'A'},projectB]);assert.equal(recovered.droppedProjects,3);
 assert.deepEqual(recovered.desks.filter(d=>d.header).map(d=>d.id),[0,2,3]);
 assert.deepEqual(recovered.orphaned,[5,6]);
 for(const id of [5,6]){assert.equal(recovered.desks[id].projectId,undefined);assert.equal(recovered.desks[id].projectCwd,desks[id].projectCwd);assert.equal(recovered.desks[id].claudeSessionId,'saved-session');}
 assert.equal(recovered.desks[0].projectId,projectA.id);
});

test('workplace versions and project validation preserve legacy desks and enforce the project cap',()=>{
 for(const version of [undefined,1]){
  const recovered=workplace.recoverWorkplace({version,desks:[bound(0)]});
  assert.equal(recovered.version,1);assert.deepEqual(recovered.projects,[]);assert.equal(recovered.desks[0].header,true);
 }
 for(const version of [0,3,'2',null])assert.throws(()=>workplace.recoverWorkplace({version,desks:[]}));
 const projects=Array.from({length:34},(_,i)=>({...projectA,id:`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`,rootCwd:`/root/${i}`}));
 const recovered=workplace.recoverWorkplace({version:2,projects:[{...projectA,name:' '},{...projectA,name:'x'.repeat(81)},{...projectA,rootCwd:'relative'},...projects],desks:[]});
 assert.equal(recovered.projects.length,32);assert.equal(recovered.droppedProjects,5);
});

test('migration planning uses the header root or explicit fallback without mutating desks',()=>{
 const desks=[bound(3,undefined,'C:/WORK/repo/'),{...bound(1),header:false}, {...bound(2,undefined,'/personal'),header:false}];
 const before=structuredClone(desks);
 assert.deepEqual(workplace.planProjectMigration(desks,'/ignored'),{rootCwd:'C:/WORK/repo/',candidateDeskIds:[1,3],personalDeskIds:[2]});
 assert.deepEqual(desks,before);
 assert.deepEqual(workplace.planProjectMigration([]),{rootCwd:null,candidateDeskIds:[],personalDeskIds:[]});
 assert.deepEqual(workplace.planProjectMigration(desks.map(d=>({...d,header:false})),'c:/work/repo'),{rootCwd:'c:/work/repo',candidateDeskIds:[1,3],personalDeskIds:[2]});
 assert.deepEqual(workplace.planProjectMigration([], 'relative'),{rootCwd:null,candidateDeskIds:[],personalDeskIds:[]});
 assert.deepEqual(validateDesks([{...bound(0,projectA.id),rootCwd:'/bad',projects:[projectA]}]),[{id:0,x:0,z:0}]);
});
