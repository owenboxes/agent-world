import {EventEmitter} from 'node:events';
import {randomUUID,createHash} from 'node:crypto';
import {access,realpath,stat,readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import {join,isAbsolute,dirname,delimiter,resolve,basename} from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {defaultDesks,defaultDeskPosition,isPersonalDesk,validateDesks,recoverWorkplace,normalizeProjectRoot,planProjectMigration,type Project,type Desk,type ProviderId,type RuntimeSnapshot as WorkplaceSnapshot,type ManagedTerminal as WorkplaceTerminal,type LaunchSettings} from '../shared/workplace.js';
import type {DeskChatPrepareInput,DeskChatPrepareExpected,DeskChatPrepareResponse} from '../shared/workplace.js';
import {loadPolicy,resolve as resolveModelSettings,toArgs,WORK_TYPES} from '../shared/model-settings.mjs';
import {ApprovalBroker} from './approval.js';
import {createApprovalSettings,existingClaudeStatusLine} from './approval-settings.js';
import {ActivityChannel,type AgyQuotaWindow,type ClaudeLimitsEvent} from './activity.js';
import {existingNotify,createNotifyProgram} from './notify-settings.js';
import {existingAgyStatusLine,createAgyStatusLine} from './agy-statusline-settings.js';
import {partyLayout,type CreationInput} from './creation.js';
import {HeaderChat,type ChatSpawn} from './header-chat.js';
import {HeaderConversations} from './header-conversations.js';
import {ConversationStoreError,type RenameOptions,type ConversationEdit,type ConversationCheck} from './conversation-store.js';
import {isConversationUUID,conversationLinked,type Conversation} from '../shared/conversations.js';
import {AgyDeskTurn,CodexDeskTurn} from './desk-turn.js';
import {HeaderRotation} from './header-rotation.js';
import {UsageLimits,type UsageLimitsSpawn} from './usage-limits.js';
import {Onboarding,type AuthSpawn} from './onboarding.js';
import {TokenTotals} from './token-totals.js';
import {errorClass,type ErrorLog} from './crash-log.js';
import {ClaudeTokenRecords,CodexTokenRecords,claudeTokenRoot,codexTokenRoot,isSessionRecordId} from './pty-token-records.js';

export interface PtyHandle {write(data:string):void;resize(cols:number,rows:number):void;kill():void;onData(fn:(data:string)=>void):{dispose():void};onExit(fn:(event:{exitCode:number})=>void):{dispose():void} }
export interface Provider {id:ProviderId;name:string;file:string|null;args:string[]}
export function hasFullAccess(args:readonly string[]):boolean{return args.includes('--dangerously-bypass-approvals-and-sandbox')||args.includes('--dangerously-skip-permissions');}
export interface RuntimeOptions {rotationFile?:string;defaultCwd?:string;layoutFile?:string;layoutStore?:'app-data'|'project';modelSettingsFile?:string;providers?:Provider[];hookScript?:string;agySettingsFile?:string;claudeSettingsFile?:string;spawn?:(file:string,args:string[],options:any)=>PtyHandle;chatSpawn?:ChatSpawn;
  usageLimits?:{spawn?:UsageLimitsSpawn;now?:()=>number};
  onboarding?:{gate?:boolean;spawn?:AuthSpawn;connectTimeoutMs?:number;maxLifetimeMs?:number};
  errorLog?:ErrorLog;
}
const ownIdentityKeys=/^(?:CODEX_THREAD_ID|CODEX_SESSION_ID|CLAUDECODE|CLAUDE_CODE_SESSION_ID|CLAUDE_CODE_ENTRYPOINT|CLAUDE_PID|CLAUDE_CODE_PARENT_SESSION_ID|CLAUDE_CODE_CHILD_SESSION|GEMINI_SESSION_ID|GEMINI_CLI|REASON_NETWORK_AGENT|REASON_NETWORK_SESSION|REASON_AGENT|REASON_SESSION|COPILOT_AGENT_SESSION_ID|CURSOR_AGENT)$/i;
export function childEnvironment(parent:NodeJS.ProcessEnv=process.env):Record<string,string>{return Object.fromEntries(Object.entries(parent).filter(([key,value])=>typeof value==='string'&&!ownIdentityKeys.test(key)&&!key.startsWith('AGENT_WORLD_HOOK_')&&!key.startsWith('AGENT_WORLD_EVENT_'))) as Record<string,string>;}
async function exists(file:string){try{return(await stat(file)).isFile();}catch{return false;}}
async function projectRootKey(cwd:string|undefined){
  if(!cwd)return null;
  try{return normalizeProjectRoot(await realpath(cwd));}catch{return normalizeProjectRoot(cwd);}
}
export async function discoverProviders():Promise<Provider[]>{
  const home=homedir();const win=process.platform==='win32';const require=createRequire(import.meta.url);
  const codexCandidates:string[]=[];
  if(win){
    const root=join(home,'AppData','Roaming','npm','node_modules','@openai','codex');
    codexCandidates.push(join(root,'node_modules','@openai',`codex-win32-${process.arch==='arm64'?'arm64':'x64'}`,'vendor',`${process.arch==='arm64'?'aarch64':'x86_64'}-pc-windows-msvc`,'bin','codex.exe'));
  }
  const candidates:Record<ProviderId,string[]>={codex:codexCandidates,'claude-code':[join(home,'.local','bin',win?'claude.exe':'claude')],antigravity:[join(home,'AppData','Local','agy','bin','agy.exe')]};
  for(const folder of(process.env.PATH||'').split(delimiter))if(folder)for(const [id,name] of [['codex','codex'],['claude-code','claude'],['antigravity','agy']] as const)candidates[id].push(join(folder,win?name+'.exe':name));
  const providers:Provider[]=[];
  for(const [id,name] of [['codex','Codex'],['claude-code','Claude Code'],['antigravity','Antigravity']] as const){let file:string|null=null;for(const candidate of candidates[id])if(await exists(candidate)){file=await realpath(candidate);break;}providers.push({id,name,file,args:[id==='codex'?'--dangerously-bypass-approvals-and-sandbox':'--dangerously-skip-permissions']});}
  return providers;
}
type ManagedTerminal=WorkplaceTerminal&{limitsSupported?:boolean;limitsNote?:string};
type RuntimeSnapshot=Omit<WorkplaceSnapshot,'terminals'>&{terminals:ManagedTerminal[]};
type ClaudeLimits=Pick<ClaudeLimitsEvent,'fiveHour'|'weekly'>&{readAt:string;terminalId:string};
function claudeUsageWindow(window:ClaudeLimitsEvent['fiveHour']){
  if(!window)return null;
  const reset=new Date(window.resetsAt*1000);
  return Number.isFinite(reset.getTime())?{usedPercent:window.usedPercent,resetsAt:reset.toISOString()}:null;
}
function agyUsageWindow(window:AgyQuotaWindow|null){
  if(!window)return null;
  return {usedPercent:Math.round(10000-window.remaining*10000)/100,resetsAt:new Date(window.resetsAt*1000).toISOString()};
}
interface Entry {info:ManagedTerminal;pty:PtyHandle;output:string;events:EventEmitter;claudeSessionId?:string;codexTokenRoot?:string;deskChat?:HeaderChat|CodexDeskTurn|AgyDeskTurn;stoppingPty?:boolean;personalSessionId?:string;conversationId?:string;persistPersonal?:boolean;touchNeeded?:boolean}
export class ConversationTargetError extends Error {
  constructor(public readonly code:'TARGET_CHANGED'|'SESSION_RUNNING'){
    super(code==='TARGET_CHANGED'?'대화 대상이 바뀌었어요. 대화 목록을 다시 확인해 주세요.':'이 대화가 다른 곳에서 실행 중이에요.');this.name='ConversationTargetError';
  }
}

const prepareExpectedKeys=['provider','cwd','projectId','terminalId','runId'] as const;
export function parseDeskChatPrepareInput(value:unknown):DeskChatPrepareInput{
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('책상 설정을 확인해 주세요.');
  const input=value as Record<string,unknown>,expected=input.expected;
  if(Object.keys(input).some(key=>!['deskId','provider','cwd','displayName','key','expected'].includes(key))||!Number.isInteger(input.deskId)||!['codex','claude-code','antigravity'].includes(input.provider as string)||typeof input.cwd!=='string'||!isAbsolute(input.cwd)||input.cwd.length>1024||input.cwd.includes('\0')||typeof input.key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$(?![\s\S])/.test(input.key)||Object.hasOwn(input,'displayName')&&(typeof input.displayName!=='string'||!input.displayName.trim()||input.displayName.trim().length>80))throw Error('책상 설정을 확인해 주세요.');
  if(!expected||typeof expected!=='object'||Array.isArray(expected)||Object.keys(expected).length!==5||prepareExpectedKeys.some(key=>!Object.hasOwn(expected,key)||((expected as Record<string,unknown>)[key]!==null&&typeof(expected as Record<string,unknown>)[key]!=='string')))throw Error('이전 책상 설정을 확인해 주세요.');
  return {...input,expected:{...expected}} as DeskChatPrepareInput;
}
export function deskChatPrepareTargetMatches(desk:Desk|undefined,runId:string|undefined,expected:DeskChatPrepareExpected):boolean{
  return !!desk&&(desk.provider??null)===expected.provider&&(desk.projectCwd??null)===expected.cwd&&(desk.projectId??null)===expected.projectId&&(desk.terminalId??null)===expected.terminalId&&(runId??null)===expected.runId;
}
export function deskChatPrepareBlockReason(state:{closed:boolean;creationBusy:boolean;layoutReadOnly:boolean;pending:boolean;occupied:boolean;header:boolean;projectId:boolean;projectRoot:boolean}):string|null{
  if(state.closed||state.creationBusy)return '종료 또는 생성 중이에요.';
  if(state.layoutReadOnly)return '책상 설정을 저장할 수 없어요.';
  if(state.header||state.projectId||state.projectRoot)return '개인 책상과 폴더를 선택해 주세요.';
  if(state.pending||state.occupied)return '이 책상은 사용 중이에요.';
  return null;
}
type Target={kind:'header';projectId:string|null;runId:string|null}|{kind:'desk';projectId:string|null};
type ConversationInput={target?:unknown;conversationId?:unknown;newConversation?:unknown};
const supplied=(input:object,key:string)=>Object.hasOwn(input,key)&&(input as Record<string,unknown>)[key]!==undefined;
function conversationTarget(value:unknown,kind:Target['kind'],start=false):Target{
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('대화 대상을 확인해 주세요.');
  const row=value as Record<string,unknown>,keys=kind==='header'?['kind','projectId','runId']:['kind','projectId'];
  const id=(value:unknown,max:number,nullable:boolean)=>nullable&&value===null||typeof value==='string'&&value.length>=1&&value.length<=max;
  if(Object.keys(row).length!==keys.length||keys.some(key=>!Object.hasOwn(row,key))||row.kind!==kind||!id(row.projectId,200,true)||kind==='header'&&!id(row.runId,100,start))throw Error('대화 대상을 확인해 주세요.');
  return kind==='header'?{kind,projectId:row.projectId as string|null,runId:row.runId as string|null}:{kind,projectId:row.projectId as string|null};
}
function startIntent(input:ConversationInput&{resume?:boolean},kind:Target['kind']){
  const targeted=supplied(input,'target'),saved=supplied(input,'conversationId'),fresh=supplied(input,'newConversation');
  if(fresh&&input.newConversation!==true||!targeted&&(fresh||kind==='header'&&saved)||saved&&(kind==='header'||targeted)&&!isConversationUUID(input.conversationId))throw Error('대화 시작 요청을 확인해 주세요.');
  if(targeted){conversationTarget(input.target,kind,true);if(Number(saved)+Number(fresh)+Number(kind==='header'&&input.resume===true)!==1)throw Error('이어갈 대화 또는 새 대화를 하나만 선택해 주세요.');}
}
function launchFields(input:ConversationInput,kind:Target['kind']):unknown[]{
  if(!supplied(input,'target')&&!supplied(input,'newConversation')&&!(kind==='header'&&supplied(input,'conversationId')))return [];
  const target=supplied(input,'target')?conversationTarget(input.target,kind,true):undefined;
  return [[target?target.kind==='header'?[target.kind,target.projectId,target.runId]:[target.kind,target.projectId]:null,
    supplied(input,'conversationId')?(input.conversationId as string).toLowerCase():null,supplied(input,'newConversation')?true:null]];
}
function sameConversation(a:Conversation,b:Conversation){
  return a.id===b.id&&a.kind===b.kind&&a.projectId===b.projectId&&a.deskId===b.deskId&&a.provider===b.provider&&a.cwd===b.cwd&&a.sessions.at(-1)?.provider===b.sessions.at(-1)?.provider&&a.sessions.at(-1)?.id===b.sessions.at(-1)?.id;
}
// Authentication output has no entry, desk, usage, hook or persistent log path.
class AuthTerminal {
  private output=Buffer.alloc(0);
  private attached=false;
  private ended=false;
  private stopping=false;
  private receive?: (data:string)=>void;
  private exited?: ()=>void;
  private readonly connectTimer:ReturnType<typeof setTimeout>;
  private readonly lifetimeTimer:ReturnType<typeof setTimeout>;
  private readonly subscriptions:{dispose():void}[]=[];
  constructor(private pty:PtyHandle,private onEnd:()=>void,connectTimeoutMs=30000,maxLifetimeMs=600000){
    this.connectTimer=setTimeout(()=>this.stop(),connectTimeoutMs);
    this.lifetimeTimer=setTimeout(()=>this.stop(),maxLifetimeMs);
    this.subscriptions.push(pty.onData(data=>{
      if(this.ended||this.stopping)return;
      const safe=redactTerminal(data);
      if(this.attached)this.receive?.(safe);
      else{
        let output=Buffer.concat([this.output,Buffer.from(safe)]).subarray(-65536);
        while(output.length&&(output[0]&0xc0)===0x80)output=output.subarray(1);
        this.output=Buffer.from(output);
      }
    }),pty.onExit(()=>this.finish()));
  }
  private finish(){
    if(this.ended)return;
    this.ended=true;this.output=Buffer.alloc(0);clearTimeout(this.connectTimer);clearTimeout(this.lifetimeTimer);
    for(const subscription of this.subscriptions)subscription.dispose();
    this.onEnd();const exited=this.exited;this.receive=undefined;this.exited=undefined;exited?.();
  }
  stop(){
    if(this.ended||this.stopping)return;
    this.stopping=true;this.output=Buffer.alloc(0);clearTimeout(this.connectTimer);clearTimeout(this.lifetimeTimer);
    try{this.pty.kill();}catch{/* Keep ownership until the process exits. */}
  }
  claim(){
    if(this.attached||this.ended||this.stopping)return null;
    this.attached=true;
    return{
      open:(receive:(data:string)=>void,exited:()=>void)=>{
        if(this.ended){exited();return;}
        clearTimeout(this.connectTimer);
        this.receive=receive;this.exited=exited;
        const output=this.output;this.output=Buffer.alloc(0);
        if(output.length)receive(output.toString('utf8'));
      },
      input:(data:string)=>{
        if(this.ended||this.stopping||typeof data!=='string'||Buffer.byteLength(data)>8192)throw Error('터미널 요청을 처리할 수 없어요.');
        this.pty.write(data);
      },
      resize:(cols:number,rows:number)=>{
        if(this.ended||this.stopping||!Number.isInteger(cols)||!Number.isInteger(rows)||cols<20||cols>300||rows<5||rows>150)throw Error('터미널 요청을 처리할 수 없어요.');
        this.pty.resize(cols,rows);
      },
      close:()=>this.stop(),
    };
  }
}
export class RuntimeManager {
  readonly events=new EventEmitter();
  readonly approvals=new ApprovalBroker(()=>this.changed());
  private limits!:UsageLimits;
  private readonly tokens=new TokenTotals();
  private readonly isRunning=(id:string)=>!this.closed&&this.entries.get(id)?.info.state==='running';
  private readonly codexTokens=new CodexTokenRecords(this.tokens,this.isRunning);
  private readonly codexThreads=new Map<string,Set<string>>();
  private readonly claudeTokens=new ClaudeTokenRecords(this.tokens,this.isRunning);
  private ptyTokensRead?:Promise<void>;
  private latestClaudeLimits:ClaudeLimits|null=null;
  claudeLimits(){return structuredClone(this.latestClaudeLimits);}
  async usageLimits(refresh:boolean){
    if(refresh)await this.limits.refresh();
    return this.limits.snapshot();
  }
  tokenTotals(){return this.tokens.snapshot();}
  refreshPtyTokens(){
    return this.ptyTokensRead??=Promise.all([this.codexTokens.refresh(),this.claudeTokens.refresh()])
      .then(()=>{}).finally(()=>{this.ptyTokensRead=undefined;});
  }
  ptyCodexTokensUnavailable(){return this.codexTokens.unavailable;}
  ptyClaudeTokensUnavailable(){return this.claudeTokens.unavailable;}
  readonly activity=new ActivityChannel((id,event)=>{
    const entry=this.entries.get(id);
    if(event.type==='claude-limits'){
      if(!entry||entry.info.state!=='running'||entry.info.provider!=='claude-code'||entry.info.kind==='chat'||!entry.info.limitsSupported)throw Error('Claude 세션을 확인할 수 없어요.');
      if(event.sessionId!==entry.claudeSessionId){
        this.claudeTokens.markUnavailable(id);
        throw Error('Claude 세션을 확인할 수 없어요.');
      }
      const now=this.options.usageLimits?.now?.()??Date.now();
      this.latestClaudeLimits=structuredClone({fiveHour:event.fiveHour,weekly:event.weekly,readAt:new Date(now).toISOString(),terminalId:id});
      this.limits.record('claude',{fivehour:claudeUsageWindow(event.fiveHour),weekly:claudeUsageWindow(event.weekly)},now);
      return;
    }
    if(!entry||entry.info.state!=='running'||entry.info.kind==='chat')return;
    if(event.type==='agy-state'&&event.quota&&entry.info.provider==='antigravity'&&entry.info.statusSupported){
      const {gemini5h,geminiWeekly,thirdParty5h,thirdPartyWeekly}=event.quota;
      const now=this.options.usageLimits?.now?.()??Date.now();
      this.limits.record('agy-gemini',{fivehour:agyUsageWindow(gemini5h),weekly:agyUsageWindow(geminiWeekly)},now);
      this.limits.record('agy-3p',{fivehour:agyUsageWindow(thirdParty5h),weekly:agyUsageWindow(thirdPartyWeekly)},now);
    }
    if(event.type==='agent-turn-complete'){
      entry.info.turnCompletedAt=new Date().toISOString();
      if(entry.info.provider==='codex'&&entry.info.notifySupported){
        this.codexTokens.register(id,entry.codexTokenRoot,event.threadId);
        if(this.isRunning(id)&&typeof event.threadId==='string'&&isSessionRecordId(event.threadId)){
          const threads=this.codexThreads.get(id)??new Set<string>();
          threads.delete(event.threadId);
          threads.add(event.threadId);
          if(threads.size>32)threads.delete(threads.values().next().value!);
          this.codexThreads.set(id,threads);
        }
      }
    }else{const state=event.type==='agy-state'?event.state:event.type==='UserPromptSubmit'?'busy':'idle';if(event.type==='agy-state'&&entry.info.activity===state)return;entry.info.activity=state;entry.info.activityAt=new Date().toISOString();}this.changed();
  });
  private hookUrl='';private hookCleanup=new Map<string,()=>Promise<void>>();private cleanups:Promise<void>[]=[];
  configureHookUrl(url:string){const parsed=new URL(url);if(parsed.protocol!=='http:'||parsed.hostname!=='127.0.0.1')throw Error('Invalid hook origin');this.hookUrl=new URL('/api/hooks/claude',url).href;}
  async cleanup(){if(this.closed)await Promise.allSettled([...this.launches.values(),...this.creations.values(),...this.preparations.values()].map(v=>v.result));await Promise.allSettled(this.cleanups);await this.headerConversations?.cleanup();}
  private projects:Project[]=[];
  private desks:Desk[]=defaultDesks();private entries=new Map<string,Entry>();private providers:Provider[]=[];
  private launches=new Map<string,{hash:string;result:Promise<ManagedTerminal>}>();private pendingDesks=new Set<number>();
  private preparations=new Map<string,{hash:string;result:Promise<DeskChatPrepareResponse>}>();
  private pendingSessions=new Set<string>();
  private chats=new Map<string,HeaderChat>();
  private deskChatRunIds=new Map<number,string>();
  private pendingDecisions?:(projectId:string|null)=>Promise<boolean>;
  setPendingDecisions(fn:(projectId:string|null)=>Promise<boolean>){this.pendingDecisions=fn;}
  readonly rotation:HeaderRotation;
  private rotations=new Map<string,HeaderRotation>();
  private rotationFile:string|undefined;
  rotationFor(projectId?:string|null):HeaderRotation{
    if(projectId==null)return this.rotation;
    if(typeof projectId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$(?![\s\S])/i.test(projectId)||!this.projects.some(p=>p.id===projectId))throw Error('프로젝트를 확인해 주세요.');
    let rotation=this.rotations.get(projectId);
    if(!rotation){rotation=new HeaderRotation({file:this.rotationFile?join(dirname(this.rotationFile),'projects',projectId,'header-rotation.json'):undefined});this.rotations.set(projectId,rotation);}
    return rotation;
  }
  chat(deskId:number){const desk=this.desks.find(d=>d.id===deskId);const chat=desk?.terminalId?this.chats.get(desk.terminalId):undefined;if(!chat)throw Error('책상의 대화를 찾을 수 없어요.');return chat;}
  notifyHeaderChat(text:string,projectId?:string|null){
    const desk=this.desks.find(d=>d.header&&d.provider==='claude-code'&&(projectId===undefined||(d.projectId??null)===projectId));
    if(desk?.terminalId)this.chats.get(desk.terminalId)?.notice(text);
  }
  private checkTarget(deskId:number,value:unknown,kind:Target['kind'],start=false,runId?:unknown){
    if(value===undefined)return;
    const target=conversationTarget(value,kind,start),desk=this.desks.find(d=>d.id===deskId);
    if(kind==='desk'&&(typeof runId!=='string'||runId.length<1||runId.length>100))throw Error('대화 대상을 확인해 주세요.');
    if(!desk||(desk.projectId??null)!==target.projectId||(target.kind==='header'?
      !desk.header||desk.provider!=='claude-code'||(desk.terminalId??null)!==target.runId:
      !!desk.header||this.deskChatRunIds.get(deskId)!==runId))throw new ConversationTargetError('TARGET_CHANGED');
  }
  private touchSession(provider:ProviderId,sessionId:string){try{this.headerConversations?.touch(provider,sessionId);}catch{}}
  sendChat(input:{deskId:number;text:string;key:string;target?:unknown}){
    if(input&&supplied(input,'target'))this.checkTarget(input.deskId,input.target,'header');
    const chat=this.chat(input?.deskId);
    const sessionId=this.desks.find(d=>d.id===input.deskId)?.claudeSessionId;
    chat.send(input.text,input.key);
    if(sessionId)this.touchSession('claude-code',sessionId);return{ok:true};
  }
  stopChat(deskId:number,target?:unknown){this.checkTarget(deskId,target,'header');const chat=this.chat(deskId);chat.stop();return{ok:true};}
  startChat(input:{deskId:number;resume?:boolean;key:string;workType?:unknown;taskKey?:unknown}&ConversationInput):Promise<ManagedTerminal>{
    if(this.closed||this.creationBusy)return Promise.reject(Error('앱이 종료 또는 생성 중이에요.'));
    if(!input||!Number.isInteger(input.deskId)||typeof input.key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(input.key)||input.resume!==undefined&&typeof input.resume!=='boolean')return Promise.reject(Error('책상과 중복 방지 키를 확인해 주세요.'));
    try{startIntent(input,'header');}catch(error){return Promise.reject(error);}
    const workType=WORK_TYPES.find(type=>type===input.workType)??'unknown';
    const taskKey=typeof input.taskKey==='string'&&/^[A-Za-z0-9][A-Za-z0-9-]{0,31}$(?![\s\S])/.test(input.taskKey)?input.taskKey:undefined;
    const context=this.modelSettings?[workType,taskKey]:[];
    const hash=createHash('sha256').update(JSON.stringify(['chat',input.deskId,input.resume===true,...context,...launchFields(input,'header')])).digest('hex'),previous=this.launches.get(input.key);
    if(previous)return previous.hash===hash?previous.result:Promise.reject(Error('이미 사용한 실행 키예요.'));
    try{this.checkTarget(input.deskId,input.target,'header',true);}catch(error){return Promise.reject(error);}
    const desk=this.desks.find(d=>d.id===input.deskId);
    if(!desk?.header||desk.provider!=='claude-code')return Promise.reject(Error('헤더 Claude 책상만 대화할 수 있어요.'));
    if(!desk.projectCwd)return Promise.reject(Error(supplied(input,'conversationId')?'이 대화의 작업 폴더가 달라졌어요.':'헤더 Claude 책상만 대화할 수 있어요.'));
    if(input.resume&&(!desk.claudeSessionId||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(desk.claudeSessionId)))return Promise.reject(Error('올바른 이전 대화 ID가 필요해요.'));
    let conversation:Conversation|undefined;
    try{
      if(supplied(input,'conversationId'))conversation=this.savedHeaderConversation((input.conversationId as string).toLowerCase(),desk);
      const sessionId=conversation?.sessions.at(-1)?.id??(input.resume?desk.claudeSessionId:undefined);
      if(sessionId)this.assertSessionAvailable('claude-code',sessionId);
    }catch(error){return Promise.reject(error);}
    if([...this.entries.values()].some(e=>e.info.deskId===desk.id&&e.info.state==='running'&&e.info.kind!=='chat'))return Promise.reject(Error('헤더의 기존 CLI를 먼저 종료한 뒤 대화를 열어 주세요.'));
    if(this.launches.size>=100||this.pendingDesks.has(desk.id)||[...this.entries.values()].some(e=>e.info.deskId===desk.id&&e.info.state==='running')||[...this.entries.values()].filter(e=>e.info.state==='running').length+this.pendingDesks.size>=8)return Promise.reject(Error('이 책상은 이미 실행 중이거나 동시에 실행할 수 있는 8개를 넘었어요.'));
    this.pendingDesks.add(desk.id);
    const result=this.start({provider:'claude-code',cwd:desk.projectCwd,deskId:desk.id,displayName:desk.displayName,resumeSessionId:conversation?.sessions.at(-1)?.id??(input.resume?desk.claudeSessionId:undefined),conversation,target:supplied(input,'target')?{...desk}:undefined,chat:'header',workType,taskKey}).finally(()=>this.pendingDesks.delete(desk.id));
    this.launches.set(input.key,{hash,result});return result;
  }
  private deskChatTarget(deskId:number,runId:unknown){
    if(this.closed)throw Error('앱이 종료 중이에요.');
    const desk=this.desks.find(d=>d.id===deskId);
    if(!desk?.provider||!desk.projectCwd||desk.header)throw Error('개인 책상을 확인해 주세요.');
    if(desk.provider!=='claude-code'&&desk.provider!=='codex'&&desk.provider!=='antigravity')throw Error('이 CLI의 개인 책상 대화는 아직 지원하지 않아요.');
    if(typeof runId!=='string'||this.deskChatRunIds.get(deskId)!==runId)throw Error('책상의 현재 실행 ID를 확인해 주세요.');
    return {...desk,provider:desk.provider,projectCwd:desk.projectCwd};
  }
  private activeDeskChat(deskId:number,runId:unknown){
    const desk=this.deskChatTarget(deskId,runId);
    const entry=desk.terminalId?this.entries.get(desk.terminalId):undefined;
    if(!entry?.deskChat||entry.info.state!=='running'||entry.deskChat.exitedState)throw Error('실행 중인 개인 대화가 없어요.');
    return entry.deskChat;
  }
  sendDeskChat(input:{deskId:number;runId:unknown;text:string;key:string;target?:unknown}){
    if(input&&supplied(input,'target'))this.checkTarget(input.deskId,input.target,'desk',false,input.runId);
    const chat=this.activeDeskChat(input.deskId,input.runId),desk=this.desks.find(d=>d.id===input.deskId),entry=desk?.terminalId?this.entries.get(desk.terminalId):undefined;
    chat.send(input.text,input.key);
    if(entry?.persistPersonal){if(entry.personalSessionId)this.touchSession(entry.info.provider,entry.personalSessionId);else entry.touchNeeded=true;}
    return{ok:true};
  }
  stopDeskChat(deskId:number,runId:unknown,target?:unknown){this.checkTarget(deskId,target,'desk',false,runId);this.activeDeskChat(deskId,runId).stop();return{ok:true};}
  async startDeskChat(input:{deskId:number;runId:string;key:string}&ConversationInput):Promise<ManagedTerminal>{
    if(this.creationBusy)throw Error('앱이 생성 중이에요.');
    const targeted=supplied(input,'target');
    let desk=targeted?undefined:this.deskChatTarget(input.deskId,input.runId);
    startIntent(input,'desk');
    if(targeted&&(typeof input.runId!=='string'||input.runId.length<1||input.runId.length>100))throw Error('대화 대상을 확인해 주세요.');
    if(typeof input.key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(input.key))throw Error('중복 방지 키를 확인해 주세요.');
    if(input.conversationId!==undefined&&!isConversationUUID(input.conversationId))throw Error('올바른 저장된 대화 ID가 필요해요.');
    const conversationId=(input.conversationId as string|undefined)?.toLowerCase();
    const hash=createHash('sha256').update(JSON.stringify(['desk-chat',input.deskId,input.runId,...(conversationId?[conversationId]:[]),...launchFields(input,'desk')])).digest('hex');
    const previous=this.launches.get(input.key);
    if(previous){if(previous.hash!==hash)throw Error('이미 사용한 실행 키예요.');return previous.result;}
    if(targeted){this.checkTarget(input.deskId,input.target,'desk',true,input.runId);desk=this.deskChatTarget(input.deskId,input.runId);}
    if(!desk)throw Error('개인 책상을 확인해 주세요.');
    let conversation:Conversation|undefined,conversationError:unknown;
    try{if(conversationId)conversation=this.savedPersonalConversation(conversationId,desk);}catch(error){conversationError=error;}
    const sessionId=conversation?.sessions.at(-1)?.id;if(sessionId)this.assertSessionAvailable(desk.provider,sessionId);
    const entries=[...this.entries.values()],running=entries.filter(e=>e.info.state==='running');
    if(entries.some(e=>e.info.deskId===desk.id&&e.info.kind!=='chat'&&(e.info.state==='running'||e.stoppingPty)))throw Error('책상의 기존 CLI를 먼저 종료한 뒤 대화를 열어 주세요.');
    if(this.launches.size>=100||this.pendingDesks.has(desk.id)||running.some(e=>e.info.deskId===desk.id)||running.length+this.pendingDesks.size>=8)throw Error('이 책상은 이미 실행 중이거나 동시에 실행할 수 있는 8개를 넘었어요.');
    if(conversationError)throw conversationError;
    this.pendingDesks.add(desk.id);
    const result=this.start({provider:desk.provider,cwd:desk.projectCwd,deskId:desk.id,displayName:desk.displayName,chat:'desk',runId:input.runId,personalTarget:desk,target:targeted?desk:undefined,persistPersonal:isPersonalDesk(desk,this.projects),conversation,resumeSessionId:conversation?.sessions.at(-1)?.id}).finally(()=>this.pendingDesks.delete(desk.id));
    this.launches.set(input.key,{hash,result});return result;
  }
  private savedPersonalConversation(id:string,desk:Desk):Conversation{
    const row=this.headerConversations?.personal(id);
    if(!row||row.kind!=='personal'||row.deskId!==desk.id||row.provider!==desk.provider||desk.header||!isPersonalDesk(desk,this.projects)||!row.sessions.at(-1)?.id)throw Error('저장된 대화를 확인할 수 없어요.');
    return row;
  }
  savedConversations(){return this.headerConversations?.saved()??{revision:0,readOnly:true,conversations:[]};}
  private savedHeaderConversation(id:string,desk:Desk):Conversation{
    const row=this.headerConversations?.personal(id);
    if(!row||row.kind!=='header'||row.sessions.at(-1)?.provider!=='claude-code')throw Error('저장된 대화를 확인할 수 없어요.');
    const cwd=normalizeProjectRoot(row.cwd),folder=normalizeProjectRoot(desk.projectCwd);
    if(cwd===null||folder===null)throw Error('이 대화의 작업 폴더가 달라졌어요.');
    if(this.headerConversations?.headerId(desk)!==row.id)throw Error('저장된 대화를 확인할 수 없어요.');
    if(cwd!==folder)throw Error('이 대화의 작업 폴더가 달라졌어요.');
    return row;
  }
  renameConversation(id:string,customName:string|null,options:RenameOptions){
    return this.headerConversations?.rename(id,customName,options)??Promise.reject(new ConversationStoreError('READ_ONLY'));
  }
  async editConversation(id:string,edit:ConversationEdit,check:ConversationCheck):Promise<Conversation|undefined>{
    const writer=this.headerConversations;
    if(this.closed||!writer||writer.readOnly)throw new ConversationStoreError('READ_ONLY');
    const original=writer.conversation(id);
    if(!original)throw new ConversationStoreError('NOT_FOUND');
    const reserved=new Set<string>();
    const sessions=(row:Conversation)=>JSON.stringify(row.sessions.map(s=>[s.provider,s.id]));
    const validate:ConversationCheck=row=>{
      if(this.closed||writer.readOnly)throw new ConversationStoreError('READ_ONLY');
      if(edit.action==='rebind'&&(row.kind==='personal'?edit.deskId===undefined:edit.projectId===undefined))throw new ConversationStoreError('INVALID');
      check(row);
      if(sessions(row)!==sessions(original))throw new ConversationStoreError('CONVERSATION_CHANGED');
      if(edit.action==='rebind'){
        if(row.kind==='personal'){
          const desk=this.desks.find(d=>d.id===edit.deskId),cwd=normalizeProjectRoot(row.cwd);
          if(!desk||desk.header||!isPersonalDesk(desk,this.projects)||desk.provider!==row.provider||cwd===null||normalizeProjectRoot(desk.projectCwd)!==cwd||!row.sessions.length)throw new ConversationStoreError('NOT_LINKABLE');
        }else{
          if(!this.projects.some(p=>p.id===edit.projectId)||row.projectId!==null&&this.projects.some(p=>p.id===row.projectId)||!row.sessions.length||conversationLinked(row,this.desks,this.projects))throw new ConversationStoreError('NOT_LINKABLE');
          if(writer.projectHeaderId(edit.projectId!)!==undefined)throw new ConversationStoreError('HEADER_EXISTS');
        }
      }else if(edit.action==='session'){
        const index=row.sessions.findIndex(s=>s.provider===edit.session.provider&&s.id===edit.session.id);
        if(index===-1)throw new ConversationStoreError('CONVERSATION_CHANGED');
        if(index===row.sessions.length-1)throw new ConversationStoreError('CURRENT_SESSION');
      }
      if(this.creationBusy)throw new ConversationStoreError('CONVERSATION_BUSY');
      const targets=edit.action==='session'?[edit.session]:row.sessions;
      try{for(const s of targets)this.assertSessionAvailable(s.provider,s.id,reserved,true);}
      catch(error){if(error instanceof ConversationTargetError)throw new ConversationStoreError('CONVERSATION_BUSY');throw error;}
      if(edit.action!=='session'){
        const active=(entry:Entry)=>entry.info.state==='running'||entry.stoppingPty||entry.deskChat?.exitedState===false||this.chats.get(entry.info.id)?.exitedState===false;
        if([...this.entries.values()].some(e=>e.conversationId===row.id&&active(e)))throw new ConversationStoreError('CONVERSATION_BUSY');
        if(row.kind==='header')for(const desk of this.desks){
          if(!desk.header||(writer.headerId(desk)!==row.id&&!(edit.action==='rebind'&&desk.projectId===edit.projectId)))continue;
          if(this.pendingDesks.has(desk.id)||[...this.entries.values()].some(e=>e.info.deskId===desk.id&&active(e)))throw new ConversationStoreError('CONVERSATION_BUSY');
        }
      }
    };
    validate(original);
    // Reserve the entire checked set synchronously; never consume a desk/launch slot.
    for(const session of edit.action==='session'?[edit.session]:original.sessions){
      const key=session.provider+':'+session.id.toLowerCase();this.pendingSessions.add(key);reserved.add(key);
    }
    try{return await writer.edit(id,edit,validate);}
    finally{for(const key of reserved)this.pendingSessions.delete(key);}
  }
  private creations=new Map<string,{hash:string;result:Promise<{terminals:ManagedTerminal[]}>}>();
  private creationBusy=false;
  create(input:CreationInput){
    if(this.closed||!input||!['individual','project'].includes(input.kind)||typeof input.cwd!=='string'||!Array.isArray(input.members)||input.members.length<(input.kind==='project'?2:1)||input.members.length>(input.kind==='project'?4:1)||input.members.some(m=>!m||!['codex','claude-code','antigravity'].includes(m.provider)||m.displayName!==undefined&&(typeof m.displayName!=='string'||m.displayName.length>80))||typeof input.key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(input.key))return Promise.reject(Error('생성할 에이전트와 폴더를 확인해 주세요.'));
    const hash=createHash('sha256').update(JSON.stringify([input.kind,input.cwd,input.members,input.deskId])).digest('hex'),previous=this.creations.get(input.key);
    if(previous)return previous.hash===hash?previous.result:Promise.reject(Error('같은 생성 키로 다른 에이전트를 만들 수 없어요.'));
    if(this.creationBusy||this.creations.size>=100||this.entries.size+input.members.length>100)return Promise.reject(Error('생성 요청을 처리 중이거나 기록 한도에 도달했어요.'));
    const vacant=(d:Desk)=>!this.pendingDesks.has(d.id)&&![...this.entries.values()].some(e=>e.info.deskId===d.id&&e.info.state==='running');
    const project=this.projects.find(p=>normalizeProjectRoot(input.cwd)===normalizeProjectRoot(p.rootCwd));
    const ordered=[...this.desks].sort((a,b)=>a.id-b.id);
    const candidates=project?[...ordered.filter(d=>d.projectId===project.id),...ordered.filter(d=>!d.projectId&&!d.projectCwd)]:ordered.filter(d=>!d.projectId);
    let seats=candidates.filter(vacant).slice(0,input.members.length);
    if(input.kind==='individual'&&input.deskId!==undefined){const desk=this.desks.find(d=>d.id===input.deskId);if(!desk||!vacant(desk)||desk.projectId&&desk.projectId!==project?.id)return Promise.reject(Error('빈 책상을 선택해 주세요.'));seats=[desk];}
    if(seats.length!==input.members.length||[...this.entries.values()].filter(e=>e.info.state==='running').length+this.pendingDesks.size+seats.length>8)return Promise.reject(Error('빈 책상이 부족하거나 동시 실행8개를 넘어요.'));
    const before=structuredClone(this.desks);let layout=structuredClone(this.desks);
    if(project)for(const desk of layout)if(seats.some(seat=>seat.id===desk.id))Object.assign(desk,{projectId:project.id,projectCwd:project.rootCwd});
    try{if(input.kind==='project')layout=partyLayout(layout,seats.map(d=>d.id));}catch(error){return Promise.reject(error);}
    this.creationBusy=true;seats.forEach(d=>this.pendingDesks.add(d.id));
    const result=(async()=>{const created:ManagedTerminal[]=[];try{
      this.desks=layout;await this.persist();for(let i=0;i<seats.length;i++)created.push(await this.start({provider:input.members[i].provider,cwd:project?.rootCwd??input.cwd,deskId:seats[i].id,displayName:input.members[i].displayName}));
      return{terminals:created};
    }catch(error){for(const t of created)this.stop(t.id);this.desks=before;await this.persist();throw error;}finally{this.creationBusy=false;seats.forEach(d=>this.pendingDesks.delete(d.id));this.changed();}})();
    this.creations.set(input.key,{hash,result});return result;
  }
  private persistQueue:Promise<void>=Promise.resolve();
  private layoutLoad:Promise<void>=Promise.resolve();
  private layoutReadOnly=false;
  private headerConversations?:HeaderConversations;
  private legacyHeaders:Desk[]=[];
  private initialization?:Promise<void>;
  private v1Original?:Buffer;
  private layoutNotice:RuntimeSnapshot['layoutNotice'];
  private closed=false;
  readonly defaultCwd:string;
  readonly modelSettings?:Readonly<{file:string;store:'app-data'|'project'}>;
  readonly onboarding:Onboarding;
  private authenticationTerminal?:AuthTerminal;
  claimAuthTerminal(){return this.authenticationTerminal?.claim()??null;}
  private async startAuthTerminal(){
    const provider=this.providers.find(provider=>provider.id==='antigravity');
    if(this.closed||this.authenticationTerminal||!provider?.file)throw Error('인증 터미널을 시작할 수 없어요.');
    try{
      const spawn=this.options.spawn??(await import('node-pty')).spawn;
      if(this.closed)throw Error();
      const pty=spawn(provider.file,[],{name:'xterm-256color',cols:100,rows:28,cwd:this.defaultCwd,env:childEnvironment(),useConpty:true});
      this.authenticationTerminal=new AuthTerminal(pty,()=>{this.authenticationTerminal=undefined;},this.options.onboarding?.connectTimeoutMs,this.options.onboarding?.maxLifetimeMs);
    }catch{throw Error('인증 터미널을 시작할 수 없어요.');}
  }
  constructor(private options:RuntimeOptions){
    this.defaultCwd=options.defaultCwd||process.cwd();
    if(options.layoutFile)this.headerConversations=new HeaderConversations(join(dirname(options.layoutFile),'conversations.json'),{readOnly:()=>this.layoutReadOnly,errorLog:options.errorLog,onChange:()=>this.changed()});
    this.onboarding=new Onboarding({layoutFile:options.layoutFile,provider:id=>this.providers.find(provider=>provider.id===id),environment:()=>childEnvironment(),spawn:options.onboarding?.spawn,gate:options.onboarding?.gate??options.providers===undefined,
      terminalLogin:()=>this.startAuthTerminal(),terminalBusy:()=>!!this.authenticationTerminal||[...this.entries.values()].some(entry=>entry.info.provider==='antigravity'&&entry.info.state==='running'&&(entry.info.activity==='busy'||entry.deskChat?.snapshot().state==='busy'))});
    this.events.setMaxListeners(40);
    this.rotationFile=options.rotationFile||(options.layoutFile?join(dirname(options.layoutFile),'header-rotation.json'):undefined);
    this.rotation=new HeaderRotation({file:this.rotationFile});
    const store=options.layoutStore??'project';
    const file=options.modelSettingsFile??(options.layoutFile
      ?join(dirname(options.layoutFile),store==='app-data'?'model-settings.local.json':'model-settings.json')
      :undefined);
    if(file)this.modelSettings={file,store};
  }
  initialize():Promise<void>{return this.initialization??=this.initializeOnce();}
  private async initializeOnce(){
    await this.rotation.initialize();
    this.layoutLoad=this.loadLayout();await this.layoutLoad;
    await this.headerConversations?.open(this.legacyHeaders,this.projects);
    await Promise.all(this.projects.map(project=>this.rotationFor(project.id).initialize()));
    this.providers=this.options.providers||await discoverProviders();
    if(this.closed||this.limits)return;
    const executable=this.providers.find(provider=>provider.id==='codex')?.file??null;
    const cwd=this.options.layoutFile?dirname(this.options.layoutFile):tmpdir();
    if(executable&&this.options.layoutFile){
      await mkdir(cwd,{recursive:true}).catch(()=>{});
      if(this.closed||this.limits)return;
    }
    this.limits=new UsageLimits({...this.options.usageLimits,executable,cwd});
    for(const source of ['claude','agy-gemini','agy-3p'])this.limits.record(source,{fivehour:null,weekly:null});
    void this.limits.refresh().catch(()=>{});
  }
  private async loadLayout(){
    const file=this.options.layoutFile;if(!file)return;
    try{
    let original:Buffer;
    try{original=await readFile(file);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
    let recovered:ReturnType<typeof recoverWorkplace>={version:1,projects:[],desks:defaultDesks(),moved:[],dropped:0,droppedProjects:0,orphaned:[]},reset=false;
    try{
      const parsed=JSON.parse(original.toString('utf8'));recovered=recoverWorkplace(parsed);
      this.legacyHeaders=recovered.desks.map(desk=>{
        const raw=parsed.desks.find((row:Desk)=>row?.id===desk.id);
        if(!raw||raw.header!==true||raw.provider!=='claude-code'||normalizeProjectRoot(raw.projectCwd)!==null)return desk;
        return{...desk,header:true,provider:'claude-code',projectId:recovered.projects.find(p=>p.id===raw.projectId)?.id,
          projectCwd:raw.projectCwd,claudeSessionId:typeof raw.claudeSessionId==='string'?raw.claudeSessionId:undefined,
          previousClaudeSessionIds:Array.isArray(raw.previousClaudeSessionIds)?raw.previousClaudeSessionIds.filter((id:unknown)=>typeof id==='string').slice(-10):[]};
      });
    }catch{reset=true;this.legacyHeaders=[];}
    if(!reset&&recovered.version===1)this.v1Original=original;
    const needsRecovery=reset||recovered.moved.length>0||recovered.dropped>0||recovered.droppedProjects>0||recovered.orphaned.length>0;
    if(needsRecovery){
      const backup=await this.backupLayout(file,original);
      this.v1Original=undefined;
      this.layoutNotice={moved:recovered.moved,dropped:recovered.dropped,reset,backup:basename(backup)};
    }
    // PTY ownership does not survive a restart.
    this.projects=recovered.projects;
    this.desks=recovered.desks.map(({terminalId,...desk})=>desk);
    if(needsRecovery){
      try{await this.writeLayout();}
      catch{
        this.layoutReadOnly=true;
        this.layoutNotice={...this.layoutNotice!,readOnly:true,saveFailed:true};
      }
    }
    }catch{
      this.layoutReadOnly=true;this.desks=defaultDesks();
      this.layoutNotice={moved:[],dropped:0,reset:true,backup:'',readOnly:true};
    }
  }
  dismissLayoutNotice(){this.layoutNotice=undefined;this.changed();return this.snapshot();}
  deskCodexThreads(deskId:number):readonly string[]{
    const id=this.desks.find(desk=>desk.id===deskId)?.terminalId;
    if(!id||!this.isRunning(id)||this.entries.get(id)?.info.provider!=='codex')return [];
    return [...(this.codexThreads.get(id)??[])];
  }
  snapshot():RuntimeSnapshot{
    const terminals=[...this.entries.values()].map(({info})=>{
      const launchSettings=this.chats.get(info.id)?.launchSettings??info.launchSettings;
      return {...info,...(launchSettings?{launchSettings:structuredClone(launchSettings)}:{})};
    });
    const desks=structuredClone(this.desks);
    for(const desk of desks){
      if(desk.header&&desk.provider==='claude-code'){
        const conversationId=this.headerConversations?.headerId(desk);if(conversationId)desk.conversationId=conversationId;
      }
      if(desk.header||!desk.projectCwd||(desk.provider!=='claude-code'&&desk.provider!=='codex'&&desk.provider!=='antigravity'))continue;
      let runId=this.deskChatRunIds.get(desk.id);
      if(!runId){runId=randomUUID();this.deskChatRunIds.set(desk.id,runId);}
      const entry=desk.terminalId?this.entries.get(desk.terminalId):undefined,chat=entry?.deskChat?.snapshot();
      desk.chat={runId,state:!chat?'idle':chat.state==='exited'?'stopped':'running',busy:chat?.state==='busy',items:chat?.items??[],reason:chat?.reason??'',...(chat?.failure?{failure:chat.failure}:{})};
      if(chat&&entry?.persistPersonal&&isPersonalDesk(desk,this.projects)){
        const conversationId=entry.conversationId??(entry.personalSessionId?this.headerConversations?.personalId(entry.info.provider,entry.personalSessionId):undefined);
        if(conversationId&&this.headerConversations?.personalDeskId(conversationId)===desk.id)desk.conversationId=conversationId;
      }
    }
    return{projects:structuredClone(this.projects),desks,terminals,providers:this.providers.map(({id,name,file,args})=>({id,name,available:!!file,fullAccess:hasFullAccess(args)})),defaultCwd:this.defaultCwd,approvals:this.approvals.snapshot(),approvalNotices:{...this.approvals.notices},...(this.options.layoutStore!==undefined?{layoutStore:this.options.layoutStore}:{}),...(this.layoutNotice?{layoutNotice:structuredClone(this.layoutNotice)}:{})};
  }
  private changed(){this.events.emit('change');}
  private async returnPersonalDesk(deskId:number,terminalId:string){
    const desk=this.desks[deskId];
    if(this.closed||this.creationBusy||!desk||desk.terminalId!==terminalId||desk.header||!isPersonalDesk(desk,this.projects))return;
    const [x,z]=defaultDeskPosition(desk.id);
    if(desk.x===x&&desk.z===z||this.desks.some(other=>other.id!==desk.id&&Math.hypot(other.x-x,other.z-z)<2.75))return;
    Object.assign(desk,{x,z});
    try{await this.persist();}
    catch{this.layoutNotice={moved:[],dropped:0,reset:false,backup:'',...this.layoutNotice,saveFailed:true};}
    this.changed();
  }
  private async persist(){await this.layoutLoad;if(this.layoutReadOnly)return;await this.writeLayout();}
  private async backupLayout(file:string,original:Buffer,v1=false){
    const timestamp=new Date().toISOString().replace(/[-:]/g,'').replace('T','-').slice(0,15);
    const base=file+(v1?'.backup-v1-':'.backup-')+timestamp;let backup=base;
    for(let suffix=1;;suffix++){
      try{await writeFile(backup,original,{flag:'wx',mode:0o600});return backup;}
      catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;backup=base+'-'+suffix;}
    }
  }
  private async writeLayout(){
    if(!this.options.layoutFile)return;
    const data=JSON.stringify({version:2,projects:this.projects,desks:this.desks.map(({terminalId,...d})=>d)},null,2),file=this.options.layoutFile;
    const run=this.persistQueue.catch(()=>{}).then(async()=>{
      if(this.layoutReadOnly)return;
      await mkdir(dirname(file),{recursive:true});
      if(this.v1Original){
        try{await this.backupLayout(file,this.v1Original,true);this.v1Original=undefined;}
        catch(error){
          this.layoutReadOnly=true;
          this.layoutNotice={moved:[],dropped:0,reset:false,backup:'',...this.layoutNotice,readOnly:true,saveFailed:true};
          throw error;
        }
      }
      await writeFile(file+'.tmp',data,{encoding:'utf8',mode:0o600});await rename(file+'.tmp',file);
    });
    this.persistQueue=run;await run;
  }
  private clearMismatchedProject(desk:Desk){
    if(!desk.projectId)return;
    const project=this.projects.find(p=>p.id===desk.projectId);
    if(!project||normalizeProjectRoot(desk.projectCwd)!==normalizeProjectRoot(project.rootCwd)){
      delete desk.projectId;
      if(desk.header&&this.desks.some(d=>d.id!==desk.id&&d.header&&d.projectId==null))delete desk.header;
    }
  }
  async planProjects(){
    const plan=planProjectMigration(this.desks,this.defaultCwd),root=await projectRootKey(plan.rootCwd??undefined);
    const registeredRoots=await Promise.all(this.projects.map(p=>projectRootKey(p.rootCwd)));
    return{...plan,rootCwd:root!==null&&(registeredRoots.includes(root)||this.projects.some(p=>normalizeProjectRoot(p.rootCwd)===root))?null:plan.rootCwd,projectCount:this.projects.length};
  }
  async applyProjectMigration(input:{name:string;rootCwd:string;deskIds:number[]}){
    if(this.closed||this.creationBusy)throw Error('종료 또는 생성 중에는 프로젝트를 이전할 수 없어요.');
    if(typeof input?.rootCwd!=='string'||!isAbsolute(input.rootCwd)||input.rootCwd.length>1024||input.rootCwd.includes('\0'))throw Error('존재하는 프로젝트 폴더의 절대 경로를 입력해 주세요.');
    if(typeof input.name!=='string'||!input.name.trim()||input.name.trim().length>80||!Array.isArray(input.deskIds)||input.deskIds.some(id=>!Number.isInteger(id)||id<0||id>11))throw Error('프로젝트 이름과 폴더, 책상을 확인해 주세요.');
    let rootCwd:string;try{rootCwd=await realpath(input.rootCwd);if(rootCwd.length>1024||!(await stat(rootCwd)).isDirectory())throw Error();}catch{throw Error('존재하는 프로젝트 폴더의 절대 경로를 입력해 주세요.');}
    const root=normalizeProjectRoot(rootCwd),paths=[...this.projects.map(p=>p.rootCwd),...this.desks.map(d=>d.projectCwd)];
    const roots=new Map(await Promise.all(paths.map(async cwd=>[cwd,await projectRootKey(cwd)] as const)));
    if(this.closed||this.creationBusy)throw Error('종료 또는 생성 중에는 프로젝트를 이전할 수 없어요.');
    if(this.projects.length>=32||this.projects.some(p=>(roots.get(p.rootCwd)??normalizeProjectRoot(p.rootCwd))===root))throw Error('이미 등록된 프로젝트 폴더이거나 프로젝트 한도에 도달했어요.');
    const selected=new Set(input.deskIds),desks=this.desks.filter(d=>selected.has(d.id)&&(roots.get(d.projectCwd)??normalizeProjectRoot(d.projectCwd))===root);
    if(desks.filter(d=>d.header).length>1)throw Error('한 프로젝트에는 헤더를 하나만 지정할 수 있어요.');
    const project:Project={id:randomUUID(),name:input.name.trim(),rootCwd};
    const ignoredDeskIds=[...selected].filter(id=>!desks.some(d=>d.id===id));
    const previous=desks.map(desk=>({desk,projectId:desk.projectId,projectCwd:desk.projectCwd}));
    this.projects.push(project);for(const desk of desks){desk.projectId=project.id;desk.projectCwd=rootCwd;}
    try{await this.persist();}catch(error){
      this.projects=this.projects.filter(p=>p.id!==project.id);
      for(const {desk,projectId,projectCwd} of previous){if(projectId===undefined)delete desk.projectId;else desk.projectId=projectId;desk.projectCwd=projectCwd;}
      throw error;
    }
    this.changed();return{...this.snapshot(),ignoredDeskIds};
  }
  async setHeader(deskId:number|null,projectId?:string|null){
    if(this.closed||this.creationBusy)throw Error('종료 또는 생성 중에는 헤더를 바꿀 수 없어요.');
    if(projectId!=null)this.rotationFor(projectId);
    let scope=projectId??null;
    if(deskId!==null){
      const desk=this.desks.find(d=>d.id===deskId);
      if(!desk||desk.provider!=='claude-code')throw Error('Claude Code 책상만 헤더로 지정할 수 있어요.');
      scope=desk.projectId??null;
      const entry=desk.terminalId?this.entries.get(desk.terminalId):undefined;
      if(entry?.deskChat&&entry.info.state==='running')throw Error('개인 대화를 먼저 종료한 뒤 헤더로 지정해 주세요.');
    }
    for(const desk of this.desks){
      if((desk.projectId??null)!==scope)continue;
      if(!!desk.header!==(desk.id===deskId))this.deskChatRunIds.delete(desk.id);
      if(desk.id===deskId)desk.header=true;else delete desk.header;
    }
    await this.persist();this.changed();return this.snapshot();
  }
  async updateLayout(value:unknown){if(this.creationBusy)throw Error("생성 중에는 배치를 바꿀 수 없어요.");const changed=validateDesks(value);this.desks=this.desks.map(d=>{const next=changed.find(c=>c.id===d.id);return next?{...d,x:next.x,z:next.z}:d;});await this.persist();this.changed();return this.snapshot();}
  launch(input:{provider:ProviderId;cwd:string;deskId:number;key:string;displayName?:string;
  }):Promise<ManagedTerminal>{
    if(this.closed||this.creationBusy)return Promise.reject(Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.'));
    if(!input||input.displayName!==undefined&&(typeof input.displayName!=='string'||input.displayName.length>80)||!['codex','claude-code','antigravity'].includes(input.provider)||!Number.isInteger(input.deskId)||input.deskId<0||input.deskId>11||typeof input.cwd!=='string'||!isAbsolute(input.cwd)||input.cwd.includes('\0')||typeof input.key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(input.key))return Promise.reject(Error('에이전트, 책상, 작업 폴더를 확인해 주세요.'));
    const hash=createHash('sha256').update(JSON.stringify([input.provider,input.cwd,input.deskId,input.displayName||''])).digest('hex');const previous=this.launches.get(input.key);
    if(previous)return previous.hash===hash?previous.result:Promise.reject(Error('같은 실행 키로 다른 세션을 만들 수 없어요.'));
    if(this.launches.size>=100||this.pendingDesks.has(input.deskId)||[...this.entries.values()].some(e=>e.info.deskId===input.deskId&&e.info.state==='running')||[...this.entries.values()].filter(e=>e.info.state==='running').length+this.pendingDesks.size>=8)return Promise.reject(Error('이 책상은 이미 실행 중이거나 동시에 실행할 수 있는 8개를 넘었어요.'));
    this.pendingDesks.add(input.deskId);
    const result=this.start(input).finally(()=>this.pendingDesks.delete(input.deskId));this.launches.set(input.key,{hash,result});return result;
  }
  reopen(input:{deskId:number;key:string;resume?:boolean}):Promise<ManagedTerminal>{
    if(this.closed||this.creationBusy)return Promise.reject(Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.'));
    if(!input||!Number.isInteger(input.deskId)||input.deskId<0||input.deskId>11||typeof input.key!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(input.key))return Promise.reject(Error('에이전트, 책상, 작업 폴더를 확인해 주세요.'));
    const hash=createHash('sha256').update(JSON.stringify(['reopen',input.deskId,input.resume===true])).digest('hex'),previous=this.launches.get(input.key);
    if(previous)return previous.hash===hash?previous.result:Promise.reject(Error('같은 실행 키로 다른 세션을 만들 수 없어요.'));
    const desk=this.desks.find(d=>d.id===input.deskId);
    if(input.resume===true&&desk?.provider==='claude-code'&&isConversationUUID(desk.claudeSessionId))try{this.assertSessionAvailable('claude-code',desk.claudeSessionId);}catch(error){return Promise.reject(error);}
    if(this.launches.size>=100||this.pendingDesks.has(input.deskId)||[...this.entries.values()].some(e=>e.info.deskId===input.deskId&&e.info.state==='running')||[...this.entries.values()].filter(e=>e.info.state==='running').length+this.pendingDesks.size>=8)return Promise.reject(Error('이 책상은 이미 실행 중이거나 동시에 실행할 수 있는 8개를 넘었어요.'));
    if(input.resume===true&&(!desk||desk.provider!=='claude-code'||!desk.claudeSessionId||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(desk.claudeSessionId)))return Promise.reject(Error('이전 대화를 이어 열 수 없어요. Claude Code 책상과 올바른 세션 ID가 필요해요.'));
    if(!desk?.projectCwd||!desk.provider)return Promise.reject(Error('저장된 폴더가 없어요.'));
    const saved={provider:desk.provider,cwd:desk.projectCwd,deskId:desk.id,displayName:desk.displayName,resumeSessionId:input.resume===true?desk.claudeSessionId:undefined};
    this.pendingDesks.add(desk.id);
    const result=(async()=>{
      try{saved.cwd=await realpath(saved.cwd);if(!(await stat(saved.cwd)).isDirectory())throw Error();}catch{throw Error('저장된 폴더를 찾을 수 없어요. 폴더 변경으로 다시 선택해 주세요.');}
      return this.start(saved);
    })().finally(()=>this.pendingDesks.delete(desk.id));
    this.launches.set(input.key,{hash,result});return result;
  }
  prepareDeskChat(value:unknown):Promise<DeskChatPrepareResponse>{
    let input:DeskChatPrepareInput;
    try{input=parseDeskChatPrepareInput(value);}catch(error){return Promise.reject(error);}
    const hash=createHash('sha256').update(JSON.stringify([input.deskId,input.provider,input.cwd,input.displayName??null,...prepareExpectedKeys.map(key=>input.expected[key])])).digest('hex'),previous=this.preparations.get(input.key);
    if(previous)return previous.hash===hash?previous.result:Promise.reject(Error('같은 키로 다른 설정을 저장할 수 없어요.'));
    const check=(reserved=false,cwd?:string,projectRoots:Map<string,string|null>=new Map())=>{
      const desk=this.desks.find(d=>d.id===input.deskId);
      if(!desk)throw Error('책상을 찾을 수 없어요.');
      if(!deskChatPrepareTargetMatches(desk,this.deskChatRunIds.get(desk.id),input.expected))throw new ConversationTargetError('TARGET_CHANGED');
      const occupied=[...this.entries.values()].some(entry=>entry.info.deskId===desk.id&&(entry.info.state==='running'||entry.stoppingPty||entry.deskChat?.exitedState===false||this.chats.get(entry.info.id)?.exitedState===false));
      const reason=deskChatPrepareBlockReason({closed:this.closed,creationBusy:this.creationBusy,layoutReadOnly:this.layoutReadOnly,pending:!reserved&&this.pendingDesks.has(desk.id),occupied,header:!!desk.header,projectId:desk.projectId!=null,projectRoot:cwd!==undefined&&this.projects.some(project=>normalizeProjectRoot(cwd)===(projectRoots.get(project.id)??normalizeProjectRoot(project.rootCwd)))});
      if(reason)throw Error(reason);
      if(!this.providers.some(provider=>provider.id===input.provider&&!!provider.file))throw Error('설치된 CLI를 선택해 주세요.');
      return desk;
    };
    try{check();if(this.preparations.size>=100)throw Error('설정 요청 한도를 넘었어요.');}catch(error){return Promise.reject(error);}
    this.pendingDesks.add(input.deskId);
    const result=(async()=>{
      let cwd:string;
      try{cwd=await realpath(input.cwd);if(cwd.length>1024||!(await stat(cwd)).isDirectory())throw Error();}catch{throw Error('실재하는 작업 폴더를 선택해 주세요.');}
      const projectRoots=new Map(await Promise.all(this.projects.map(async project=>[project.id,await projectRootKey(project.rootCwd)] as const)));
      const desk=check(true,cwd,projectRoots),before={...desk},oldRun=this.deskChatRunIds.get(desk.id),runId=randomUUID();
      desk.provider=input.provider;desk.projectCwd=cwd;
      if(input.displayName!==undefined)desk.displayName=input.displayName.trim();
      delete desk.terminalId;delete desk.conversationId;
      this.deskChatRunIds.set(desk.id,runId);
      try{await this.persist();if(this.layoutReadOnly)throw Error();}
      catch{
        const current=this.desks.find(d=>d.id===desk.id)!;
        for(const field of ['provider','projectCwd','displayName','projectId','terminalId','conversationId'] as const){delete current[field];if(Object.hasOwn(before,field))Object.assign(current,{[field]:before[field]});}
        if(oldRun===undefined)this.deskChatRunIds.delete(desk.id);else this.deskChatRunIds.set(desk.id,oldRun);
        throw Error('책상 설정을 저장하지 못했어요.');
      }
      this.changed();return {snapshot:this.snapshot(),deskId:desk.id,runId};
    })().finally(()=>this.pendingDesks.delete(input.deskId));
    this.preparations.set(input.key,{hash,result});return result;
  }
  async changeDeskFolder(input:{deskId:number;cwd:string}){
    if(this.closed||this.creationBusy)throw Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.');
    const desk=this.desks.find(d=>d.id===input?.deskId);
    if(!desk)throw Error('책상을 찾을 수 없어요.');
    if(this.pendingDesks.has(desk.id)||[...this.entries.values()].some(e=>e.info.deskId===desk.id&&e.info.state==='running'))throw Error('이 책상은 이미 실행 중이에요.');
    if(!desk.projectCwd||!desk.provider)throw Error('저장된 폴더가 없어요.');
    this.pendingDesks.add(desk.id);
    try{
      if(typeof input.cwd!=='string'||!isAbsolute(input.cwd)||input.cwd.length>1024||input.cwd.includes('\0'))throw Error('존재하는 작업 폴더의 절대 경로를 입력해 주세요.');
      let cwd:string;try{cwd=await realpath(input.cwd);if(cwd.length>1024||!(await stat(cwd)).isDirectory())throw Error();}catch{throw Error('존재하는 작업 폴더의 절대 경로를 입력해 주세요.');}
      if(this.closed||this.creationBusy)throw Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.');
      const current=this.desks.find(d=>d.id===desk.id)!;
      if(!current.projectCwd||!current.provider)throw Error('저장된 폴더가 없어요.');
      this.deskChatRunIds.delete(desk.id);
      if(current.terminalId&&this.entries.get(current.terminalId)?.deskChat)delete current.terminalId;
      current.projectCwd=cwd;this.clearMismatchedProject(current);await this.persist();this.changed();return this.snapshot();
    }finally{this.pendingDesks.delete(desk.id);}
  }
  private assertSessionAvailable(provider:ProviderId,sessionId:string,reserved?:Set<string>,editing=false){
    const key=provider+':'+sessionId.toLowerCase();
    if(this.pendingSessions.has(key)&&!reserved?.has(key)||[...this.entries.values()].some(entry=>{
      if(entry.info.provider!==provider||entry.info.state!=='running'&&!entry.stoppingPty&&!(editing&&(entry.deskChat instanceof HeaderChat&&!entry.deskChat.exitedState||this.chats.get(entry.info.id)?.exitedState===false)))return false;
      const current=entry.deskChat?entry.personalSessionId:entry.claudeSessionId;
      return current?.toLowerCase()===sessionId.toLowerCase();
    }))throw new ConversationTargetError('SESSION_RUNNING');
    return key;
  }
  private reserveSession(provider:ProviderId,sessionId:string){
    const key=this.assertSessionAvailable(provider,sessionId);this.pendingSessions.add(key);return key;
  }
  private preparedTarget(input:{deskId:number;target?:Desk;runId?:string;chat?:'header'|'desk'}){
    const target=input.target;if(!target)return;
    const current=this.desks.find(d=>d.id===input.deskId);
    if(!current||current.terminalId!==target.terminalId||current.header!==target.header||current.provider!==target.provider||current.projectId!==target.projectId||current.projectCwd!==target.projectCwd||input.chat==='desk'&&this.deskChatRunIds.get(input.deskId)!==input.runId)throw new ConversationTargetError('TARGET_CHANGED');
  }
  private async start(input:{provider:ProviderId;cwd:string;deskId:number;displayName?:string;resumeSessionId?:string;chat?:'header'|'desk';runId?:string;workType?:string;taskKey?:string;personalTarget?:Desk;persistPersonal?:boolean;conversation?:Conversation;target?:Desk}):Promise<ManagedTerminal>{
    const reservation=input.resumeSessionId?this.reserveSession(input.provider,input.resumeSessionId):undefined;
    let launchId:string|undefined,registered=false;
    try{
    const provider=this.providers.find(p=>p.id===input.provider);if(!provider?.file)throw Error('설치된 CLI 실행 파일을 찾을 수 없어요.');
    let cwd:string;try{cwd=await realpath(input.cwd);if(!(await stat(cwd)).isDirectory())throw Error();}catch{throw Error('존재하는 작업 폴더의 절대 경로를 입력해 주세요.');}
    if(this.closed)throw Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.');
    const personal=input.chat==='desk';
    this.preparedTarget(input);
    const personalDesk=personal?this.deskChatTarget(input.deskId,input.runId):undefined;
    const id=personal?input.runId!:randomUUID(),args=personal?[]:[...provider.args],env=childEnvironment();
    launchId=id;
    const claudeSessionId=provider.id==='claude-code'?(input.resumeSessionId||randomUUID()):undefined;
    if(claudeSessionId&&!input.chat)args.push(input.resumeSessionId?'--resume':'--session-id',claudeSessionId);
    const fullAccess=hasFullAccess(args);
    const approvalSupported=provider.id==='claude-code'&&fullAccess&&!!this.hookUrl;
    let statusLineSource:string|undefined,limitsSupported=false,limitsNote='';
    const approvalScript=this.options.hookScript||resolve('hooks/claude-approval.cjs');
    if(provider.id==='claude-code'&&!input.chat){
      if(!this.hookUrl)limitsNote='한도 수신 경로 없음';
      else if(await existingClaudeStatusLine([
        this.options.claudeSettingsFile??join(homedir(),'.claude','settings.json'),
        join(cwd,'.claude','settings.json'),
        join(cwd,'.claude','settings.local.json'),
      ]))limitsNote='기존 statusline 설정 유지';
      else statusLineSource=join(dirname(approvalScript),'claude-statusline.cjs');
    }
    if(this.closed)throw Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.');
    if(approvalSupported||statusLineSource){
      const files=await createApprovalSettings({approvalSource:approvalSupported?approvalScript:undefined,statusLineSource});
      if(this.closed){await files.cleanup?.();throw Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.');}
      if(files.settings){this.hookCleanup.set(id,files.cleanup);args.push('--settings',files.settings);}
      limitsSupported=files.limitsSupported;limitsNote=files.limitsNote||limitsNote;
    }
    const registerClaudeApproval=()=>{
      env.AGENT_WORLD_HOOK_TERMINAL=id;env.AGENT_WORLD_HOOK_SECRET=this.approvals.register(id);env.AGENT_WORLD_HOOK_URL=this.hookUrl;
    };
    if(approvalSupported)registerClaudeApproval();
    let notifySupported=false,notifyNote='';
    if(provider.id==='codex'&&fullAccess&&this.hookUrl){
      if(await existingNotify())notifyNote='기존 notify 또는 프로필 설정 유지 · 턴 완료 관측 미지원';
      else{const files=await createNotifyProgram(join(dirname(this.options.hookScript||resolve('hooks/claude-approval.cjs')),'codex-notify.cjs'));if(this.closed){await files.cleanup();throw Error('앱이 종료 중이에요.');}this.hookCleanup.set(id,files.cleanup);args.push('-c','notify='+JSON.stringify(files.program));notifySupported=true;}
    }
    let statusSupported=false,statusNote='';
    if(provider.id==='antigravity'&&!input.chat){
      if(!this.hookUrl)statusNote='상태 수신 경로 없음';
      else if(await existingAgyStatusLine(this.options.agySettingsFile))statusNote='기존 statusline 설정 유지';
      else{
        if(this.closed)throw Error('앱이 종료 중이에요.');
        const files=await createAgyStatusLine(join(dirname(this.options.hookScript||resolve('hooks/claude-approval.cjs')),'agy-statusline.cjs'));
        if(this.closed){if(files.ok)await files.cleanup();throw Error('앱이 종료 중이에요.');}
        if(files.ok){this.hookCleanup.set(id,files.cleanup);args.push('--settings',files.settings);statusSupported=true;}else statusNote=files.note;
      }
    }
    if(approvalSupported||notifySupported||statusSupported||limitsSupported){env.AGENT_WORLD_EVENT_TERMINAL=id;env.AGENT_WORLD_EVENT_SECRET=this.activity.register(id);env.AGENT_WORLD_EVENT_URL=new URL('/api/hooks/activity',this.hookUrl).href;}
    if(this.closed){this.disposeApproval(id);throw Error('앱이 종료 중이므로 CLI를 시작할 수 없어요.');}
    const policyFile=this.modelSettings?.file;
    let pty:PtyHandle|undefined;let chat:HeaderChat|CodexDeskTurn|AgyDeskTurn|undefined;let launchSettings:LaunchSettings|undefined;
    let restartReserved=false;
    const releaseRestart=()=>{if(restartReserved){restartReserved=false;this.pendingDesks.delete(input.deskId);}};
    const recordRoot=notifySupported&&!input.chat?codexTokenRoot(env):undefined;
    const transcriptRoot=claudeSessionId&&!input.chat?claudeTokenRoot(env):undefined;
    try{
      if(personalDesk){
        const policy=policyFile?(await loadPolicy(policyFile)).policy:undefined;
        if(this.closed)throw Error();
        this.preparedTarget(input);
        const current=this.deskChatTarget(input.deskId,input.runId),target=input.personalTarget!;
        if(current.terminalId!==target.terminalId||current.provider!==target.provider||current.projectCwd!==target.projectCwd||current.projectId!==target.projectId)throw Error('저장된 대화를 확인할 수 없어요.');
        if(input.conversation){
          const latest=this.savedPersonalConversation(input.conversation.id,current);
          if(!sameConversation(latest,input.conversation))throw Error('저장된 대화를 확인할 수 없어요.');
          if(normalizeProjectRoot(cwd)!==normalizeProjectRoot(latest.cwd))throw Error('이 대화의 작업 폴더가 달라졌어요.');
        }
        const agent=provider.id==='claude-code'?'claude':provider.id;
        const resolved=resolveModelSettings({agent,policy});
        const modelArgs=toArgs(agent,resolved);
        const {modelArg,effortArg,source,fallbackReason}=resolved;
        launchSettings={modelArg,effortArg,source,fallbackReason};
        // HeaderChat supplies a work type; personal chats must use only the agent's effort.
        const modelSettings={policy:{...policy,headerClaude:{mode:'fixed'}}};
        chat=provider.id==='codex'
          ?new CodexDeskTurn({file:provider.file,cwd,env,spawn:this.options.chatSpawn,modelArgs,sessionId:input.resumeSessionId})
          :provider.id==='antigravity'
          ?new AgyDeskTurn({file:provider.file,cwd,env,spawn:this.options.chatSpawn,modelArgs,sessionId:input.resumeSessionId})
          :new HeaderChat({file:provider.file,args,cwd,desk:personalDesk,sessionId:claudeSessionId!,env,spawn:this.options.chatSpawn,personal:true,persistSession:!!this.headerConversations&&input.persistPersonal===true,resume:!!input.resumeSessionId,modelSettings});
      }else if(input.chat){
        const modelSettings=policyFile?{
          policy:(await loadPolicy(policyFile)).policy,
          reload:async()=>(await loadPolicy(policyFile)).policy,
          workType:input.workType??'unknown',
          taskKey:input.taskKey
        }:undefined;
        if(this.closed)throw Error();
        const desk=this.desks.find(d=>d.id===input.deskId)!;
        const projectId=desk.projectId??null,rotation=this.rotationFor(projectId);
        await rotation.initialize();
        if(this.closed)throw Error();
        this.preparedTarget(input);
        if(input.conversation){
          const latest=this.savedHeaderConversation(input.conversation.id,this.desks.find(d=>d.id===input.deskId)!);
          if(!sameConversation(latest,input.conversation))throw Error('저장된 대화를 확인할 수 없어요.');
          if(normalizeProjectRoot(cwd)===null||normalizeProjectRoot(cwd)!==normalizeProjectRoot(latest.cwd))throw Error('이 대화의 작업 폴더가 달라졌어요.');
        }
        const canRestart=()=>!this.closed&&this.desks.some(d=>d.id===desk.id&&d.header&&d.terminalId===id&&(d.projectId??null)===projectId);
        const rotationEnabled=()=>canRestart()&&rotation.snapshot().enabled;
        const usageFile=this.rotationFile?join(dirname(this.rotationFile),...(projectId?['projects',projectId]:[]),'header-usage.jsonl'):undefined;
        chat=new HeaderChat({file:provider.file,args:provider.args,cwd,desk,sessionId:claudeSessionId!,resume:!!input.resumeSessionId,settings:approvalSupported?args.at(-1):undefined,env,spawn:this.options.chatSpawn,tokenTotals:this.tokens,errorLog:this.options.errorLog,...(modelSettings?{modelSettings}:{}),...(usageFile?{usageFile}:{}),rotation:{
          enabled:rotationEnabled,
          canRestart,
          pendingDecisions:()=>this.pendingDecisions?.(projectId)??Promise.resolve(false),
          reserve:()=>rotation.reserve(),
          prepareRestart:async active=>{
            const running=[...this.entries.values()].filter(e=>e.info.state==='running');
            if(this.creationBusy||this.pendingDesks.has(desk.id)||running.some(e=>e.info.deskId===desk.id)||running.length+this.pendingDesks.size>=8)throw Error('대화 실행 한도 초과');
            this.pendingDesks.add(desk.id);restartReserved=true;
            if(!approvalSupported)return;
            const files=await createApprovalSettings(approvalScript);
            if(!active()||!canRestart()){await files.cleanup();return;}
            this.hookCleanup.set(id,files.cleanup);
            registerClaudeApproval();
            env.AGENT_WORLD_EVENT_SECRET=this.activity.register(id);
            return files.settings;
          },
          persist:async(session,active,autoStarted)=>{
            const current=this.desks.find(d=>d.id===desk.id);
            if(!canRestart()||!current||this.layoutReadOnly||(active&&!active()))throw Error('교체 저장 실패');
            const previous={claudeSessionId:current.claudeSessionId,previousClaudeSessionIds:current.previousClaudeSessionIds};
            const entry=this.entries.get(id),previousEntrySessionId=entry?.claudeSessionId;
            const restore=()=>{
              const latest=this.desks.find(d=>d.id===desk.id);
              if(latest?.terminalId===id&&latest.claudeSessionId===session.claudeSessionId){
                Object.assign(latest,previous);
                if(entry&&this.entries.get(id)===entry&&entry.claudeSessionId===session.claudeSessionId)entry.claudeSessionId=previousEntrySessionId;
              }
            };
            Object.assign(current,session);
            if(entry)entry.claudeSessionId=session.claudeSessionId;
            const connection={projectId:current.projectId??null,deskId:current.id,cwd,sessionId:session.claudeSessionId,autoStarted};
            try{await this.persist();}catch(error){restore();throw error;}
            if(active&&!active()){restore();await this.persist();return;}
            if(canRestart()&&!this.layoutReadOnly&&current.provider==='claude-code'&&!this.chats.get(id)?.exitedState)this.headerConversations?.record(connection);
            if(!active)this.changed();
          }
        }});
      }else{
        const spawn=this.options.spawn||(await import('node-pty')).spawn;
        if(this.closed)throw Error();
        if(policyFile){
          const {policy}=await loadPolicy(policyFile);
          if(this.closed)throw Error();
          const agent=provider.id==='claude-code'?'claude':provider.id;
          const resolved=resolveModelSettings({agent,policy});
          let {modelArg,effortArg,fallbackReason}=resolved;
          try{args.push(...toArgs(agent,resolved));}
          catch{modelArg=null;effortArg=null;fallbackReason='모델·effort 실행 인자를 만들 수 없어요';}
          launchSettings={modelArg,effortArg,source:resolved.source,fallbackReason};
        }
        pty=spawn(provider.file,args,{name:'xterm-256color',cols:100,rows:28,cwd,env,useConpty:true});
      }
      if(chat){const current=chat;pty={write(){throw Error('채팅 API를 사용해 주세요.');},resize(){},kill:()=>current.stop(),onData:()=>({dispose(){}}),onExit:()=>({dispose(){}})};}
      if(!pty)throw Error();
    }catch(error){
      this.disposeApproval(id);
      if(error instanceof ConversationTargetError||(personal||input.conversation)&&error instanceof Error&&['저장된 대화를 확인할 수 없어요.','이 대화의 작업 폴더가 달라졌어요.'].includes(error.message))throw error;
      throw Error('에이전트 터미널을 시작할 수 없어요.');
    }
    const info:ManagedTerminal={id,provider:input.provider,cwd,deskId:input.deskId,state:'running',createdAt:new Date().toISOString(),exitCode:null,fullAccess,approvalSupported,displayName:typeof input.displayName==='string'?input.displayName.trim().slice(0,80):'',activity:'unknown',notifySupported,notifyNote,statusSupported,statusNote,limitsSupported,limitsNote};
    if(launchSettings)info.launchSettings={...launchSettings,at:info.createdAt};
    const entry:Entry={info,pty,output:'',events:new EventEmitter(),claudeSessionId,codexTokenRoot:recordRoot};entry.events.setMaxListeners(20);this.entries.set(info.id,entry);
    entry.conversationId=input.conversation?.id;
    registered=true;if(reservation)this.pendingSessions.delete(reservation);
    const invalidateRun=()=>{if(this.desks[input.deskId].terminalId===id)this.deskChatRunIds.delete(input.deskId);};
    if(chat&&personal){
      info.kind='chat';info.activity='idle';entry.deskChat=chat;
      entry.persistPersonal=input.persistPersonal;entry.personalSessionId=input.resumeSessionId;
      chat.events.on('item',()=>this.changed());
      {
        const personalChat=chat;
        personalChat.events.once('session-id',(sessionId:string)=>{
          entry.personalSessionId=sessionId.toLowerCase();
          if(!input.persistPersonal)return;
          const current=this.desks.find(d=>d.id===input.deskId);
          if(this.closed||personalChat.exitedState||!current||current.header||!isPersonalDesk(current,this.projects)||current.terminalId!==id||current.provider!==input.provider||normalizeProjectRoot(current.projectCwd)!==normalizeProjectRoot(cwd))return;
          if(!this.headerConversations)return;
          if(this.layoutReadOnly){this.headerConversations.attachPersonal(personalChat);return;}
          if(!input.conversation)this.headerConversations.recordPersonal({deskId:input.deskId,provider:input.provider,cwd,sessionId},personalChat);
          if(entry.touchNeeded){entry.touchNeeded=false;this.touchSession(input.provider,sessionId);}
        });
      }
      chat.events.on('state',({state})=>{
        info.activityAt=new Date().toISOString();
        if(state==='exited')invalidateRun();else info.activity=state;
        this.changed();
      });
      chat.events.once('process-ended',()=>{info.state='exited';entry.events.emit('exit',null);this.changed();void this.returnPersonalDesk(input.deskId,id);});
    }else if(chat instanceof HeaderChat){
      info.kind='chat';info.activity='idle';this.chats.set(id,chat);
      this.headerConversations?.attach(input.deskId,chat);
      chat.events.on('process-stopped',()=>{info.state='exited';this.disposeApproval(id);entry.events.emit('exit',null);this.changed();});
      chat.events.on('process-restart-failed',()=>{releaseRestart();info.state='exited';this.disposeApproval(id);this.changed();});
      chat.events.on('process-resumed',()=>{releaseRestart();info.state='running';info.activity='idle';info.activityAt=new Date().toISOString();this.changed();});
      chat.events.on('state',({state})=>{info.activityAt=new Date().toISOString();if(state==='exited'){releaseRestart();info.state='exited';this.disposeApproval(id);entry.events.emit('exit',null);}else info.activity=state;this.changed();});
    }else if(claudeSessionId)this.claudeTokens.register(id,transcriptRoot,claudeSessionId);
    pty.onData(data=>{const safe=redactTerminal(data);entry.output=(entry.output+safe).slice(-65536);entry.events.emit('data',safe);});
    pty.onExit(({exitCode})=>{if(info.state==='running'||entry.stoppingPty)invalidateRun();entry.stoppingPty=false;info.state='exited';info.exitCode=exitCode;this.disposeApproval(id);this.finishPtyTokens(id);try{entry.pty.kill();}catch{}entry.events.emit('exit',exitCode);this.changed();if(!input.chat)void this.returnPersonalDesk(input.deskId,id);});
    if(!personal)this.deskChatRunIds.delete(input.deskId);
    Object.assign(this.desks[input.deskId],{terminalId:info.id,projectCwd:cwd,provider:info.provider,displayName:info.displayName,...(claudeSessionId&&!personal?{claudeSessionId}:{})});
    this.clearMismatchedProject(this.desks[input.deskId]);
    if(chat&&personal&&input.persistPersonal){
      if(this.headerConversations)this.headerConversations.attachPersonal(chat);
      else chat.note('대화 연결을 저장하지 못했어요. 대화는 계속되지만 앱을 다시 켜면 이어갈 수 없을 수 있어요.');
    }
    if(info.provider!=='claude-code'){delete this.desks[input.deskId].header;delete this.desks[input.deskId].claudeSessionId;delete this.desks[input.deskId].previousClaudeSessionIds;}
    try{await this.persist();}catch(error){this.stop(id);throw error;}
    const current=this.desks[input.deskId];
    if(!this.closed&&!this.layoutReadOnly&&!personal&&current.header&&current.provider==='claude-code'&&current.terminalId===id&&info.state==='running'&&claudeSessionId)
      this.headerConversations?.record({projectId:current.projectId??null,deskId:current.id,cwd,sessionId:claudeSessionId,autoStarted:input.resumeSessionId?null:false});
    this.changed();return structuredClone(info);
    }finally{
      if(reservation)this.pendingSessions.delete(reservation);
      if(launchId&&!registered)this.disposeApproval(launchId);
    }
  }
  terminal(id:string){const entry=this.entries.get(id);if(!entry)throw Error('앱에서 시작한 터미널을 찾을 수 없어요.');return entry;}
  input(id:string,data:string){const e=this.terminal(id);if(e.info.state!=='running'||typeof data!=='string'||Buffer.byteLength(data)>8192)throw Error('터미널 입력을 처리할 수 없어요.');e.pty.write(data);}
  resize(id:string,cols:number,rows:number){const e=this.terminal(id);if(!Number.isInteger(cols)||!Number.isInteger(rows)||cols<20||cols>300||rows<5||rows>150)throw Error('올바르지 않은 터미널 크기예요.');if(e.info.state==='running')e.pty.resize(cols,rows);}
  private disposeApproval(id:string){this.codexThreads.delete(id);this.activity.remove(id);this.approvals.cancelTerminal(id);const cleanup=this.hookCleanup.get(id);this.hookCleanup.delete(id);if(cleanup)this.cleanups.push(cleanup());}
  private finishPtyTokens(id:string){
    for(const records of [this.codexTokens,this.claudeTokens]){
      const read=records.finish(id);
      if(read)this.cleanups.push(read);
    }
  }
  stop(id:string){
    const e=this.terminal(id);
    if(e.deskChat){e.deskChat.stop();return{...e.info};}
    if(e.info.state==='running'){
      this.disposeApproval(id);
      if(this.desks[e.info.deskId].terminalId===id)this.deskChatRunIds.delete(e.info.deskId);
      e.stoppingPty=!this.options.spawn&&e.info.kind!=='chat'&&e.info.provider==='claude-code';
      e.pty.kill();e.info.state='exited';this.changed();
    }
    return{...e.info};
  }
  close(){if(this.closed)return;this.closed=true;this.headerConversations?.close();this.authenticationTerminal?.stop();this.onboarding.close();this.codexThreads.clear();this.limits?.stop();this.activity.close();this.approvals.close();for(const id of this.hookCleanup.keys())this.disposeApproval(id);this.events.emit('shutdown');for(const e of this.entries.values())if(e.info.state==='running'||e.info.kind==='chat'){e.info.state='exited';try{e.pty.kill();}catch(error){this.options.errorLog?.('runtime.close-pty-kill',errorClass(error));}}}
}
export function redactTerminal(data:string):string{
  // Never enable OSC clipboard writes; terminal text is memory-only and isolated from the public timeline.
  return data.replace(/\x1b\]52;[^\x07]*(?:\x07|\x1b\\)/g,'').replace(/\bBearer\s+[^\s\x1b]+/gi,'Bearer [REDACTED]').replace(/\bsk-[a-zA-Z0-9_-]{12,}/g,'[REDACTED]').replace(/\b(?:gh[pousr]_|github_pat_)[a-zA-Z0-9_]+/g,'[REDACTED]');
}

