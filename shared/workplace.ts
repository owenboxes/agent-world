import type {CatalogEntry,Effort,ModelPolicy,ResolvedSettings,WorkType} from './model-settings.mjs';

export type ProviderId='codex'|'claude-code'|'antigravity';
export type ChatItem={role:'user'|'assistant'|'system-note';text:string}|{role:'rotation';number:number;completed:string}|{role:'tool';name:string;summary:string}|{role:'result';contextTokens:number;contextWindow:number|null;isError:boolean};
export interface ChatSnapshot {items:ChatItem[];state:'busy'|'idle'|'exited';resumed:boolean;reason:string;failure?:'SESSION_NOT_FOUND'|'RESUME_FAILED'}
export interface DeskChatSnapshot {
  /** Current chat terminal ID, or the ID reserved for the next chat run. */
  runId:string;
  state:'idle'|'running'|'stopped';busy:boolean;items:ChatItem[];reason:string;failure?:ChatSnapshot['failure'];
}
export interface Project {id:string;name:string;rootCwd:string}
export interface Desk { projectId?:string; id:number; x:number; z:number; terminalId?:string; projectCwd?:string; provider?:ProviderId; displayName?:string; header?:boolean; claudeSessionId?:string; previousClaudeSessionIds?:string[];chat?:DeskChatSnapshot;
  conversationId?:string;
}
export interface DeskChatPrepareExpected {provider:string|null;cwd:string|null;projectId:string|null;terminalId:string|null;runId:string|null}
export interface DeskChatPrepareInput {deskId:number;provider:ProviderId;cwd:string;displayName?:string;key:string;expected:DeskChatPrepareExpected}
export interface DeskChatPrepareResponse {snapshot:RuntimeSnapshot;deskId:number;runId:string}
export interface LaunchSettings {
  workType?:string;
  taskKey?:string|null;
  modelArg:string|null;
  observedModel?:string;
  effortArg:string|null;
  source:{model:string;effort:string};
  fallbackReason:string|null;
  at?:string;
}
export interface ManagedTerminal { kind?:'pty'|'chat'; id:string; provider:ProviderId; cwd:string; deskId:number; state:'running'|'exited'|'error'; createdAt:string; exitCode:number|null; fullAccess?:boolean; approvalSupported?:boolean;displayName?:string;activity?:'unknown'|'busy'|'idle';activityAt?:string;turnCompletedAt?:string;notifySupported?:boolean;notifyNote?:string;statusSupported?:boolean;statusNote?:string;launchSettings?:LaunchSettings;}
export interface ModelSettingsView {
  available:boolean;
  file:'app-data'|'project'|null;
  policy:ModelPolicy;
  catalog:readonly Readonly<CatalogEntry>[];
  efforts:readonly Effort[];
  workTypes:readonly WorkType[];
  defaultByWorkType:Readonly<Record<WorkType,Effort>>;
  next:{claude:ResolvedSettings;codex:ResolvedSettings;antigravity:ResolvedSettings;header:Record<WorkType,ResolvedSettings>};
  loadError?:string;
}
export interface ApprovalQuestion {question:string;header?:string;options?:{label:string;description?:string}[];multiSelect?:boolean}
export interface ApprovalRequest {id:string;terminalId:string;responseToken:string;tool:'AskUserQuestion'|'ExitPlanMode';createdAt:number;content:string;questions:ApprovalQuestion[]}
export interface ApprovalAnswer {id:string;terminalId:string;responseToken:string;decision:'allow'|'deny'|'terminal';text?:string;answers?:Record<string,string>}
export interface ProviderInfo { id:ProviderId; name:string; available:boolean; fullAccess:boolean }
export interface RuntimeSnapshot { projects?:Project[]; desks:Desk[]; terminals:ManagedTerminal[]; providers:ProviderInfo[]; defaultCwd:string; approvals?:ApprovalRequest[]; approvalNotices?:Record<string,string>; layoutStore?:'app-data'|'project'; layoutNotice?:{moved:number[];dropped:number;reset:boolean;backup:string;readOnly?:boolean;saveFailed?:boolean};}
export const deskBounds={left:-12,right:5,top:-6.5,bottom:7} as const;
export function defaultDeskPosition(id:number):[number,number]{return[-10.5+(id%4)*5,-4+Math.floor(id/4)*5];}
export function defaultDesks():Desk[]{return Array.from({length:12},(_,id)=>{const[x,z]=defaultDeskPosition(id);return{id,x,z};});}
export function validateDesks(value:unknown):Desk[]{
  if(!Array.isArray(value)||value.length>12)throw Error('책상 배치가 올바르지 않아요.');
  const ids=new Set<number>();const output:Desk[]=[];
  for(const d of value){
    if(!d||!Number.isInteger(d.id)||d.id<0||d.id>11||ids.has(d.id)||!Number.isFinite(d.x)||!Number.isFinite(d.z)||d.x<deskBounds.left||d.x>deskBounds.right||d.z<deskBounds.top||d.z>deskBounds.bottom)throw Error('책상 위치가 바닥 범위를 벗어났어요.');
    ids.add(d.id);const desk:Desk={id:d.id,x:Math.round(d.x*4)/4,z:Math.round(d.z*4)/4};
    if(typeof d.terminalId==='string'&&/^[a-f0-9-]{36}$/.test(d.terminalId))desk.terminalId=d.terminalId;
    output.push(desk);
  }return output;
}
export function recoverDesks(value:unknown):{desks:Desk[];moved:number[];dropped:number}{
  if(!Array.isArray(value))throw Error('책상 배치가 올바르지 않아요.');
  const desks=defaultDesks(),ids=new Set<number>(),moved:number[]=[];let dropped=0;
  for(const row of value){
    if(!row||!Number.isInteger(row.id)||row.id<0||row.id>11||ids.has(row.id)){dropped++;continue;}
    ids.add(row.id);
    let {x,z}=row;
    if(!Number.isFinite(x)||!Number.isFinite(z)||x<deskBounds.left||x>deskBounds.right||z<deskBounds.top||z>deskBounds.bottom){
      [x,z]=defaultDeskPosition(row.id);moved.push(row.id);
    }
    const desk=validateDesks([{...row,x,z}])[0];
    // Binding metadata is loaded only from server storage, never from client layouts.
    if(typeof row.projectCwd==='string'&&row.projectCwd.length<=1024&&!row.projectCwd.includes('\0')&&/^(?:[a-zA-Z]:[\\/]|[\\/])/.test(row.projectCwd)&&['codex','claude-code','antigravity'].includes(row.provider)
      &&(!Object.hasOwn(row,'displayName')||typeof row.displayName==='string'&&row.displayName.length<=80)){
      desk.projectCwd=row.projectCwd;desk.provider=row.provider;
      if(Object.hasOwn(row,'displayName'))desk.displayName=row.displayName;
      if(row.provider==='claude-code'){
        if(row.header===true&&!desks.some(d=>d.header))desk.header=true;
        if(typeof row.claudeSessionId==='string')desk.claudeSessionId=row.claudeSessionId;
        if(Array.isArray(row.previousClaudeSessionIds))desk.previousClaudeSessionIds=row.previousClaudeSessionIds.filter((id:unknown)=>typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)).slice(-10);
      }
    }
    desks[row.id]=desk;
  }
  return{desks,moved,dropped};
}
// A comparison key only: preserve stored roots and never resolve filesystem aliases.
export function normalizeProjectRoot(path:unknown):string|null{
  if(typeof path!=='string'||path.length>1024||path.includes('\0')||!/^(?:[a-zA-Z]:[\\/]|[\\/])/.test(path))return null;
  let key=path.replace(/[\\/]+/g,'/');
  if(/^[a-zA-Z]:/.test(key))key=key.toLowerCase();
  return key==='/'||/^[a-z]:\/$/.test(key)?key:key.replace(/\/+$/,'');
}
export function recoverWorkplace(value:unknown):{version:1|2;projects:Project[];desks:Desk[];moved:number[];dropped:number;droppedProjects:number;orphaned:number[]}{
  if(!value||typeof value!=='object')throw Error('책상 저장 형식이 올바르지 않아요.');
  const input=value as {version?:unknown;projects?:unknown;desks?:unknown};
  if(input.version!==undefined&&input.version!==1&&input.version!==2)throw Error('지원하지 않는 책상 저장 버전이에요.');
  const version=input.version===2?2:1,projects:Project[]=[],orphaned:number[]=[];
  let droppedProjects=0;
  if(version===2){
    if(!Array.isArray(input.projects))throw Error('프로젝트 목록이 올바르지 않아요.');
    const ids=new Set<string>(),roots=new Set<string>();
    for(const row of input.projects){
      const root=normalizeProjectRoot(row?.rootCwd);
      if(!row||typeof row.id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.id)||typeof row.name!=='string'||!row.name.trim()||row.name.trim().length>80||root===null||ids.has(row.id)||roots.has(root)||projects.length>=32){droppedProjects++;continue;}
      ids.add(row.id);roots.add(root);projects.push({id:row.id,name:row.name.trim(),rootCwd:row.rootCwd});
    }
  }
  const recovered=recoverDesks(input.desks);
  if(version===2){
    const ids=new Set<number>(),headers=new Set<string|undefined>();
    for(const row of input.desks as any[]){
      if(!row||!Number.isInteger(row.id)||row.id<0||row.id>11||ids.has(row.id))continue;
      ids.add(row.id);
      const desk=recovered.desks[row.id];
      if(Object.hasOwn(row,'projectId')){
        const project=projects.find(p=>p.id===row.projectId);
        if(project&&normalizeProjectRoot(desk.projectCwd)===normalizeProjectRoot(project.rootCwd))desk.projectId=project.id;
        else orphaned.push(desk.id);
      }
      delete desk.header;
      if(desk.provider==='claude-code'&&row.header===true&&!headers.has(desk.projectId)){desk.header=true;headers.add(desk.projectId);}
    }
  }
  return{version,projects,...recovered,droppedProjects,orphaned};
}
export function planProjectMigration(desks:Desk[],fallbackRoot?:string):{rootCwd:string|null;candidateDeskIds:number[];personalDeskIds:number[]}{
  const header=desks.find(d=>d.header&&d.provider==='claude-code');
  const rootCwd=normalizeProjectRoot(header?.projectCwd)!==null?header!.projectCwd!:normalizeProjectRoot(fallbackRoot)!==null?fallbackRoot!:null;
  if(rootCwd===null)return{rootCwd:null,candidateDeskIds:[],personalDeskIds:[]};
  const root=normalizeProjectRoot(rootCwd),candidateDeskIds:number[]=[],personalDeskIds:number[]=[];
  for(const desk of desks)if(desk.projectCwd)(normalizeProjectRoot(desk.projectCwd)===root?candidateDeskIds:personalDeskIds).push(desk.id);
  return{rootCwd,candidateDeskIds:candidateDeskIds.sort((a,b)=>a-b),personalDeskIds:personalDeskIds.sort((a,b)=>a-b)};
}
export const DESK_ADJACENT_DISTANCE=3.2;
export function projectDeskGroups(desks:Desk[],projects:Project[]):{project:Project;desks:Desk[]}[]{
  return projects.map(project=>({project,desks:desks.filter(d=>d.projectId===project.id).sort((a,b)=>a.id-b.id)})).filter(group=>group.desks.length>0);
}
export function isPersonalDesk(desk:Desk,projects:Project[]):boolean{
  return !desk.projectId||!projects.some(project=>project.id===desk.projectId);
}
export function deskGroups(desks:Desk[]):Desk[][]{
  const visited=new Set<number>();const groups:Desk[][]=[];
  for(const first of desks){if(visited.has(first.id))continue;const group=[first];visited.add(first.id);
    for(let i=0;i<group.length;i++)for(const other of desks)if(!visited.has(other.id)&&Math.hypot(group[i].x-other.x,group[i].z-other.z)<=DESK_ADJACENT_DISTANCE){visited.add(other.id);group.push(other);}
    if(group.length>1)groups.push(group.sort((a,b)=>a.id-b.id));
  }return groups;
}
export const groupKey=(desks:Desk[])=>desks.map(d=>d.id).sort((a,b)=>a-b).join('-');
