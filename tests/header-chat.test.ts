import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {HEADER_CHAT_LEAN_ARGS,HeaderChat,type ChatSpawn} from '../backend/header-chat.js';
import type {TokenTotals} from '../backend/token-totals.js';

export function fakeChat(){
 const child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),stdin:Object.assign(new EventEmitter(),{write:(line:string)=>{lines.push(line);return true;}}),kill:()=>{kills++;return true;}});
 const lines:string[]=[];let kills=0;const calls:{file:string;args:string[];options:any}[]=[];
 const spawn:ChatSpawn=(file,args,options)=>{calls.push({file,args,options});return child;};
 return{child,lines,calls,spawn,get kills(){return kills;}};
}
const id='eac29a20-a52a-4b2b-8fb3-905051c567b3';
for(const persistSession of [false,true])for(const resume of [false,true])test(`personal Claude persistence=${persistSession} resume=${resume} preserves argv and confirms ID after stdin`,()=>{
 const fake=fakeChat(),chat=new HeaderChat({file:'/allowed/claude',args:[],cwd:process.cwd(),desk:{id:0,x:0,z:0,provider:'claude-code'},personal:true,persistSession,resume,sessionId:id,env:{},spawn:fake.spawn});
 assert.deepEqual(fake.calls[0].args,['-p','--input-format','stream-json','--output-format','stream-json','--verbose',...(!persistSession?['--no-session-persistence']:[]),resume?'--resume':'--session-id',id]);
 let confirmed=0;chat.events.on('session-id',value=>{assert.equal(value,id);confirmed++;});
 assert.equal(confirmed,0);chat.send('first','personal-claude-first');assert.equal(confirmed,1);
 fake.child.stdout.emit('data','{"type":"result","is_error":false}\n');
 chat.send('second','personal-claude-next');assert.equal(confirmed,1);chat.stop();
});
for(const first of ['exit','stdin','result'])test(`personal Claude classifies stderr after ${first} only on close`,()=>{
 const fake=fakeChat();fake.child.stdin=Object.assign(new EventEmitter(),{write:()=>true});
 const chat=new HeaderChat({file:'/allowed/claude',args:[],cwd:process.cwd(),desk:{id:0,x:0,z:0,provider:'claude-code'},personal:true,persistSession:true,resume:true,sessionId:id,env:{},spawn:fake.spawn});
 chat.send('first','personal-claude-first');
 if(first==='stdin')fake.child.stdin.emit('error',Error('private-error'));
 if(first==='result')fake.child.stdout.emit('data','{"type":"result","is_error":true}\n');
 fake.child.emit('exit',1);fake.child.stderr.emit('data','No conversation found with ');fake.child.stderr.emit('data','session ID private-error');
 assert.equal(chat.snapshot().failure,undefined);assert.throws(()=>chat.send('next','personal-claude-next'),/응답 중/);
 fake.child.stdout.emit('data','{"type":"result","is_error":false}\n');fake.child.emit('close',1);
 assert.equal(chat.snapshot().failure,'SESSION_NOT_FOUND');assert.equal(chat.snapshot().state,'exited');
 assert.doesNotMatch(JSON.stringify(chat.snapshot()),/private-error/);
});
for(const code of [0,2])test(`personal Claude missing-session signature needs exit 1, not ${code}`,()=>{
 const fake=fakeChat(),chat=new HeaderChat({file:'fixture',args:[],cwd:process.cwd(),desk:{id:0,x:0,z:0,provider:'claude-code'},personal:true,resume:true,sessionId:id,env:{},spawn:fake.spawn});
 chat.send('first','personal-claude-first');fake.child.stderr.emit('data','No conversation found with session ID');fake.child.emit('exit',code);fake.child.emit('close',code);
 assert.equal(chat.snapshot().failure,'RESUME_FAILED');
});
test('personal Claude stop and errors after a successful first result have no resume failure',()=>{
 for(const stop of [false,true]){
  const fake=fakeChat(),chat=new HeaderChat({file:'fixture',args:[],cwd:process.cwd(),desk:{id:0,x:0,z:0,provider:'claude-code'},personal:true,resume:true,sessionId:id,env:{},spawn:fake.spawn});
  chat.send('first','personal-claude-first');
  if(stop)chat.stop();else fake.child.stdout.emit('data','{"type":"result","is_error":false}\n');
  fake.child.stderr.emit('data','No conversation found with session ID');fake.child.emit('exit',1);fake.child.emit('close',1);
  assert.equal(chat.snapshot().failure,undefined);assert.equal(chat.snapshot().state,'exited');
 }
});
test('personal Claude never confirms an ID for failed stdin or after stop',()=>{
 for(const stop of [false,true]){
  const fake=fakeChat(),chat=new HeaderChat({file:'fixture',args:[],cwd:process.cwd(),desk:{id:0,x:0,z:0,provider:'claude-code'},personal:true,persistSession:true,sessionId:id,env:{},spawn:fake.spawn});
  let ids=0;chat.events.on('session-id',()=>ids++);
  if(stop)chat.stop();else fake.child.stdin.write=()=>{throw Error('private-error');};
  assert.throws(()=>chat.send('first','personal-claude-first'));fake.child.stdout.emit('data','{"type":"system","subtype":"init","session_id":"'+id+'"}\n');
  assert.equal(ids,0);chat.stop();
 }
});
for(const signal of ['result','stdin','write','error','exit'] as const)for(const ending of ['timeout','close','stop'] as const)test(`personal Claude resume ${signal} waits for ${ending} with one deadline`,t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const fake=fakeChat(),chat=new HeaderChat({file:'fixture',args:[],cwd:process.cwd(),desk:{id:0,x:0,z:0,provider:'claude-code'},personal:true,resume:true,sessionId:id,env:{},spawn:fake.spawn});
 let ended=0;chat.events.on('process-ended',()=>ended++);
 if(signal==='write')fake.child.stdin.write=()=>{throw Error('private-error');};
 if(signal==='write')assert.throws(()=>chat.send('first','personal-claude-first'));else chat.send('first','personal-claude-first');
 if(signal==='result')fake.child.stdout.emit('data','{"type":"result","is_error":true}\n');
 if(signal==='stdin')fake.child.stdin.emit('error',Error('private-error'));
 if(signal==='error')fake.child.emit('error',Error('private-error'));
 if(signal==='exit')fake.child.emit('exit',1);
 assert.equal(chat.snapshot().state,'busy');assert.equal(fake.kills,0);assert.equal(ended,0);
 t.mock.timers.tick(4000);fake.child.stderr.emit('data','No conversation found with ');
 if(ending==='close'){fake.child.stderr.emit('data','session ID');fake.child.emit('exit',1);fake.child.emit('close',1);assert.equal(chat.snapshot().failure,'SESSION_NOT_FOUND');}
 else if(ending==='stop'){chat.stop();assert.equal(chat.snapshot().failure,undefined);}
 else{fake.child.emit('error',Error('second signal'));t.mock.timers.tick(999);assert.equal(chat.snapshot().state,'busy');assert.equal(fake.kills,0);t.mock.timers.tick(1);assert.equal(chat.snapshot().failure,'RESUME_FAILED');}
 assert.equal(chat.snapshot().state,'exited');assert.equal(ended,1);
 assert.equal(fake.kills,ending==='close'||ending==='timeout'&&signal==='exit'?0:1);
 if(ending==='timeout')assert.equal(chat['personalStderr'],'');
 const snapshot=chat.snapshot();fake.child.stderr.emit('data','session ID');fake.child.stdout.emit('data','{"type":"result"}\n');fake.child.emit('exit',1);fake.child.emit('close',1);t.mock.timers.tick(10000);
 assert.deepEqual(chat.snapshot(),snapshot);assert.equal(ended,1);
});
function observedFixture(){
 const fake=fakeChat();
 const chat=new HeaderChat({file:'/allowed/claude',args:[],cwd:process.cwd(),desk:{id:0,x:0,z:0,provider:'claude-code',header:true},sessionId:id,env:{},spawn:fake.spawn,modelSettings:{policy:{version:1,agents:{claude:{model:'opus'}}}}});
 return{fake,chat};
}

test('only validated system init model becomes the observed model without changing launch arguments',t=>{
 const {fake,chat}=observedFixture();t.after(()=>chat.stop());
 const launch=structuredClone(chat.launchSettings),args=[...fake.calls[0].args];
 let updates=0;chat.events.on('state',()=>updates++);
 const stream=JSON.stringify({type:'system',subtype:'init',model:'claude-observed-1',instructions:'untrusted-init-data'})+'\n';
 fake.child.stdout.emit('data',stream.slice(0,30));
 assert.equal(chat.launchSettings?.observedModel,undefined);
 fake.child.stdout.emit('data',stream.slice(30));
 assert.deepEqual(chat.launchSettings,{...launch,observedModel:'claude-observed-1'});
 assert.equal(updates,1);
 assert.deepEqual(chat.snapshot().items,[]);
 fake.child.stdout.emit('data',stream);assert.equal(updates,1);
 fake.child.stdout.emit('data',JSON.stringify({type:'result',modelUsage:{'other-model':{},'another-model':{}}})+'\n');
 assert.equal(chat.launchSettings?.observedModel,'claude-observed-1');
 assert.equal(chat.launchSettings?.modelArg,'opus');
 assert.deepEqual(fake.calls[0].args,args);
 assert.doesNotMatch(JSON.stringify(chat.snapshot()),/untrusted-init-data|instructions/);
});

test('missing init and invalid init models never provide an observed model',()=>{
 for(const event of [
  {type:'result',modelUsage:{first:{},second:{}}},
  {type:'system',subtype:'init'},
  ...[null,42,{},[],true,'','-model','model/name','model name','모델','model\n','a'.repeat(65)].map(model=>({type:'system',subtype:'init',model})),
  {type:'assistant',subtype:'init',model:'valid-model'},
  {type:'system',subtype:'other',model:'valid-model'},
 ]){
  const {fake,chat}=observedFixture();
  try{
   fake.child.stdout.emit('data',JSON.stringify(event)+'\n');
   assert.equal(chat.launchSettings?.observedModel,undefined,JSON.stringify(event));
   assert.equal(chat.launchSettings?.modelArg,'opus');
  }finally{chat.stop();}
 }
});

test('observed model accepts the 64 character ASCII boundary',t=>{
 const {fake,chat}=observedFixture();t.after(()=>chat.stop());
 const model='A0._-'+'z'.repeat(59);
 fake.child.stdout.emit('data',JSON.stringify({type:'system',subtype:'init',model})+'\n');
 assert.equal(chat.launchSettings?.observedModel,model);
});

test('new session clears the observed model after policy reload and ignores the old process',async t=>{
 const outputs:EventEmitter[]=[];let reloads=0,next='이전 작업';
 const chat=new HeaderChat({file:'/allowed/claude',args:[],cwd:process.cwd(),desk:{id:0,x:0,z:0,provider:'claude-code',header:true},sessionId:id,env:{},
  spawn:()=>{
   const child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),stdin:{write:()=>true},kill:()=>{child.emit('exit',0);return true;}});
   outputs.push(child.stdout);return child;
  },
  modelSettings:{policy:{version:1,agents:{claude:{model:'opus'}}},reload:async()=>{reloads++;return{version:1,agents:{claude:{model:'sonnet'}}};}},
  rotation:{enabled:()=>true,reserve:async()=>{},persist:async()=>{},readHandoff:async()=>Buffer.from('## 시작\n- 다음 할 일: '+next+'\n'),readQueueDetails:async()=>Buffer.alloc(0)},
 });
 t.after(()=>chat.stop());
 const emit=(value:unknown,output=outputs.at(-1)!)=>output.emit('data',JSON.stringify(value)+'\n');
 emit({type:'system',subtype:'init',model:'previous-model'});
 assert.equal(chat.launchSettings?.observedModel,'previous-model');
 chat.send('rotate','observed-rotate-key');
 emit({type:'assistant',message:{content:[{type:'tool_use',id:'rotate',name:'Bash',input:{command:'npm run handoff:rotate'}}]}});
 emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:'rotate',is_error:false}]}});
 emit({type:'result'});await new Promise<void>(resolve=>setImmediate(resolve));
 next='MS [업무:spec] 다음 작업';emit({type:'result'});await new Promise<void>(resolve=>setImmediate(resolve));
 assert.equal(reloads,1);assert.equal(outputs.length,2);
 assert.equal(chat.launchSettings?.observedModel,undefined);
 assert.equal(chat.launchSettings?.modelArg,'sonnet');
 emit({type:'system',subtype:'init',model:'stale-model'},outputs[0]);
 assert.equal(chat.launchSettings?.observedModel,undefined);
 emit({type:'system',subtype:'init',model:'new-model'});
 assert.equal(chat.launchSettings?.observedModel,'new-model');
});

test('completion evidence cannot cross user turns',()=>{
 const {fake,chat}=fixture();
 chat.send('first','first-turn-key-12345');
 fake.child.stdout.emit('data',JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:'old',name:'Bash',input:{command:'npm run handoff:rotate'}}]}})+'\n'+JSON.stringify({type:'result'})+'\n');
 chat.send('second','second-turn-key-12345');
 fake.child.stdout.emit('data',JSON.stringify({type:'user',message:{content:[{type:'tool_result',tool_use_id:'old',is_error:false}]}})+'\n'+JSON.stringify({type:'result'})+'\n');
 assert.equal(fake.lines.length,2);chat.stop();
});
test('oversized pending lines are discarded through newline and later events recover',()=>{
 const {fake,chat}=fixture();
 fake.child.stdout.emit('data','x'.repeat(1024*1024));
 fake.child.stdout.emit('data','x');
 // A valid-looking suffix still belongs to the dropped line.
 const assistant=JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'ignored suffix'}]}});
 fake.child.stdout.emit('data',assistant+'\n');assert.deepEqual(chat.snapshot().items,[]);
 fake.child.stdout.emit('data','가'.repeat(400000));fake.child.stdout.emit('data',assistant+'\n');assert.deepEqual(chat.snapshot().items,[]);
 fake.child.stdout.emit('data',JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'x'.repeat(1024*1024)}]}})+'\n');assert.deepEqual(chat.snapshot().items,[]);
 fake.child.stdout.emit('data','{"type":"result","usage":{"input_tokens":42}}\n');assert.deepEqual(chat.snapshot().items,[{role:'result',contextTokens:42,contextWindow:null,isError:false}]);chat.stop();
});
function fixture(resume=false,tokenTotals?:Pick<TokenTotals,'record'|'close'>){const fake=fakeChat();const chat=new HeaderChat({file:'/allowed/claude',args:['--dangerously-skip-permissions'],cwd:process.cwd(),desk:{id:0,x:0,z:0,provider:'claude-code',header:true},sessionId:id,resume,settings:'/approval/settings.json',env:{TEST:'value'},spawn:fake.spawn,tokenTotals});return{fake,chat};}
test('records result modelUsage for each child process and closes its key on exit or stop',()=>{
 const records:Parameters<TokenTotals['record']>[]=[];
 const closed:string[]=[];
 const tokenTotals:Pick<TokenTotals,'record'|'close'>={record:(...args)=>{records.push(args);},close:key=>{closed.push(key);}};
 const first=fixture(false,tokenTotals);
 const stream=JSON.stringify({type:'result',usage:{input_tokens:42},modelUsage:{'claude-model':{inputTokens:2,outputTokens:3,cacheReadInputTokens:5,cacheCreationInputTokens:7,contextWindow:1000,costUSD:1}}})+'\n';
 first.fake.child.stdout.emit('data',stream);
 assert.equal(records.length,1);
 const firstKey=records[0][1];
 assert.deepEqual(records[0],['header-chat',firstKey,'claude-model',{input:2,output:3,cacheRead:5,cacheCreation:7}]);
 first.fake.child.emit('exit',0,null);
 first.fake.child.stdout.emit('data',stream);
 assert.equal(records.length,1);
 assert.deepEqual(closed,[firstKey]);
 const resumed=fixture(true,tokenTotals);
 resumed.fake.child.stdout.emit('data',stream);
 assert.equal(records.length,2);
 const resumedKey=records[1][1];
 assert.notEqual(resumedKey,firstKey);
 resumed.chat.stop();
 resumed.fake.child.emit('exit',0,null);
 assert.deepEqual(closed,[firstKey,resumedKey]);
});
test('chat uses exact allowlisted argv, shell false and persistent stdin for new/resume',()=>{
 assert.deepEqual(HEADER_CHAT_LEAN_ARGS,['--disable-slash-commands','--exclude-dynamic-system-prompt-sections','--strict-mcp-config','--mcp-config','{"mcpServers":{}}']);
 for(const resume of [false,true]){const {fake,chat}=fixture(resume);assert.deepEqual(fake.calls,[{file:'/allowed/claude',args:['--dangerously-skip-permissions','-p','--input-format','stream-json','--output-format','stream-json','--verbose',...HEADER_CHAT_LEAN_ARGS,resume?'--resume':'--session-id',id,'--settings','/approval/settings.json'],options:{cwd:process.cwd(),env:{TEST:'value'},shell:false,stdio:['pipe','pipe','pipe'],windowsHide:true}}]);
 chat.send('hello\nworld','message-key-123456');assert.deepEqual(fake.lines,[JSON.stringify({type:'user',message:{role:'user',content:'hello\nworld'}})+'\n']);assert.equal(chat.snapshot().state,'busy');chat.send('hello\nworld','message-key-123456');assert.equal(fake.lines.length,1);assert.throws(()=>chat.send('other','another-key-123456'),/응답 중이에요/);chat.stop();assert.equal(fake.kills,1);}
});
test('chat rejects unauthorized desks, invalid UUID and invalid text without spawn',()=>{
 for(const desk of [{id:0,x:0,z:0,provider:'codex' as const,header:true},{id:0,x:0,z:0,provider:'claude-code' as const}]){const f=fakeChat();assert.throws(()=>new HeaderChat({file:'/allowed',args:[],cwd:process.cwd(),desk,sessionId:id,env:{},spawn:f.spawn}));assert.equal(f.calls.length,0);}
 const {chat}=fixture();for(const text of ['',null,'x'.repeat(32769),'가'.repeat(11000)])assert.throws(()=>chat.send(text as string,'invalid-text-12345'));chat.stop();
 const f=fakeChat();assert.throws(()=>new HeaderChat({file:'/allowed',args:[],cwd:process.cwd(),desk:{id:0,x:0,z:0,provider:'claude-code',header:true},sessionId:'--bad-id',resume:true,env:{},spawn:f.spawn}));assert.equal(f.calls.length,0);
});
test('recorded stream shapes, partial/invalid lines, redaction and result evidence',()=>{
 const {fake,chat}=fixture();chat.send('Bearer user-secret','redacted-key-12345');
 const events=[{type:'system',subtype:'init',session_id:id},{type:'assistant',message:{content:[{type:'text',text:'Hello sk-abcdefghijklmnop'},{type:'tool_use',name:'Bash',input:{command:'Bearer tool-secret'}}]}},{type:'result',is_error:false,usage:{iterations:[{input_tokens:1},{input_tokens:10,cache_read_input_tokens:20,cache_creation_input_tokens:30}]},modelUsage:{model:{contextWindow:1000000}}}];
 const stream='invalid\n'+events.map(e=>JSON.stringify(e)).join('\n')+'\n';fake.child.stdout.emit('data',Buffer.from(stream.slice(0,45)));fake.child.stdout.emit('data',Buffer.from(stream.slice(45)));
 assert.deepEqual(chat.snapshot().items,[{role:'user',text:'Bearer [REDACTED]'},{role:'assistant',text:'Hello [REDACTED]'},{role:'tool',name:'Bash',summary:'{"command":"Bearer [REDACTED]"}'},{role:'result',contextTokens:60,contextWindow:1000000,isError:false}]);assert.equal(chat.snapshot().state,'idle');
 fake.child.stdout.emit('data',JSON.stringify({type:'result',usage:{input_tokens:7,cache_read_input_tokens:2},is_error:true})+'\n');assert.deepEqual(chat.snapshot().items.at(-1),{role:'result',contextTokens:9,contextWindow:null,isError:true});
 for(let i=0;i<510;i++)fake.child.stdout.emit('data',JSON.stringify({type:'assistant',message:{content:[{type:'text',text:String(i)}]}})+'\n');assert.equal(chat.snapshot().items.length,500);
 fake.child.emit('exit',1,null);assert.equal(chat.snapshot().state,'exited');assert.equal(fake.calls.length,1);assert.throws(()=>chat.send('hello','after-exit-1234567'));chat.stop();
});
test('UTF-8 split across chunks is preserved and process errors exit without restarting',()=>{
 const {fake,chat}=fixture();const bytes=Buffer.from(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'안녕하세요'}]}})+'\n');const split=bytes.indexOf(Buffer.from('안'))+1;
 fake.child.stdout.emit('data',bytes.subarray(0,split));fake.child.stdout.emit('data',bytes.subarray(split));assert.deepEqual(chat.snapshot().items,[{role:'assistant',text:'안녕하세요'}]);
 fake.child.emit('error',Error('Bearer never-displayed-secret'));assert.equal(chat.snapshot().state,'exited');assert.equal(JSON.stringify(chat.snapshot()).includes('never-displayed-secret'),false);assert.equal(fake.calls.length,1);
});
