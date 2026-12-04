import { posix } from 'node:path';
import type {
  SupervisorDashboardId, SupervisorDashboardRate, SupervisorDashboardRecentTask, SupervisorDashboardResponse, SupervisorDashboardWorker,
} from '../shared/supervisor-dashboard.js';
import type { SupervisorRecord } from '../shared/supervisor.js';
import type { SupervisorDashboardRecord, SupervisorFeed } from './supervisor-feed.js';
import { addDayTokens, localDate, readClaudeTokenDays, readDashboardAudit, readDashboardQueue } from './supervisor-dashboard-records.js';
import { record, tokenCount } from './supervisor-progress.js';

interface DashboardProject {
  projectRoot: string;
  supervisorDir: string;
  feed: SupervisorFeed;
}

const RUN_ACTIONS = new Set(['new', 'run', 'rework', 'verify', 'recover', 'recheck']);
const time = (value: unknown) => typeof value === 'string' ? Date.parse(value) : NaN;
const idValue = (value: unknown): SupervisorDashboardId | null => tokenCount(value) ||
  (typeof value === 'string' && /^[\p{L}\p{N}_-]{1,120}$/u.test(value)) ? value : null;
const statusValue = (value: unknown) => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : null;
const secondsValue = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

function firstApproval(index: SupervisorRecord[], asOf: number) {
  let approved: SupervisorRecord | undefined;
  for (const row of index) {
    if (row.action === 'approved' && time(row.at) <= asOf && (!approved || time(row.at) < time(approved.at))) approved = row;
  }
  return approved;
}

function reworkEvidence({index, spec, summary}: SupervisorDashboardRecord, approvedAt: number) {
  // Keep the direct/choice and draft-only exclusions of task-performance.ts.
  if ([spec, summary, ...index].some(row => row?.kind === 'direct' || row?.kind === 'choice')) return 'excluded';
  if (!spec) return null;
  if (Array.isArray(spec.owns) && spec.owns.length > 0 && spec.owns.every(path =>
    typeof path === 'string' && posix.normalize(path.replaceAll('\\', '/')).startsWith('docs/spec-drafts/'))) return 'excluded';
  if (index.some(row => row.action === 'rework' && time(row.at) <= approvedAt)) return true;
  if (index.some(row => RUN_ACTIONS.has(String(row.action)) && time(row.at) > approvedAt)) return null;
  return tokenCount(summary?.rework) ? summary.rework > 0 : null;
}

type Decision = {at: number; pass: boolean};
type WorkerStart = {at: number; phase: string};

function attemptEvidence(events: SupervisorRecord[], id: SupervisorDashboardId | null, asOf: number) {
  const traceStarts = new Map<string, number>();
  const workers = new Map<'codex' | 'agy', WorkerStart>();
  const checks = new Map<number, Decision>();
  let startedAt = NaN, boundary = -Infinity, trace: string | undefined, checkTotal = 0;
  let qa: Decision | undefined;
  let lastActivity = -Infinity;

  for (const event of events) {
    const {task_id, trace_id, agent, event: name, state} = event;
    const at = time(event.timestamp);
    if ((id !== null && task_id !== id) || !Number.isFinite(at) || at > asOf || typeof trace_id !== 'string' || !trace_id) continue;
    lastActivity = Math.max(lastActivity, at);
    if (!traceStarts.has(trace_id)) traceStarts.set(trace_id, at);
    if (trace_id !== trace) {
      if (trace !== undefined && traceStarts.get(trace_id)! <= startedAt) continue;
      trace = trace_id;
      startedAt = at;
      boundary = at;
      checks.clear(); checkTotal = 0; qa = undefined; workers.clear();
    }

    const role = agent === 'codex' ? 'codex' : agent === 'antigravity' ? 'agy' : null;
    if (name === 'retry_scheduled' || (name === 'agent_started' && role === 'codex' && state === 'REWORK')) {
      boundary = at;
      checks.clear(); checkTotal = 0; qa = undefined; workers.clear();
    }
    if (name === 'agent_started' && role && typeof state === 'string' && /^(IMPLEMENTING|REWORK|WORKING|VERIFYING)$/.test(state)) {
      workers.set(role, {at, phase: state});
    } else if (name === 'agent_finished' && role) {
      workers.delete(role);
    } else if (name === 'agent_handoff' || name === 'task_failed' || name === 'task_interrupted') {
      if (name === 'agent_handoff') boundary = at;
      workers.clear();
    }

    if (agent === 'supervisor' && event.baseline === false && (name === 'check_started' || name === 'check_finished')) {
      const {index, total} = event;
      if (!tokenCount(index) || !tokenCount(total) || index < 1 || index > total) continue;
      if (name === 'check_started' && index === 1) { checks.clear(); checkTotal = 0; }
      checkTotal ||= total;
      if (name === 'check_finished' && total === checkTotal && typeof state === 'string' && /^(PASS|FAIL|TIMED_OUT|STALLED)$/.test(state)) {
        checks.set(index, {at, pass: state === 'PASS'});
      }
    }
    // Supervisor emits this verdict after running the QA script and applying its exit/report checks.
    if (role === 'agy' && (name === 'verification_passed' || name === 'verification_failed') &&
        (state === 'PASS' || state === 'PRODUCT_DEFECT' || state === 'SCRIPT_ERROR')) {
      qa = {at, pass: name === 'verification_passed' && state === 'PASS'};
    }
  }
  const check = checkTotal > 0 && checks.size === checkTotal
    ? [...checks.values()].reduce((result, next) => ({at: Math.max(result.at, next.at), pass: result.pass && next.pass})) : undefined;
  return {startedAt, boundary, workers, check, qa, lastActivity};
}

function newInput(summary: SupervisorRecord | null | undefined) {
  const tokens = summary?.tokens;
  if (!record(tokens)) return null;
  const {codex, agy} = tokens;
  if (!record(codex) || !record(agy) || !tokenCount(codex.input) || !tokenCount(agy.input)) return null;
  const total = codex.input + agy.input;
  return tokenCount(total) ? total : null;
}

export async function readSupervisorDashboard(
  {projectRoot, supervisorDir, feed}: DashboardProject,
  pending: readonly {task: number}[] | null,
  autoApprove: {available: boolean; enabled: boolean} | null,
  now = new Date(),
): Promise<SupervisorDashboardResponse> {
  const asOf = now.getTime();
  const firstDay = new Date(now);
  firstDay.setDate(now.getDate() - 6);
  firstDay.setHours(0, 0, 0, 0);
  const dates = Array.from({length: 7}, (_, offset) => {
    const day = new Date(firstDay);
    day.setDate(firstDay.getDate() + offset);
    return localDate(day);
  });
  const days = new Map(dates.map(date => [date, 0]));
  const today = dates[6];
  const records = await feed.dashboardRecords();
  const tokenTotals = {codex: new Map<string, number | null>(), agy: new Map<string, number | null>()};
  let tokensComplete = records !== null;
  const running = {count: 0, ids: [] as SupervisorDashboardId[]};
  const workers: Record<'codex' | 'agy', {at: number; worker: SupervisorDashboardWorker} | null> = {codex: null, agy: null};
  const stages: SupervisorDashboardResponse['stages'] = {checks: null, agy: null, review: null};
  const rework = {reworked: 0, total: 0};
  const recent: {at: number; task: SupervisorDashboardRecentTask}[] = [];
  let autoToday = 0, unknownRework = false;
  let runningComplete = true, workersComplete = true, stagesComplete = true, recentComplete = true;
  const addDecision = (stage: keyof typeof stages, decision: Decision | undefined) => {
    if (!decision || decision.at < +firstDay || decision.at > asOf) return;
    const rate: SupervisorDashboardRate = stages[stage] ??= {passed: 0, total: 0};
    rate.total++;
    if (decision.pass) rate.passed++;
  };

  for await (const item of records ?? []) {
    const {index, spec, summary, checkpoint, events, live} = item;
    const latest = index.at(-1)!;
    const id = idValue(spec?.id) ?? index.reduce<SupervisorDashboardId | null>((last, row) => idValue(row.task) ?? last, null);
    if (events === undefined) tokensComplete = false;
    const finished = new Set<string>();
    for (const event of events ?? []) {
      const {agent, timestamp, token_delta, trace_id, session_id} = event;
      if (event.event !== 'agent_finished' || (id !== null && event.task_id !== id) ||
          !tokenCount(token_delta) || typeof trace_id !== 'string' || !trace_id) continue;
      const role = agent === 'codex' ? 'codex' : agent === 'antigravity' ? 'agy' : null;
      const at = time(timestamp);
      if (!role || !Number.isFinite(at) || at < +firstDay || at > asOf) continue;
      const key = JSON.stringify([role, at, trace_id, typeof session_id === 'string' ? session_id : null]);
      if (finished.has(key)) continue;
      finished.add(key);
      addDayTokens(tokenTotals[role], localDate(new Date(at)), token_delta);
    }
    const approved = firstApproval(index, asOf);
    const approvedAt = time(approved?.at);
    if (approved && approvedAt >= +firstDay) {
      const date = localDate(new Date(approvedAt));
      days.set(date, days.get(date)! + 1);
      if (date === today && approved.auto === true) autoToday++;
      const reworked = reworkEvidence(item, approvedAt);
      if (reworked === null) unknownRework = true;
      if (typeof reworked === 'boolean') {
        rework.total++;
        if (reworked) rework.reworked++;
      }
    }

    const runIndex = index.reduce((last, row, position) => RUN_ACTIONS.has(String(row.action)) ? position : last, -1);
    const attemptRows = index.slice(runIndex + 1);
    const closed = attemptRows.some(row => row.action === 'closed' || row.action === 'approved');
    const active = !closed && live === true;
    if (!closed && live === null) runningComplete = false;
    if (active) {
      running.count++;
      if (id !== null) running.ids.push(id);
      if (events === undefined) workersComplete = false;
    }

    const evidence = attemptEvidence(events ?? [], id, asOf);
    if (active) for (const [role, start] of evidence.workers) {
      if (!workers[role] || start.at > workers[role]!.at) {
        workers[role] = {at: start.at, worker: {id, phase: start.phase, startedAt: new Date(start.at).toISOString()}};
      }
    }

    const indexActivity = index.reduce((last, row) => Math.max(last, time(row.at)), -Infinity);
    if (events === undefined) {
      recentComplete = false;
      if (indexActivity >= +firstDay || !closed) stagesComplete = false;
    } else {
      const reviewBoundary = Math.max(time(index[runIndex]?.at) || -Infinity, evidence.boundary);
      let review: Decision | undefined, reviewAt = -Infinity;
      for (const row of attemptRows) {
        const at = time(row.at);
        if (row.action !== 'review' || at < reviewBoundary || at > asOf || at < reviewAt) continue;
        reviewAt = at;
        review = tokenCount(row.critical) && tokenCount(row.important)
          ? {at, pass: row.critical === 0 && row.important === 0} : undefined;
      }
      // A dispatch run row is written at completion. Earlier completion/review rows bound the next attempt.
      const previousEnd = index.slice(0, runIndex < 0 ? 0 : runIndex).reduce((end, row) =>
        RUN_ACTIONS.has(String(row.action)) || row.action === 'review' || row.action === 'closed' || row.action === 'approved'
          ? Math.max(end, time(row.at)) : end, -Infinity);
      if (evidence.startedAt > previousEnd) {
        addDecision('checks', evidence.check);
        addDecision('agy', evidence.qa);
      }
      addDecision('review', review);
    }

    const activity = Math.max(indexActivity, evidence.lastActivity, time(checkpoint?.at) || -Infinity);
    if (recent.length === 3 && activity <= recent[2].at) continue;
    const manual = record(approved?.userApproval) && approved.userApproval.verified === true;
    const status = active ? 'RUNNING' : !closed && checkpoint && live === false ? 'INTERRUPTED'
      : statusValue(latest.status) ?? statusValue(summary?.status) ?? (latest.action === 'created' ? 'CREATED' : null);
    recent.push({at: activity, task: {
      id,
      title: typeof spec?.title === 'string' ? spec.title : null,
      status,
      seconds: active && Number.isFinite(evidence.startedAt) ? Math.floor((asOf - evidence.startedAt) / 1000) : secondsValue(summary?.seconds),
      rework: tokenCount(summary?.rework) ? summary.rework : null,
      inputTokens: newInput(summary),
      approval: approved ? {at: new Date(approvedAt).toISOString(), auto: approved.auto === true ? true : manual ? false : null} : null,
    }});
    recent.sort((a, b) => b.at - a.at);
    if (recent.length > 3) recent.pop();
  }

  const [claude, queue, audit] = await Promise.all([
    readClaudeTokenDays(projectRoot, dates, asOf),
    readDashboardQueue(projectRoot, running.ids),
    readDashboardAudit(projectRoot, supervisorDir, +firstDay, asOf),
  ]);
  return {
    asOf: now.toISOString(),
    dayZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    running: records && runningComplete ? running : null,
    approvalPending: pending && {ids: [...new Set(pending.map(item => item.task).filter(id => tokenCount(id) && id > 0))]},
    completedDays: dates.map(date => ({date, count: records ? days.get(date)! : null})),
    tokenDays: dates.map((date, index) => ({
      date,
      claude: claude[index],
      codex: tokensComplete ? tokenTotals.codex.get(date) ?? null : null,
      agy: tokensComplete ? tokenTotals.agy.get(date) ?? null : null,
    })),
    rework: records && (rework.total || !unknownRework) ? rework : null,
    autoApproval: {enabled: autoApprove?.available ? autoApprove.enabled : null, today: records ? autoToday : null},
    supervisors: records && runningComplete && workersComplete ? {codex: workers.codex?.worker ?? null, agy: workers.agy?.worker ?? null} : null,
    stages: stagesComplete ? stages : {checks: null, agy: null, review: null},
    queue,
    audit,
    recent: records && recentComplete ? recent.map(item => item.task) : null,
  };
}
