import type { SupervisorProgress, SupervisorRecord, SupervisorTask, SupervisorTimelineEntry, SupervisorValue } from '../shared/supervisor.js';

export const PROGRESS_STATUSES = ['RUNNING', 'INTERRUPTED', 'VERIFY_PENDING', 'REVIEW_PENDING'];
export const record = (value: unknown): value is SupervisorRecord => !!value && typeof value === 'object' && !Array.isArray(value);
export const tokenCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export interface IndexEntry { latest: SupervisorRecord; approved: boolean; at: string | null; review?:SupervisorRecord; ran?:boolean; approvedSinceRun?:boolean; closedReason?: string; progressRun?: SupervisorRecord; progressApproval?: SupervisorRecord }
export function latestTime(...values: (SupervisorValue | undefined)[]): string | null {
  let latest: string | null = null;
  for (const value of values) if (typeof value === 'string' && Number.isFinite(Date.parse(value)) && (!latest || Date.parse(value) > Date.parse(latest))) latest = value;
  return latest;
}

function iso(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) return;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return;
  const normalized = new Date(time).toISOString();
  if (normalized === value || normalized.replace('.000Z', 'Z') === value) return normalized;
}

function readCheck(event: SupervisorRecord) {
  const {check, index, total, baseline} = event;
  if (typeof check !== 'string' || !check.trim() || check.length > 120 || /[\x00-\x1f\x7f]/.test(check) ||
      !tokenCount(index) || !tokenCount(total) || index < 1 || index > total || typeof baseline !== 'boolean') return;
  return {name: check, index, total, baseline, key: JSON.stringify([baseline, index, check])};
}

const LABELS = {1: '구현', 2: 'Supervisor 검사', 3: 'AGY 검증'} as const;
interface OpenCheck {
  check: NonNullable<ReturnType<typeof readCheck>>;
  row: SupervisorTimelineEntry;
  position: number;
}
function progressAttempt(startedAt?: string) {
  return {
    startedAt,
    phase: null as SupervisorProgress['phase'],
    phaseLabel: '',
    implementation: undefined as string | undefined,
    verifying: false,
    recovered: false,
    handoffAt: undefined as string | undefined,
    lastCompleted: undefined as SupervisorProgress['lastCompleted'],
    open: new Map<string, OpenCheck[]>(),
    passed: new Set<number>(),
    failed: new Set<string>(),
    total: undefined as number | undefined,
  };
}

export function progressData(task: SupervisorTask, spec: SupervisorRecord | null, checkpoint: SupervisorRecord | null,
  hasCheckpoint: boolean, entry: IndexEntry, events: SupervisorRecord[], incomplete: boolean, detail: boolean) {
  const timeline: SupervisorTimelineEntry[] = [];
  const id = task.id;
  if (id === null || (typeof id === 'number' ? !Number.isSafeInteger(id) || id < 1 : !id.trim() || id.length > 120)) return {};
  let current = progressAttempt(), latest = current, previous = current;
  const attempts = new Map<string, typeof current>();
  const passedChecks = (attempt: typeof current) => attempt.total !== undefined &&
    attempt.passed.size === attempt.total && attempt.failed.size === 0 && attempt.open.size === 0;
  const closeChecks = (state: 'interrupted' | 'incomplete') => {
    for (const matches of current.open.values()) {
      for (const {row, check} of matches) {
        row.state = state;
        if (!check.baseline) current.passed.delete(check.index);
      }
    }
    current.open.clear();
  };
  const resetChecks = () => {
    closeChecks('incomplete');
    current.passed.clear();
    current.failed.clear();
    current.total = undefined;
  };
  const row = (at: string, phase: SupervisorTimelineEntry['phase'], label: string,
    state: SupervisorTimelineEntry['state'], check?: string, source: SupervisorTimelineEntry['source'] = 'events') => {
    const item: SupervisorTimelineEntry = {at, phase, label, state, ...(check === undefined ? {} : {check}), source};
    if (detail) timeline.push(item);
    return item;
  };
  const setPhase = (phase: SupervisorProgress['phase'], label: string) => {
    current.phase = phase;
    current.phaseLabel = label;
  };
  const complete = (phase: 1 | 2 | 3, at: string) => {
    current.lastCompleted = {phase, label: LABELS[phase], at};
    row(at, phase, LABELS[phase], 'completed');
  };
  const checkTransition = (at: string) => {
    if (current.phase === 2 && passedChecks(current)) complete(2, at);
    closeChecks('incomplete');
  };
  for (const [position, event] of events.entries()) {
    const {task_id, trace_id, event: name, state, agent} = event;
    const at = iso(event.timestamp);
    if (task_id !== id && (typeof task_id === 'string' || tokenCount(task_id))) continue;
    if (task_id !== id || !at || typeof trace_id !== 'string' || !trace_id.trim() || trace_id.length > 120 ||
        typeof name !== 'string' || !name.trim()) {
      incomplete = true;
      continue;
    }
    if (['agent_started', 'agent_finished', 'verification_passed', 'verification_failed', 'agent_handoff'].includes(name) &&
        (typeof agent !== 'string' || typeof state !== 'string')) {
      incomplete = true;
      continue;
    }
    const attempt = attempts.get(trace_id);
    if (attempt) current = attempt;
    else {
      current = latest;
      closeChecks(name === 'task_interrupted' ? 'interrupted' : 'incomplete');
      if (!current.recovered) previous = current;
      current = latest = progressAttempt(at);
      attempts.set(trace_id, current);
    }
    if (name === 'check_started' || name === 'check_finished') {
      const check = readCheck(event), start = name === 'check_started';
      if (!check || agent !== 'supervisor' || (start ? state !== 'CHECKING' :
        state !== 'PASS' && state !== 'FAIL' && state !== 'TIMED_OUT' && state !== 'STALLED')) {
        incomplete = true;
        continue;
      }
      const phase = check.baseline ? null : 2, label = check.baseline ? '기준 검사' : LABELS[2];
      if (start) {
        if (check.index === 1) resetChecks();
        if (!check.baseline) {
          current.total ??= check.total;
          if (current.total !== check.total) incomplete = true;
        }
        setPhase(phase, label);
        const matches = current.open.get(check.key) ?? [];
        matches.push({check, row: row(at, phase, label, 'running', check.name), position});
        current.open.set(check.key, matches);
      } else {
        const matches = current.open.get(check.key);
        const opened = matches?.shift();
        if (!matches?.length) current.open.delete(check.key);
        if (state !== 'PASS') current.failed.add(check.name);
        else if (!check.baseline && opened?.check.total === check.total && check.total === current.total) current.passed.add(check.index);
        // An unmatched finish still records its own result, without closing a different check.
        if (!current.phaseLabel) setPhase(phase, label);
        row(at, phase, label, state === 'PASS' ? 'completed' : 'failed', check.name);
      }
      continue;
    }
    if (name === 'agent_started' && ((agent === 'codex' && (state === 'IMPLEMENTING' || state === 'REWORK')) ||
        (agent === 'antigravity' && state === 'WORKING' && task.agent === 'agy'))) {
      resetChecks();
      current.implementation = agent;
      current.verifying = false;
      setPhase(1, LABELS[1]);
      row(at, 1, LABELS[1], 'running');
    } else if (name === 'agent_finished' && agent && agent === current.implementation) {
      if (state === (agent === 'codex' ? 'IMPLEMENTED' : 'DONE')) complete(1, at);
      else row(at, 1, LABELS[1], 'failed');
      current.implementation = undefined;
    } else if (name === 'agent_started' && agent === 'antigravity' && state === 'VERIFYING') {
      checkTransition(at);
      current.verifying = true;
      setPhase(3, LABELS[3]);
      row(at, 3, LABELS[3], 'running');
    } else if (current.verifying && agent === 'antigravity' && name === 'verification_passed' && state === 'PASS') {
      complete(3, at);
      current.verifying = false;
    } else if (current.verifying && agent === 'antigravity' && name === 'verification_failed' &&
        (state === 'PASS' || state === 'PRODUCT_DEFECT' || state === 'SCRIPT_ERROR')) {
      row(at, 3, LABELS[3], 'failed');
      current.verifying = false;
    } else if (name === 'agent_handoff' && agent === 'claude' && (state === 'REVIEW_PENDING' || state === 'VERIFY_PENDING')) {
      checkTransition(at);
      current.handoffAt = at;
      setPhase(state === 'REVIEW_PENDING' ? 4 : null, state === 'REVIEW_PENDING' ? '리뷰 대기' : '검증 대기');
      row(at, current.phase, current.phaseLabel, 'waiting', undefined, state === 'REVIEW_PENDING' ? 'index' : 'events');
    } else if (name === 'task_interrupted' && state === 'INTERRUPTED') {
      closeChecks('interrupted');
      current.recovered = true;
      row(at, null, '중단', 'interrupted');
    } else if (name === 'retry_scheduled' || name === 'task_failed' || name === 'permission_blocked') {
      closeChecks(state === 'INTERRUPTED' ? 'interrupted' : 'incomplete');
    }
  }

  for (const attempt of attempts.values()) {
    if (attempt === latest) continue;
    current = attempt;
    closeChecks('incomplete');
  }
  current = latest;
  // Dispatch records a run on completion. The handoff (or trace start for a live retry)
  // also excludes stale index entries while dispatch has yet to write a new run row.
  const indexRunAt = entry.progressRun?.task === id ? iso(entry.progressRun.at) : undefined;
  const afterRun = latestTime(indexRunAt, current.handoffAt ?? current.startedAt);
  const indexedAt = (item: SupervisorRecord | undefined) => {
    const at = item?.task === id ? iso(item.at) : undefined;
    return at && afterRun && at >= afterRun ? at : undefined;
  };
  const reviewedAt = indexedAt(entry.review), approvedAt = indexedAt(entry.progressApproval);
  if (reviewedAt) row(reviewedAt, 4, '리뷰 기록', 'completed', undefined, 'index');
  if (approvedAt) row(approvedAt, 5, '승인 완료', 'completed', undefined, 'index');
  const result: {progress?: SupervisorProgress; timeline?: SupervisorTimelineEntry[]} = detail ? {timeline} : {};
  let latestOpen: OpenCheck | undefined;
  for (const matches of current.open.values()) {
    const latest = matches.at(-1)!;
    if (!latestOpen || latest.position > latestOpen.position) latestOpen = latest;
  }
  const open = latestOpen?.check;
  if (task.status === 'INTERRUPTED') closeChecks('interrupted');
  else if (task.status !== 'RUNNING' || incomplete) closeChecks('incomplete');
  if (task.approved || task.closed || !PROGRESS_STATUSES.includes(task.status)) return result;

  const state = task.status === 'RUNNING' ? 'running' : task.status === 'INTERRUPTED' ? 'interrupted' : 'waiting';
  const evidence = current.recovered ? previous : current;
  const nextActions: SupervisorProgress['nextActions'] = [];
  if (state === 'interrupted') {
    if (hasCheckpoint && tokenCount(checkpoint?.pid) && checkpoint.pid > 0 && typeof checkpoint.stage === 'string' &&
        !!checkpoint.stage.trim() && iso(checkpoint.at)) nextActions.push('recover');
    else if (!hasCheckpoint) nextActions.push(!incomplete && passedChecks(evidence) && record(spec?.verify) ? 'verify' : 'recheck');
  } else if (state === 'waiting') {
    if (reviewedAt) nextActions.push('approve');
    else if (task.status === 'REVIEW_PENDING') nextActions.push('review');
  }
  const phase = incomplete ? null : state === 'waiting' ? (reviewedAt || current.phase === 4 ? 4 : null) : current.phase;
  const phaseLabel = incomplete ? '' : state === 'waiting'
    ? (reviewedAt ? '리뷰 기록' : task.status === 'REVIEW_PENDING' ? '리뷰 대기' : '검증 대기')
    : current.phaseLabel;
  result.progress = {
    phase, phaseLabel, state,
    ...(!incomplete && state === 'running' && open ? {checkName: open.name, checkIndex: open.index, checkTotal: open.total} : {}),
    ...(!incomplete && current.startedAt ? {startedAt: current.startedAt} : {}),
    ...(evidence.lastCompleted ? {lastCompleted: evidence.lastCompleted} : {}),
    ...(evidence.failed.size ? {failedChecks: [...evidence.failed]} : {}),
    ...(nextActions.length ? {nextActions} : {}),
    ...(incomplete ? {incomplete: true} : {}),
  };
  return result;
}
