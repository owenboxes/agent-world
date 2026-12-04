import {ChildProcess,spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {StringDecoder} from 'node:string_decoder';
import type {ChatItem,ChatSnapshot} from '../shared/workplace.js';
import type {ChatSpawn} from './header-chat.js';
import {isSessionRecordId} from './pty-token-records.js';
import {redactTerminal} from './runtime.js';

type ChatProcess=ReturnType<ChatSpawn>;
const messageLimit=32768,itemLimit=4096,lineLimit=1024*1024;
const toolSummary=(text:string)=>redactTerminal(text).replace(/[\r\n]/g,' ').slice(0,200);
const resumeText=(failure:NonNullable<ChatSnapshot['failure']>)=>failure==='SESSION_NOT_FOUND'?'저장된 대화를 찾을 수 없어 이어가지 못했어요.':'이어가기에 실패했어요. CLI 연결·로그인 상태를 확인해 주세요.';
const changedIdText='대화 ID가 달라져 이어갈 수 없어요. 대화를 중지한 뒤 새로 시작해 주세요.';
const missingIdText='현재 대화 ID를 확인할 수 없어 이어갈 수 없어요.';
type TurnOptions={file:string;cwd:string;env:Record<string,string>;spawn?:ChatSpawn;modelArgs?:string[];sessionId?:string};

export class CodexDeskTurn {
  readonly events=new EventEmitter();
  private items:ChatItem[]=[];
  private state:ChatSnapshot['state']='idle';
  private reason='';
  private child?:ChatProcess;
  private threadId?:string;
  private resumed=false;
  private sent=new Map<string,string>();
  private failure?:ChatSnapshot['failure'];
  private resumePending=false;
  private idNotified=false;
  private blockedReason='';
  private clearStderr?:()=>void;
  private resumeTimer?:ReturnType<typeof setTimeout>;

  constructor(private options:TurnOptions){
    if(options.sessionId!==undefined){if(!isSessionRecordId(options.sessionId))throw Error('올바른 대화 ID가 필요해요.');this.threadId=options.sessionId.toLowerCase();this.resumed=true;this.resumePending=true;}
  }

  get exitedState(){return this.state==='exited';}

  snapshot():ChatSnapshot{
    return {items:structuredClone(this.items),state:this.state,reason:this.reason,resumed:this.resumed,...(this.failure?{failure:this.failure}:{})};
  }
  note(text:string){if(!this.exitedState)this.add({role:'system-note',text});}
  private clearResumeTimer(){clearTimeout(this.resumeTimer);this.resumeTimer=undefined;}

  private add(item:ChatItem){
    if('text' in item){
      const text=redactTerminal(item.text);
      item={...item,text:new StringDecoder('utf8').write(Buffer.from(text).subarray(0,itemLimit))};
    }
    this.items.push(item);
    if(this.items.length>500)this.items.shift();
    while(Buffer.byteLength(JSON.stringify(this.items))>messageLimit)this.items.shift();
    this.events.emit('item',item);
  }

  private change(state:ChatSnapshot['state']){
    this.state=state;
    this.events.emit('state',{state,reason:this.reason});
  }

  send(text:string,key:string){
    if(typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>messageLimit||typeof key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(key))throw Error('메시지(32KB 이하)와 중복 방지 키를 확인해 주세요.');
    const hash=createHash('sha256').update(text).digest('hex'),prior=this.sent.get(key);
    if(prior){if(prior!==hash)throw Error('이미 사용한 메시지 키예요.');return;}
    if(this.state==='busy'||this.child)throw Error('응답 중이에요');
    if(this.exitedState)throw Error('종료된 대화예요.');
    if(this.blockedReason)throw Error(this.blockedReason);
    if(this.sent.size>=10000)throw Error('전송 기록 한도에 도달했어요.');
    this.sent.set(key,hash);
    this.reason='';this.failure=undefined;
    this.change('busy');
    if(this.exitedState)return;
    this.add({role:'user',text});
    if(this.exitedState)return;

    const {file,cwd,env}=this.options;
    const threadId=this.threadId;
    const modelArgs=this.options.modelArgs??[];
    const args=threadId?['exec','resume','--json',...modelArgs,threadId,'-']:['exec','--json',...modelArgs,'-'];
    let child:ChatProcess;
    try{
      child=(this.options.spawn??spawn)(file,args,{cwd,env,shell:false,stdio:['pipe','pipe','pipe'],windowsHide:true});
    }catch{
      this.fail('Codex 프로세스를 시작할 수 없어요.');
      return;
    }
    this.child=child;
    this.resumed=threadId!==undefined;
    const active=()=>this.child===child;
    let pendingError=false,stderr='',exited=false;
    this.clearStderr=()=>{stderr='';};
    const waitForClose=(failed:boolean)=>{
      if(!active())return;
      pendingError||=failed;
      if(!this.resumeTimer)this.resumeTimer=setTimeout(()=>{
        if(!active())return;
        this.failure='RESUME_FAILED';fail('',false,true);
        if(!exited)this.kill(child);
      },5000);
      this.change('busy');
    };
    const fail=(reason:string,kill=true,final=false)=>{
      if(!active())return;
      if(this.resumePending&&!final){waitForClose(true);return;}
      this.child=undefined;
      this.clearResumeTimer();stderr='';
      if(kill)this.kill(child);
      this.fail(reason);
    };
    let completed=false;
    const handle=(event:any)=>{
      switch(event?.type){
        case 'thread.started':
          if(typeof event.thread_id!=='string'||!isSessionRecordId(event.thread_id)||
            (this.threadId&&event.thread_id.toLowerCase()!==this.threadId)){
            if(this.threadId)this.blockedReason=changedIdText;
            fail('Codex 대화 ID를 확인할 수 없어요.',true,true);
            return;
          }
          this.threadId=event.thread_id.toLowerCase();
          if(!this.idNotified){this.idNotified=true;this.events.emit('session-id',this.threadId);}
          break;
        case 'item.completed':
          this.addCompletedItem(event.item);
          break;
        case 'turn.completed':
          if(pendingError)return;
          completed=true;
          // Keep the child owned until its streams close and its exit code is known.
          this.change(this.resumeTimer?'busy':'idle');
          break;
        case 'turn.failed':
        case 'error':
          fail('Codex 응답에 실패했어요.');
          break;
      }
    };

    const decoder=new StringDecoder('utf8');
    let buffer='',dropping=false;
    const read=(chunk:string)=>{
      for(let offset=0;offset<chunk.length&&active();){
        const end=chunk.indexOf('\n',offset);
        const part=chunk.slice(offset,end===-1?undefined:end);
        if(!dropping){
          if(buffer.length+part.length>lineLimit){buffer='';dropping=true;}
          else buffer+=part;
        }
        if(end===-1)break;
        let event:unknown;
        if(!dropping)try{event=JSON.parse(buffer);}catch{}
        buffer='';dropping=false;
        handle(event);
        offset=end+1;
      }
    };
    const close=(code:number|null)=>{
      if(!active()){stderr='';return;}
      read(decoder.end()+'\n');
      if(!active())return;
      if(code!==0||!completed||pendingError){
        if(this.resumePending)this.failure=code===1&&stderr.includes('no rollout found for thread id')?'SESSION_NOT_FOUND':'RESUME_FAILED';
        fail('Codex 프로세스가 응답을 마치지 못했어요.',false,true);
      }else{
        const waiting=this.resumeTimer!==undefined;
        this.child=undefined;this.clearResumeTimer();stderr='';this.resumePending=false;
        if(waiting)this.change('idle');
        if(!this.threadId){this.blockedReason=missingIdText;this.fail(missingIdText);}
      }
    };
    child.stdout.on('data',(chunk:Buffer|string)=>{if(active())read(typeof chunk==='string'?chunk:decoder.write(chunk));});
    child.stderr.on('data',(chunk:Buffer|string)=>{if(active())stderr=(stderr+chunk.toString()).slice(0,4096);});
    child.on('error',()=>fail('Codex 프로세스 오류가 발생했어요.'));
    child.once('close',close);
    if(this.resumePending)child.once('exit',()=>{exited=true;waitForClose(false);});
    else if(!(child instanceof ChildProcess))child.once('exit',close);
    const {stdin}=child;
    if(stdin instanceof EventEmitter)stdin.on('error',()=>fail('Codex 입력 연결이 종료됐어요.'));
    try{
      if(!('end' in stdin)||typeof stdin.end!=='function')throw Error();
      stdin.write(text);
      if(active())stdin.end();
    }catch{fail('Codex 입력 연결이 종료됐어요.');}
  }

  private addCompletedItem(item:any){
    if(item?.type==='agent_message'&&typeof item.text==='string'){
      this.add({role:'assistant',text:item.text});
    }else if(item?.type==='command_execution'){
      // Show the executable token only. Shell arguments can contain input and credentials.
      const command=typeof item.command==='string'?item.command.trimStart().match(/^[\w./:\\-]+(?=\s|$)/)?.[0]:'';
      this.add({role:'tool',name:'command_execution',summary:toolSummary(command??'')});
    }else if(item?.type==='file_change'){
      const paths=Array.isArray(item.changes)?item.changes.slice(0,3)
        .flatMap((change:unknown)=>change&&typeof change==='object'&&'path' in change&&typeof change.path==='string'?[toolSummary(change.path)]:[]):[];
      this.add({role:'tool',name:'file_change',summary:paths.join(', ').slice(0,200)});
    }
  }

  private fail(reason:string){
    if(this.exitedState)return;
    if(this.resumePending){this.failure??='RESUME_FAILED';reason=resumeText(this.failure);}
    this.reason=reason;
    this.add({role:'system-note',text:reason});
    if(!this.exitedState)this.change('idle');
  }

  private kill(child:ChatProcess){
    try{child.kill();}catch{}
  }

  stop(){
    if(this.exitedState)return;
    const child=this.child;
    this.child=undefined;
    this.clearStderr?.();this.clearStderr=undefined;
    this.clearResumeTimer();
    this.reason='사용자가 중지했어요';this.failure=undefined;
    this.change('exited');
    if(child)this.kill(child);
    this.events.emit('process-ended');
  }
}

export class AgyDeskTurn {
  readonly events=new EventEmitter();
  private items:ChatItem[]=[];
  private state:ChatSnapshot['state']='idle';
  private reason='';
  private child?:ChatProcess;
  private conversationId?:string;
  private resumed=false;
  private sent=new Map<string,string>();
  private failure?:ChatSnapshot['failure'];
  private resumePending=false;
  private idNotified=false;
  private blockedReason='';
  private clearStderr?:()=>void;
  private resumeTimer?:ReturnType<typeof setTimeout>;

  constructor(private options:TurnOptions){
    if(options.sessionId!==undefined){if(!isSessionRecordId(options.sessionId))throw Error('올바른 대화 ID가 필요해요.');this.conversationId=options.sessionId.toLowerCase();this.resumed=true;this.resumePending=true;}
  }

  get exitedState(){return this.state==='exited';}

  snapshot():ChatSnapshot{
    return {items:structuredClone(this.items),state:this.state,reason:this.reason,resumed:this.resumed,...(this.failure?{failure:this.failure}:{})};
  }
  note(text:string){if(!this.exitedState)this.add({role:'system-note',text});}
  private clearResumeTimer(){clearTimeout(this.resumeTimer);this.resumeTimer=undefined;}

  private publish(item:ChatItem){
    while(this.items.length>500||Buffer.byteLength(JSON.stringify(this.items))>messageLimit)this.items.shift();
    this.events.emit('item',item);
  }

  private add(item:ChatItem){
    if('text' in item)item={...item,text:new StringDecoder('utf8').write(Buffer.from(redactTerminal(item.text)).subarray(0,itemLimit))};
    this.items.push(item);
    this.publish(item);
  }

  private change(state:ChatSnapshot['state']){
    this.state=state;
    this.events.emit('state',{state,reason:this.reason});
  }

  send(text:string,key:string){
    if(typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>messageLimit||typeof key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(key))throw Error('메시지(32KB 이하)와 중복 방지 키를 확인해 주세요.');
    const hash=createHash('sha256').update(text).digest('hex'),prior=this.sent.get(key);
    if(prior){if(prior!==hash)throw Error('이미 사용한 메시지 키예요.');return;}
    if(this.state==='busy'||this.child)throw Error('응답 중이에요');
    if(this.exitedState)throw Error('종료된 대화예요.');
    if(this.blockedReason)throw Error(this.blockedReason);
    if(this.sent.size>=10000)throw Error('전송 기록 한도에 도달했어요.');
    this.sent.set(key,hash);
    this.reason='';this.failure=undefined;
    this.change('busy');
    if(this.exitedState)return;
    this.add({role:'user',text});
    if(this.exitedState)return;

    const {file,cwd,env}=this.options,conversationId=this.conversationId;
    const args=['--input-format','stream-json','--output-format','stream-json','--print-timeout','600s',
      ...(this.options.modelArgs??[]),...(conversationId?['--conversation',conversationId]:[]),'-p='];
    let child:ChatProcess;
    try{
      child=(this.options.spawn??spawn)(file,args,{cwd,env,shell:false,stdio:['pipe','pipe','pipe'],windowsHide:true});
    }catch{this.fail('AGY 프로세스를 시작할 수 없어요.');return;}
    this.child=child;
    this.resumed=conversationId!==undefined;
    const active=()=>this.child===child;
    let pendingError=false,notFound=false;
    let completed=false,response='',stderr='',exited=false;
    this.clearStderr=()=>{stderr='';};
    const waitForClose=(failed:boolean)=>{
      if(!active())return;
      pendingError||=failed;
      if(!this.resumeTimer)this.resumeTimer=setTimeout(()=>{
        if(!active())return;
        this.failure='RESUME_FAILED';fail('',false,true);
        if(!exited)try{child.kill();}catch{}
      },5000);
      this.change('busy');
    };
    const fail=(reason:string,kill=true,final=false)=>{
      if(!active())return;
      if(this.resumePending&&!final){
        waitForClose(true);return;
      }
      this.child=undefined;
      this.clearResumeTimer();stderr='';
      if(kill)try{child.kill();}catch{}
      this.fail(reason);
    };
    let assistant:{role:'assistant';text:string}|undefined;
    const handle=(event:any)=>{
      if(event?.event==='init'||event?.event==='result'){
        const id=event.event==='init'?event.conversation_id:event.result?.conversation_id;
        if(typeof id==='string'&&isSessionRecordId(id)){
          if(this.conversationId&&id.toLowerCase()!==this.conversationId){
            this.blockedReason=changedIdText;
            fail('AGY 대화 ID를 확인할 수 없어요.',true,true);return;
          }
          if(event.event==='init'||event.result?.status==='SUCCESS'){
            this.conversationId=id.toLowerCase();
            if(!this.idNotified){this.idNotified=true;this.events.emit('session-id',this.conversationId);}
            if(!active())return;
          }
        }
      }
      if(event?.event==='step_update'){
        const step=event.step_update;
        if(step?.step_type!=='agent_response'||typeof step.text_delta!=='string'||!step.text_delta)return;
        response=new StringDecoder('utf8').write(Buffer.from(response+step.text_delta).subarray(0,itemLimit));
        if(!assistant){assistant={role:'assistant',text:''};this.items.push(assistant);}
        assistant.text=new StringDecoder('utf8').write(Buffer.from(redactTerminal(response)).subarray(0,itemLimit));
        this.publish(assistant);
      }else if(event?.event==='result'){
        if(event.result?.status==='SUCCESS'){
          if(pendingError)return;
          completed=true;
          // Keep ownership until streams close so a bad exit cannot look successful.
          this.change(this.resumeTimer?'busy':'idle');
        }else if(event.result?.status==='ERROR'){
          if(this.resumePending){
            notFound=typeof event.result.error==='string'&&/not found/i.test(event.result.error)&&typeof event.result.conversation_id==='string'&&event.result.conversation_id.toLowerCase()===conversationId;
            fail('',false);return;
          }
          const error=typeof event.result.error==='string'?toolSummary(event.result.error):'';
          fail('AGY 응답에 실패했어요.'+(error?' '+error:''));
        }
      }
    };
    const decoder=new StringDecoder('utf8');
    let buffer='',dropping=false;
    const read=(chunk:string)=>{
      for(let offset=0;offset<chunk.length&&active();){
        const end=chunk.indexOf('\n',offset),part=chunk.slice(offset,end===-1?undefined:end);
        if(!dropping){
          if(buffer.length+part.length>lineLimit){buffer='';dropping=true;}
          else buffer+=part;
        }
        if(end===-1)break;
        let event:unknown;
        if(!dropping)try{event=JSON.parse(buffer);}catch{}
        buffer='';dropping=false;
        handle(event);offset=end+1;
      }
    };
    const close=(code:number|null)=>{
      if(!active()){stderr='';return;}
      read(decoder.end()+'\n');
      if(!active())return;
      if(code!==0||!completed||pendingError){
        const error=toolSummary(stderr);
        if(this.resumePending)this.failure=code===1&&notFound&&!response?'SESSION_NOT_FOUND':'RESUME_FAILED';
        fail('AGY 프로세스가 응답을 마치지 못했어요.'+(error?' '+error:''),false,true);
      }else{
        const waiting=this.resumeTimer!==undefined;
        this.child=undefined;this.clearResumeTimer();stderr='';this.resumePending=false;
        if(waiting)this.change('idle');
        if(!this.conversationId){this.blockedReason=missingIdText;this.fail(missingIdText);}
      }
    };
    child.stdout.on('data',(chunk:Buffer|string)=>{if(active())read(typeof chunk==='string'?chunk:decoder.write(chunk));});
    child.stderr.on('data',(chunk:Buffer|string)=>{if(active())stderr=(stderr+chunk.toString()).slice(0,itemLimit);});
    child.on('error',()=>fail('AGY 프로세스 오류가 발생했어요.'));
    child.once('close',close);
    if(this.resumePending)child.once('exit',()=>{exited=true;waitForClose(false);});
    else if(!(child instanceof ChildProcess))child.once('exit',close);
    const {stdin}=child;
    if(stdin instanceof EventEmitter)stdin.on('error',()=>fail('AGY 입력 연결이 종료됐어요.'));
    try{
      if(!('end' in stdin)||typeof stdin.end!=='function')throw Error();
      stdin.write(JSON.stringify({event:'user',message:{content:text}})+'\n');
      if(active())stdin.end();
    }catch{fail('AGY 입력 연결이 종료됐어요.');}
  }

  private fail(reason:string){
    if(this.exitedState)return;
    if(this.resumePending){this.failure??='RESUME_FAILED';reason=resumeText(this.failure);}
    this.reason=reason;
    this.add({role:'system-note',text:reason});
    if(!this.exitedState)this.change('idle');
  }

  stop(){
    if(this.exitedState)return;
    const child=this.child;
    this.child=undefined;
    this.clearStderr?.();this.clearStderr=undefined;
    this.clearResumeTimer();this.failure=undefined;this.reason='사용자가 중지했어요';
    this.change('exited');
    if(child)try{child.kill();}catch{}
    this.events.emit('process-ended');
  }
}
