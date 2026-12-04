export type SupervisorValue = null | boolean | number | string | SupervisorValue[] | { [key: string]: SupervisorValue };
export type SupervisorRecord = { [key: string]: SupervisorValue };
export type SupervisorPhase = 1 | 2 | 3 | 4 | 5;
export interface SupervisorProgress {
  phase: SupervisorPhase | null;
  phaseLabel: string;
  state: 'running' | 'interrupted' | 'waiting';
  checkName?: string;
  checkIndex?: number;
  checkTotal?: number;
  startedAt?: string;
  lastCompleted?: {phase: SupervisorPhase; label: string; at: string};
  failedChecks?: string[];
  nextActions?: ('recover' | 'recheck' | 'verify' | 'review' | 'approve')[];
  incomplete?: true;
}
export interface SupervisorTimelineEntry {
  at: string;
  phase: SupervisorPhase | null;
  label: string;
  state: 'running' | 'waiting' | 'completed' | 'failed' | 'interrupted' | 'incomplete';
  check?: string;
  source: 'events' | 'index';
}
export interface SupervisorTask {
  id: number | string | null;
  dir: string;
  title: string | null;
  agent: 'codex' | 'agy';
  status: string;
  stage?: string;
  active: string | null;
  approved: boolean;
  closed?: boolean;
  closedReason?: string;
  rework: number | null;
  seconds: number | null;
  tokens: SupervisorValue;
  lastEventAt: string | null;
  progress?: SupervisorProgress;
}
export type SupervisorDisabledCause = 'PROJECT_FOLDER_REQUIRED' | 'PROJECT_FOLDER_AMBIGUOUS';
export interface SupervisorWorker {
  agent:'codex'|'agy';
  state:'working'|'idle'|'unknown';
}
export interface SupervisorProjectSummary {
  projectId:string|null; name:string|null; enabled:boolean; cause?:SupervisorDisabledCause;
  pendingApprovals:number; pendingChoices:number;
  // Array: confirmed workers (possibly empty); null: unknown; absent: disabled or older server.
  workers?:SupervisorWorker[]|null;
}
export interface SupervisorTasksResponse { enabled: boolean; tasks: SupervisorTask[]; cause?:SupervisorDisabledCause }
export interface SupervisorTaskResponse {
  task: SupervisorTask;
  summary: SupervisorRecord | null;
  events: SupervisorRecord[];
  checks: SupervisorValue[];
  qa: SupervisorValue;
  reviewDiffBytes: number;
  timeline?: SupervisorTimelineEntry[];
}
export interface SupervisorDiffResponse { text: string; truncated: boolean; bytes: number }
export interface SupervisorChange { dirs: string[]; at: string; projectId:string|null }
export type SupervisorActionCommand = 'status' | 'list' | 'verify' | 'rework' | 'recover' | 'recheck';
export type SupervisorActionSource = 'desktop-dialog' | 'http-read';
export interface SupervisorActionRequest { command:SupervisorActionCommand; dir?:string; feedback?:string; confirmed?:boolean }
export interface SupervisorActionOutput { exitCode:number|null; output:string }
export interface SupervisorActionStarted { actionId:string }
export type SupervisorDesktopActionRequest = Omit<SupervisorActionRequest,'confirmed'> & {projectId?:string|null};
export type SupervisorDesktopActionResult = {cancelled:true} | {error:SupervisorDisabledCause} | {status:number; body:SupervisorActionStarted | SupervisorActionOutput | {error:string}};
export interface SupervisorActionResponse extends SupervisorActionOutput { state:'running'|'exited' }
export interface SupervisorRequest { id:string; at:string; text:string }
export interface SupervisorRequestCreate { text:string }
export interface SupervisorRequestsResponse { requests:SupervisorRequest[] }
export interface PendingApproval {
  projectId?:string|null;
  task:number;dir:string;title:string|null;risk:'low'|'mid'|'high'|null;
  changedFiles:string[];fileHashes:Record<string,string|null>;checks:{name:string;pass:boolean|null}[];
  qa:string|null;review:{critical:number;important:number};hashMismatch:string[];hashMissing:boolean;
}
export interface ApproveTasksRequest {taskIds:number[];via:'button'|'chat';projectId?:string|null}
export type ApproveTaskResult={task:number;ok:true}|{task:number;ok:false;reason:string};
export interface PendingChoice {
  projectId?:string|null;
  task:number;dir:string;question:string;options:string[];optionsDigest:string;
}
export type ChooseResult={ok:true}|{ok:false;reason:string};
