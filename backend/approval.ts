// Private runtime memory only: never send request bodies to WorldStore/logs/files.
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import type {ApprovalRequest,ApprovalAnswer,ApprovalQuestion} from '../shared/workplace.js';
export interface HookResult {hookSpecificOutput:{hookEventName:'PreToolUse';permissionDecision:'allow'|'deny';permissionDecisionReason?:string;updatedInput?:Record<string,unknown>}}
interface Pending {view:ApprovalRequest;input:Record<string,unknown>;settle:(value:HookResult|undefined)=>void;timer:ReturnType<typeof setTimeout>}
const equal=(a:unknown,b:string)=>typeof a==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export class ApprovalBroker {
 private credentials=new Map<string,string>();private pending=new Map<string,Pending>();private consumed=new Map<string,{terminalId:string;expires:number}>();private closed=false;
 readonly notices:Record<string,string>={};
 constructor(private changed:()=>void,private timeoutMs=180000){}
 register(terminalId:string):string{if(this.closed||this.credentials.has(terminalId)||this.credentials.size>=100)throw Error('승인 연결을 만들 수 없어요.');const secret=randomBytes(32).toString('hex');this.credentials.set(terminalId,secret);return secret;}
 receive(terminalId:string,id:string,mac:string,payload:unknown,issuedAt?:number):Promise<HookResult|undefined>{
  const secret=this.credentials.get(terminalId);
  if(this.closed||!secret||typeof id!=='string'||!/^[-a-f0-9]{36}$/.test(id)||issuedAt!==undefined&&(!Number.isFinite(issuedAt)||Math.abs(Date.now()-issuedAt)>300000)||!equal(mac,createHmac('sha256',secret).update(issuedAt===undefined?id:id+':'+issuedAt).digest('hex')))throw Error('승인 연결이 올바르지 않아요.');
  for(const [key,record]of this.consumed)if(record.expires<Date.now()&&!this.pending.has(key))this.consumed.delete(key);
  if(this.consumed.size>=2000){this.notices[terminalId]='승인 요청이 많아요. 잠시 뒤 앱 감지가 다시 켜져요. 지금은 터미널에서 답해 주세요.';this.changed();}
  if(this.consumed.has(id)||this.consumed.size>=2000||this.pending.size>=12)throw Error('승인 요청을 다시 사용할 수 없어요.');
  const p=payload as any;
  if(!p||p.hook_event_name!=='PreToolUse'||!['AskUserQuestion','ExitPlanMode'].includes(p.tool_name)||!p.tool_input||typeof p.tool_input!=='object'||Array.isArray(p.tool_input))throw Error('지원하지 않는 승인 요청이에요.');
  const content=JSON.stringify(p.tool_input,null,2);if(Buffer.byteLength(content)>49152)throw Error('승인 요청이 너무 커요. 터미널에서 답해 주세요.');
  const questions:ApprovalQuestion[]=p.tool_name==='AskUserQuestion'?p.tool_input.questions:[];
  if(!Array.isArray(questions)||questions.length>10||p.tool_name==='AskUserQuestion'&&!questions.length||questions.some(q=>!q||typeof q.question!=='string'||!q.question||q.question.length>4000||q.options!==undefined&&(!Array.isArray(q.options)||q.options.some(o=>!o||typeof o.label!=='string'))))throw Error('지원하지 않는 질문이에요.');
  if(new Set(questions.map(q=>q.question)).size!==questions.length){this.notices[terminalId]='같은 문구의 질문은 터미널에서 답해 주세요.';this.changed();throw Error('동일 문구 질문은 터미널에서 답해 주세요.');}
  this.consumed.set(id,{terminalId,expires:(issuedAt??Date.now())+300000});delete this.notices[terminalId];
  return new Promise(resolve=>{
   const view:ApprovalRequest={id,terminalId,responseToken:randomBytes(32).toString('hex'),tool:p.tool_name,createdAt:Date.now(),content,questions:structuredClone(questions)};
   const timer=setTimeout(()=>this.finish(id,undefined,'응답 없음 · 터미널에서 확인해 주세요.'),this.timeoutMs);timer.unref();
   this.pending.set(id,{view,input:structuredClone(p.tool_input),settle:resolve,timer});this.changed();
  });
 }
 snapshot():ApprovalRequest[]{return [...this.pending.values()].map(p=>structuredClone(p.view)).sort((a,b)=>a.createdAt-b.createdAt);}
 answer(input:ApprovalAnswer){
  const p=this.pending.get(input?.id);
  if(!p||input.terminalId!==p.view.terminalId||!this.credentials.has(input.terminalId)||!equal(input.responseToken,p.view.responseToken)||!['allow','deny','terminal'].includes(input.decision))throw Error('승인 요청이 만료됐거나 이미 응답했어요.');
  if(input.text!==undefined&&(typeof input.text!=='string'||input.text.length>4000))throw Error('응답은 4,000자 이내로 입력해 주세요.');
  if(input.decision==='terminal'){this.finish(input.id,undefined,'터미널에서 답해 주세요.');return;}
  const out:HookResult['hookSpecificOutput']={hookEventName:'PreToolUse',permissionDecision:input.decision};
  if(input.decision==='deny')out.permissionDecisionReason=input.text?.trim()||'사용자가 거절했어요.';
  else{
   let updated={...p.input};
   if(p.view.tool==='AskUserQuestion'){
    const answers=input.answers;if(!answers||p.view.questions.some(q=>typeof answers[q.question]!=='string'||!answers[q.question].trim()||answers[q.question].length>4000)||Object.keys(answers).some(k=>!p.view.questions.some(q=>q.question===k)))throw Error('각 질문에 답을 입력해 주세요.');
    updated={...updated,answers:{...answers}};
   }
   out.updatedInput=updated;
  }
  this.finish(input.id,{hookSpecificOutput:out},input.decision==='allow'?'승인 전달됨':'거절 전달됨');
 }
 cancelRequest(id:string){if(this.pending.has(id))this.finish(id,undefined,'응답 없음 · 터미널에서 확인해 주세요.');}
 cancelTerminal(terminalId:string){this.credentials.delete(terminalId);for(const [id,p]of this.pending)if(p.view.terminalId===terminalId)this.finish(id,undefined,'응답 없음 · CLI가 종료됐어요.');for(const[id,p]of this.consumed)if(p.terminalId===terminalId)this.consumed.delete(id);}
 close(){this.closed=true;for(const id of this.pending.keys())this.finish(id,undefined,'응답 없음 · 앱이 종료 중이에요.');this.credentials.clear();this.consumed.clear();for(const id of Object.keys(this.notices))delete this.notices[id];}
 private finish(id:string,result:HookResult|undefined,notice:string){const p=this.pending.get(id);if(!p)return;this.pending.delete(id);clearTimeout(p.timer);this.notices[p.view.terminalId]=notice;p.settle(result);this.changed();}
}
