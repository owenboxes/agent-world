export type SupervisorDashboardId = number | string;
export type SupervisorDashboardGrade = 'A' | 'B' | 'C' | 'D';

export interface SupervisorDashboardRate {
  passed: number;
  total: number;
}

export interface SupervisorDashboardWorker {
  id: SupervisorDashboardId | null;
  phase: string | null;
  startedAt: string | null;
}

export interface SupervisorDashboardRecentTask {
  id: SupervisorDashboardId | null;
  title: string | null;
  status: string | null;
  seconds: number | null;
  rework: number | null;
  inputTokens: number | null;
  approval: {at: string; auto: boolean | null} | null;
}

export interface SupervisorDashboardResponse {
  asOf: string;
  dayZone: string;
  running: {count: number; ids: SupervisorDashboardId[]} | null;
  approvalPending: {ids: number[]} | null;
  completedDays: {date: string; count: number | null}[];
  tokenDays: {date: string; claude: number | null; codex: number | null; agy: number | null}[];
  rework: {reworked: number; total: number} | null;
  autoApproval: {enabled: boolean | null; today: number | null};
  supervisors: {codex: SupervisorDashboardWorker | null; agy: SupervisorDashboardWorker | null} | null;
  stages: {checks: SupervisorDashboardRate | null; agy: SupervisorDashboardRate | null; review: SupervisorDashboardRate | null};
  queue: {key: string; title: string; status: 'queued' | 'done' | 'running' | null}[] | null;
  audit: {warnings7d: number | null; recent: {at: string; claude: SupervisorDashboardGrade | null; codex: SupervisorDashboardGrade | null; agy: SupervisorDashboardGrade | null}[] | null};
  recent: SupervisorDashboardRecentTask[] | null;
}
