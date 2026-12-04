import {randomBytes,createHmac,timingSafeEqual} from 'node:crypto';
type LimitWindow={usedPercent:number;resetsAt:number};
export type ClaudeLimitsEvent={type:'claude-limits';sessionId:string;fiveHour:LimitWindow|null;weekly:LimitWindow|null};
export type AgyQuotaWindow={remaining:number;resetsAt:number};
const agyQuotaKeys=['gemini5h','geminiWeekly','thirdParty5h','thirdPartyWeekly'] as const;
type AgyQuota=Record<typeof agyQuotaKeys[number],AgyQuotaWindow|null>;
type AgyStateEvent={type:'agy-state';state:'busy'|'idle'|'unknown';quota?:AgyQuota};
export type ActivityEvent={type:'UserPromptSubmit'|'Stop'}|{type:'agent-turn-complete';threadId:string;turnId:string}|AgyStateEvent|ClaudeLimitsEvent;

function validAgyWindow(value:unknown){
 if(value===null)return true;
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==2)return false;
 const {remaining,resetsAt}=value as Record<string,unknown>;
 return Object.hasOwn(value,'remaining')&&Object.hasOwn(value,'resetsAt')&&
  typeof remaining==='number'&&remaining>=0&&remaining<=1&&
  typeof resetsAt==='number'&&Number.isInteger(resetsAt)&&Math.abs(resetsAt)<=8640000000000;
}

function validAgyState(event:AgyStateEvent){
 if(!['busy','idle','unknown'].includes(event.state))return false;
 if(!Object.hasOwn(event,'quota'))return true;
 const quota=event.quota;
 return !!quota&&typeof quota==='object'&&!Array.isArray(quota)&&Object.keys(quota).length===agyQuotaKeys.length&&
  agyQuotaKeys.every(key=>Object.hasOwn(quota,key)&&validAgyWindow(quota[key]));
}

function validLimitWindow(value:unknown){
 if(value===null)return true;
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==2)return false;
 const {usedPercent,resetsAt}=value as Record<string,unknown>;
 return Object.hasOwn(value,'usedPercent')&&Object.hasOwn(value,'resetsAt')&&
  typeof usedPercent==='number'&&Number.isFinite(usedPercent)&&usedPercent>=0&&usedPercent<=100&&
  typeof resetsAt==='number'&&Number.isInteger(resetsAt)&&resetsAt>0;
}

function validClaudeLimits(event:ClaudeLimitsEvent){
 return Object.keys(event).length===4&&['type','sessionId','fiveHour','weekly'].every(key=>Object.hasOwn(event,key))&&
  typeof event.sessionId==='string'&&event.sessionId.length===36&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(event.sessionId)&&
  validLimitWindow(event.fiveHour)&&validLimitWindow(event.weekly)&&(event.fiveHour!==null||event.weekly!==null);
}

export class ActivityChannel {
 private terminals=new Map<string,{secret:string;seen:Map<string,number>;turns:Set<string>}>();
 constructor(private update:(id:string,event:ActivityEvent)=>void){}
 register(id:string){const secret=randomBytes(32).toString('hex');this.terminals.set(id,{secret,seen:new Map(),turns:new Set()});return secret;}
 remove(id:string){this.terminals.delete(id);}
 receive(id:string,nonce:string,at:number,proof:string,event:ActivityEvent){
  const row=this.terminals.get(id),now=Date.now();if(!row||!Number.isFinite(at)||Math.abs(now-at)>300000||!/^[-a-f0-9]{36}$/.test(nonce)||!event||!['UserPromptSubmit','Stop','agent-turn-complete','agy-state','claude-limits'].includes(event.type)||event.type==='agy-state'&&!validAgyState(event)||event.type==='claude-limits'&&!validClaudeLimits(event))throw Error('상태 이벤트를 확인할 수 없어요.');
  const mac=createHmac('sha256',row.secret).update(nonce+':'+at+':'+JSON.stringify(event)).digest('hex');
  if(typeof proof!=='string'||Buffer.byteLength(proof)!==64||!timingSafeEqual(Buffer.from(proof),Buffer.from(mac)))throw Error('상태 이벤트 인증 실패');
  for(const [key,time]of row.seen)if(time<now-300000)row.seen.delete(key);
  if(row.seen.has(nonce)||row.seen.size>=2000)throw Error('중복되거나 너무 많은 상태 이벤트');row.seen.set(nonce,at);
  if(event.type==='agent-turn-complete'){
   if(!/^[a-zA-Z0-9_.:-]{1,256}$/.test(event.threadId)||!/^[a-zA-Z0-9_.:-]{1,256}$/.test(event.turnId))throw Error('상태 식별자 오류');
   const key=event.threadId+':'+event.turnId;if(row.turns.has(key))return;row.turns.add(key);while(row.turns.size>128)row.turns.delete(row.turns.values().next().value!);
  }this.update(id,event);
 }
 close(){this.terminals.clear();}
}
