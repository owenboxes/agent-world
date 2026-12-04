import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HeaderChat,type ChatSpawn} from '../backend/header-chat.js';
import * as rotation from '../backend/header-rotation.js';

const id='eac29a20-a52a-4b2b-8fb3-905051c567b3';
const autoPolicy={version:1,headerClaude:{mode:'auto'}};
const legacyArgs=[
 '--dangerously-skip-permissions','-p','--input-format','stream-json','--output-format','stream-json','--verbose',
 '--disable-slash-commands','--exclude-dynamic-system-prompt-sections','--strict-mcp-config','--mcp-config','{"mcpServers":{}}',
 '--session-id',id,'--settings','/approval/settings.json',
];
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));

function fixture(modelSettings?:{policy:object;reload?:()=>Promise<object>;workType?:string;taskKey?:string},usageFile?:string){
 const calls:string[][]=[],outputs:EventEmitter[]=[];
 let next='이전 작업';
 const spawn:ChatSpawn=(_file,args)=>{
  calls.push(args);
  const child=Object.assign(new EventEmitter(),{
   stdout:new EventEmitter(),stderr:new EventEmitter(),stdin:{write:()=>true},
   kill:()=>{child.emit('exit',0,null);return true;},
  });
  outputs.push(child.stdout);return child;
 };
 const chat=new HeaderChat({
  file:'/allowed/claude',args:['--dangerously-skip-permissions'],cwd:process.cwd(),
  desk:{id:0,x:0,z:0,provider:'claude-code',header:true},sessionId:id,
  settings:'/approval/settings.json',env:{},spawn,modelSettings,usageFile,
  rotation:{
   enabled:()=>true,reserve:async()=>{},persist:async()=>{},
   readHandoff:async()=>Buffer.from(`## 시작\n- 다음 할 일: ${next}\n`),
   readQueueDetails:async()=>Buffer.from(''),
  },
 });
 const emit=(value:unknown)=>outputs.at(-1)!.emit('data',JSON.stringify(value)+'\n');
 const rotate=async(item:string)=>{
  emit({type:'assistant',message:{content:[{type:'tool_use',id:'tool-1',name:'Bash',input:{command:'npm run handoff:rotate'}}]}});
  emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:'tool-1',content:'ok'}]}});
  emit({type:'result'});
  await flush();
  next=item;emit({type:'result'});
  await flush();
 };
 return{chat,calls,rotate};
}

test('workTypeOf accepts only known markers and extracts the leading queue ID',()=>{
 for(const [next,workType,taskKey] of [
  ['GM [업무:sensitive-review] 검토','sensitive-review','GM'],
  ['M-6 [업무:spec] 명세','spec','M-6'],
  ['GM [업무:something-else] 명세','unknown','GM'],
  ['GM 민감 리뷰','unknown','GM'],
  ['[업무:spec] 명세','spec',null],
  ['명세','unknown',null],
 ] as const)assert.deepEqual(rotation.workTypeOf(next),{workType,taskKey});
});

test('omitting model settings keeps the existing argument array',t=>{
 const {chat,calls}=fixture();t.after(()=>chat.stop());
 assert.deepEqual(calls,[legacyArgs]);
 assert.equal(chat.launchSettings,null);
});

test('the app default is fixed medium even for spec',t=>{
 const {chat,calls}=fixture({policy:{version:1},workType:'spec'});t.after(()=>chat.stop());
 assert.deepEqual(calls[0],[...legacyArgs,'--model','claude-opus-5-5','--effort','medium']);
});

test('auto spec appends Claude model and effort after settings',t=>{
 const policy={...autoPolicy,agents:{claude:{model:'opus'}}};
 const {chat,calls}=fixture({policy,workType:'spec'});t.after(()=>chat.stop());
 assert.deepEqual(calls[0],[...legacyArgs,'--model','opus','--effort','low']);
});

test('an uncatalogued model omits effort and exposes the shared fallback reason',t=>{
 const policy={...autoPolicy,agents:{claude:{model:'custom-model'}}};
 const {chat,calls}=fixture({policy,workType:'spec'});t.after(()=>chat.stop());
 assert.deepEqual(calls[0],[...legacyArgs,'--model','custom-model']);
 assert.equal(chat.launchSettings?.effortArg,null);
 assert.match(chat.launchSettings?.fallbackReason??'',/effort/);
});

test('rotation uses explicit work types, reloads the policy and retains it on failure',async t=>{
 const revised={...autoPolicy,headerClaude:{mode:'auto',byWorkType:{spec:'high'}}};
 for(const [next,workType,effort,loaded] of [
  ['GM [업무:sensitive-review] 검토','sensitive-review','medium',autoPolicy],
  ['GM [업무:spec] 명세','spec','high',revised],
  ['GM 명세','unknown','medium',autoPolicy],
  ['GM [업무:spec] 재시도','spec','low',null],
 ] as const){
  let loads=0;
  const {chat,calls,rotate}=fixture({policy:autoPolicy,workType:'spec',reload:async()=>{
   loads++;
   if(!loaded)throw Error('private reload error');
   return loaded;
  }});
  t.after(()=>chat.stop());
  assert.equal(loads,0);
  assert.deepEqual(calls[0].slice(-2),['--effort','low']);
  await rotate(next);
  assert.equal(loads,1);
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1].slice(-2),['--effort',effort]);
  assert.deepEqual(calls[0].slice(-2),['--effort','low']);
  assert.equal(chat.launchSettings?.workType,workType);
  assert.equal(chat.launchSettings?.taskKey,'GM');
  assert.equal(chat.launchSettings?.fallbackReason,null);
 }
});

test('stopping during policy reload prevents a delayed spawn',async t=>{
 let finishReload:((policy:object)=>void)|undefined;
 const {chat,calls,rotate}=fixture({policy:autoPolicy,reload:()=>new Promise(resolve=>{finishReload=resolve;})});
 t.after(()=>chat.stop());
 await rotate('GM [업무:spec] 명세');
 assert.ok(finishReload);
 chat.stop();finishReload(autoPolicy);await flush();
 assert.equal(calls.length,1);
});

test('launch settings and usage reflect actual arguments without recording private policy or queue text',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'header-model-args-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=join(dir,'usage.jsonl');
 const policy={...autoPolicy,agents:{claude:{model:'opus'}},taskOverrides:{INIT:{effort:'high'},privateUnusedKey:{model:'sonnet'}}};
 const {chat,calls,rotate}=fixture({policy,taskKey:'INIT'},file);
 t.after(()=>chat.stop());
 const first=chat.launchSettings!;
 assert.deepEqual(first,{
  workType:'unknown',taskKey:'INIT',modelArg:'opus',effortArg:'high',
  source:{model:'user',effort:'taskOverride'},fallbackReason:null,at:new Date(first.at).toISOString(),
 });
 assert.deepEqual(calls[0].slice(-4),['--model','opus','--effort','high']);

 await rotate('GM [업무:spec] privateQueueText');
 const second=chat.launchSettings!;
 assert.equal(second.taskKey,'GM');
 assert.equal(second.effortArg,'low');
 await (chat as unknown as {usageWrites:Promise<void>}).usageWrites;
 const log=await readFile(file,'utf8');
 const launches=log.trim().split('\n').map(line=>JSON.parse(line)).filter(line=>line.kind==='launch');
 assert.deepEqual(launches,[first,second].map(({taskKey:_,...settings},session)=>({
  ...settings,kind:'launch',session,sessionId:calls[session][calls[session].indexOf('--session-id')+1],
 })));
 assert.doesNotMatch(log,/privateUnusedKey|taskOverrides|privateQueueText/);
});
