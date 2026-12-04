import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,readFile,rm,writeFile,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HeaderChat,type ChatSpawn} from '../backend/header-chat.js';

const id='eac29a20-a52a-4b2b-8fb3-905051c567b3';
function fixture(usageFile?:string,rotate=false){
 const processes:any[]=[];
 const spawn:ChatSpawn=()=>{
  const child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter(),stdin:{write:()=>true},kill:()=>{child.emit('exit',0,null);return true;}});
  processes.push(child);return child;
 };
 const chat=new HeaderChat({file:'/allowed/claude',args:[],cwd:process.cwd(),desk:{id:0,x:0,z:0,provider:'claude-code',header:true},sessionId:id,env:{},spawn,usageFile,
  rotation:rotate?{enabled:()=>true,reserve:async()=>{},persist:async()=>{},readHandoff:async()=>Buffer.from('## Queue\n- 다음 할 일: task A\n')}:undefined});
 const emit=(value:unknown)=>processes.at(-1).stdout.emit('data',JSON.stringify(value)+'\n');
 return{chat,processes,emit};
}
const settled=async(chat:HeaderChat)=>{await (chat as any).usageWrites;};
async function records(file:string,chat:HeaderChat){await settled(chat);return (await readFile(file,'utf8')).trim().split('\n').map(line=>JSON.parse(line));}
const assistant=(id:string,usage:unknown,content:unknown[]=[])=>({type:'assistant',message:{id,usage,content}});
async function directory(t:any){const dir=await mkdtemp(join(tmpdir(),'header-usage-'));t.after(()=>rm(dir,{recursive:true,force:true}));return dir;}

test('usage deduplicates call snapshots, counts tool bytes and excludes private content',async t=>{
 const file=join(await directory(t),'nested','usage.jsonl'),f=fixture(file);t.after(()=>f.chat.stop());
 const secret='private-message-secret',command='echo private-command-secret',path='C:/private/secret-file.txt',content='private-result-secret 한글';
 f.emit(assistant('one',{input_tokens:1,output_tokens:2},[{type:'text',text:secret},{type:'tool_use',id:'bash',name:'Bash',input:{command}},{type:'tool_use',id:'read',name:'Read',input:{file_path:path}}]));
 await settled(f.chat);await assert.rejects(stat(file),{code:'ENOENT'});
 f.emit(assistant('one',{input_tokens:10,cache_creation_input_tokens:20,cache_read_input_tokens:30,output_tokens:40}));
 for(const [tool_use_id,result] of [['bash',content],['bash',[{type:'text',text:content}]],['read',path]] as const)f.emit({type:'user',message:{content:[{type:'tool_result',tool_use_id,content:result}]}});
 f.emit(assistant('two',{input_tokens:50,output_tokens:60}));f.emit({type:'result'});
 const lines=await records(file,f.chat);assert.equal(lines.length,3);
 for(const line of lines){assert.equal(line.session,0);assert.equal(line.sessionId,id);assert.equal(new Date(line.at).toISOString(),line.at);delete line.at;}
 assert.deepEqual(lines,[{kind:'call',session:0,sessionId:id,first:true,input:10,cacheCreation:20,cacheRead:30,output:40},{kind:'call',session:0,sessionId:id,first:false,input:50,cacheCreation:0,cacheRead:0,output:60},{kind:'turn',session:0,sessionId:id,calls:2,isError:false,tools:{Bash:{count:2,bytes:Buffer.byteLength(JSON.stringify(content))+Buffer.byteLength(JSON.stringify([{type:'text',text:content}]))},Read:{count:1,bytes:Buffer.byteLength(JSON.stringify(path))}}}]);
 const log=await readFile(file,'utf8');for(const text of [secret,command,path,content])assert.equal(log.includes(text),false);
 f.emit({type:'result',is_error:true});assert.deepEqual((await records(file,f.chat)).at(-1).tools,{});assert.equal((await records(file,f.chat)).at(-1).calls,0);
});

test('without usageFile no files are created',async t=>{
 const dir=await directory(t),f=fixture();t.after(()=>f.chat.stop());
 f.emit(assistant('one',{input_tokens:1}));f.emit({type:'result'});await settled(f.chat);
 await assert.rejects(stat(join(dir,'header-usage.jsonl')),{code:'ENOENT'});
});

test('rotation starts a fresh first call with the new session identity',async t=>{
 const file=join(await directory(t),'usage.jsonl'),f=fixture(file,true);t.after(()=>f.chat.stop());
 f.emit(assistant('old',{input_tokens:1},[{type:'tool_use',id:'rotate',name:'Bash',input:{command:'npm run handoff:rotate'}}]));
 f.emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:'rotate',content:'ok'}]}});f.emit({type:'result'});
 for(let i=0;i<12;i++)await new Promise<void>(r=>setImmediate(r));
 f.emit({type:'result'});for(let i=0;i<12;i++)await new Promise<void>(r=>setImmediate(r));
 assert.equal(f.processes.length,2);f.emit(assistant('new',{output_tokens:2}));f.emit({type:'result'});
 const call=(await records(file,f.chat)).filter(line=>line.kind==='call').at(-1);
 assert.equal(call.session,1);assert.equal(call.first,true);assert.notEqual(call.sessionId,id);assert.match(call.sessionId,/^[a-f0-9-]{36}$/);
});

test('write failure never prevents idle',async t=>{
 const dir=await directory(t),parent=join(dir,'file');await writeFile(parent,'existing');const f=fixture(join(parent,'usage.jsonl'));t.after(()=>f.chat.stop());
 assert.doesNotThrow(()=>{f.chat.send('hello','usage-message-key-123');f.emit(assistant('one',{input_tokens:1}));f.emit({type:'result'});});
 await settled(f.chat);assert.equal(f.chat.snapshot().state,'idle');assert.equal(await readFile(parent,'utf8'),'existing');
});

test('invalid usage and tool names, turn resets, exit discard and size cap',async t=>{
 const file=join(await directory(t),'usage.jsonl'),f=fixture(file);t.after(()=>f.chat.stop());
 f.emit(assistant('missing',undefined));f.emit(assistant(12 as any,{input_tokens:2}));
 f.emit(assistant('one',{input_tokens:'bad',cache_read_input_tokens:null,output_tokens:Infinity},[{type:'tool_use',id:'bad',name:'unsafe name',input:{}} ,{type:'tool_use',id:'proto',name:'__proto__',input:{}}]));
 f.emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:'bad'},{type:'tool_result',tool_use_id:'unknown'},{type:'tool_result',tool_use_id:'proto'}]}});f.emit({type:'result',is_error:true});
 const lines=await records(file,f.chat);assert.equal(lines.length,2);assert.equal(lines[0].input,0);assert.equal(lines[0].output,0);
 assert.deepEqual(lines[1].tools,JSON.parse('{"other":{"count":1,"bytes":2},"unknown":{"count":1,"bytes":2},"__proto__":{"count":1,"bytes":2}}'));
 f.emit(assistant('unfinished',{input_tokens:3}));f.processes[0].emit('exit',0,null);await settled(f.chat);assert.equal((await records(file,f.chat)).length,2);
 const capped=join(await directory(t),'full.jsonl');await writeFile(capped,Buffer.alloc(20*1024*1024));const g=fixture(capped);t.after(()=>g.chat.stop());
 g.emit(assistant('capped',{input_tokens:1}));g.emit({type:'result'});await settled(g.chat);assert.equal((await stat(capped)).size,20*1024*1024);
});
