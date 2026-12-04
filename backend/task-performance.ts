import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, relative } from 'node:path';

type RecordData = Record<string, unknown>;
type TaskEvent = { at: number; action: string; kind: unknown; critical: unknown; important: unknown };
type Options = {
  supervisorFolder: string;
  headerUsageFile?: string;
  since?: string;
  split?: string;
  sessionLimits?: { calls?: number; contextTokens?: number };
};
type Launch = { modelArg: string | null; effortArg: string | null };

const UNKNOWN = '미확인';
const record = (value: unknown): RecordData | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as RecordData : undefined;
const label = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;
const timestamp = (value: unknown) => typeof value === 'string' ? Date.parse(value) : NaN;
const tokenCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const supervisorTokens = () => ({ input: 0, cached: 0, output: 0 });
const headerTokens = () => ({ input: 0, cacheRead: 0, cacheCreation: 0, output: 0 });

function decode(text: string): RecordData | undefined {
  try { return record(JSON.parse(text)); }
  catch { return undefined; }
}

function addSupervisorTokens(total: ReturnType<typeof supervisorTokens>, value: unknown) {
  const { input, cached, output } = record(value) ?? {};
  if (!tokenCount(input) || !tokenCount(cached) || !tokenCount(output) || !(input || cached || output)) return;
  total.input += input;
  total.cached += cached;
  total.output += output;
}

function durationStats(values: number[]) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  const median = !values.length ? null : values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
  return { median, sum: values.reduce((sum, value) => sum + value, 0) };
}

function newGroup(agent: string, model: string, effort: string) {
  return {
    agent, model, effort, total: 0, firstPass: 0, closed: 0, pending: 0,
    elapsedSeconds: [] as number[], lastAttemptSeconds: [] as number[],
    tokens: { codex: supervisorTokens(), agy: supervisorTokens() },
  };
}

function headerPerformance(rows: RecordData[], start: number, skip: () => void) {
  const items = new Map<string, { taskKey: string; launches: Launch[]; tokens: ReturnType<typeof headerTokens> }>();
  const unknown = { taskKey: UNKNOWN, launches: 0, tokens: headerTokens() };
  const sessions = new Map<string, ReturnType<typeof headerTokens>>();
  for (const row of rows) {
    if (row.kind === 'turn') continue;
    const sessionId = label(row.sessionId);
    if (!sessionId) { skip(); continue; }
    if (row.kind === 'launch') {
      const taskKey = label(row.taskKey);
      const at = timestamp(row.at);
      if ((row.taskKey != null && !taskKey) || (row.at !== undefined && !Number.isFinite(at))) {
        skip();
        continue;
      }
      sessions.delete(sessionId);
      if (start !== -Infinity && !(at >= start)) continue;
      if (taskKey === undefined) {
        unknown.launches++;
        sessions.set(sessionId, unknown.tokens);
      } else {
        const item = items.get(taskKey) ?? { taskKey, launches: [], tokens: headerTokens() };
        item.launches.push({ modelArg: label(row.modelArg) ?? null, effortArg: label(row.effortArg) ?? null });
        items.set(taskKey, item);
        sessions.set(sessionId, item.tokens);
      }
    } else if (row.kind === 'call') {
      const { input, cacheRead, cacheCreation, output } = row;
      if (!tokenCount(input) || !tokenCount(cacheRead) || !tokenCount(cacheCreation) || !tokenCount(output)) {
        skip();
        continue;
      }
      const total = sessions.get(sessionId);
      if (!total) continue;
      total.input += input;
      total.cacheRead += cacheRead;
      total.cacheCreation += cacheCreation;
      total.output += output;
    } else {
      skip();
    }
  }
  return { status: 'available' as const, items: [...items.values()], unknown };
}

type Session = { calls: number; maxContext: number; firstAt: number; lastAt: number };
type TaskKey = number | string;

const taskKey = (id: unknown, dir: string): TaskKey => tokenCount(id) && id > 0 ? id : dir;
const kstDate = (at: number) => new Date(at + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
const ratio = (numerator: number, denominator: number, digits = 1) =>
  denominator ? Number((numerator / denominator).toFixed(digits)) : null;
const positiveLimit = (value: number | undefined, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
const agentInput = () => ({ input: 0, tasks: 0 });

function newPeriod() {
  return {
    approvedTasks: 0,
    claude: { calls: 0, ...headerTokens() },
    codex: agentInput(),
    agy: agentInput(),
    errorRows: 0,
    errorTasks: new Set<TaskKey>(),
    sessions: new Map<string, Session>(),
  };
}

function addAgentInput(total: ReturnType<typeof agentInput>, tokens: unknown) {
  const input = record(tokens)?.input;
  if (!tokenCount(input) || input === 0) return;
  total.input += input;
  total.tasks++;
}

function addSession(sessions: Map<string, Session>, sessionId: string, at: number, context: number) {
  const session = sessions.get(sessionId) ?? { calls: 0, maxContext: 0, firstAt: at, lastAt: at };
  session.calls++;
  session.maxContext = Math.max(session.maxContext, context);
  session.firstAt = Math.min(session.firstAt, at);
  session.lastAt = Math.max(session.lastAt, at);
  sessions.set(sessionId, session);
}

function sessionStats(sessions: Map<string, Session>, limits: { calls: number; contextTokens: number }) {
  let maxCalls = 0, maxContext = 0, overCalls = 0, overContext = 0;
  for (const session of sessions.values()) {
    maxCalls = Math.max(maxCalls, session.calls);
    maxContext = Math.max(maxContext, session.maxContext);
    if (session.calls >= limits.calls) overCalls++;
    if (session.maxContext >= limits.contextTokens) overContext++;
  }
  return { count: sessions.size, maxCalls, maxContext, overCalls, overContext };
}

function periodTotals(period: ReturnType<typeof newPeriod>) {
  const { approvedTasks, claude, codex, agy, errorRows, errorTasks } = period;
  const { input, cacheCreation, cacheRead, output } = claude;
  const total = input + cacheCreation + cacheRead + output;
  const costUnits = Math.round((input * 100 + cacheCreation * 125 + cacheRead * 10 + output * 500) / 100);
  return {
    approvedTasks,
    claude: { ...claude, total, costUnits },
    perTask: { calls: ratio(claude.calls, approvedTasks), total: ratio(total, approvedTasks), costUnits: ratio(costUnits, approvedTasks) },
    codex: { ...codex, perTask: codex.tasks ? codex.input / codex.tasks : null },
    agy: { ...agy, perTask: agy.tasks ? agy.input / agy.tasks : null },
    scriptErrors: { rows: errorRows, tasks: errorTasks.size },
  };
}

function efficiencyRollup(start: number, split: Options['split'], sessionLimits: Options['sessionLimits']) {
  const days = new Map<string, ReturnType<typeof newPeriod>>();
  const sessions = new Map<string, Session>();
  const splitAt = timestamp(split);
  const comparison = Number.isFinite(splitAt) ? { before: newPeriod(), after: newPeriod() } : undefined;
  const limits = {
    calls: positiveLimit(sessionLimits?.calls, 80),
    contextTokens: positiveLimit(sessionLimits?.contextTokens, 150000),
  };

  function periodsAt(at: number) {
    const date = kstDate(at);
    const day = days.get(date) ?? newPeriod();
    days.set(date, day);
    return comparison ? [day, at < splitAt ? comparison.before : comparison.after] : [day];
  }

  return {
    approval(at: number, summary: RecordData | undefined) {
      const tokens = record(summary?.tokens);
      for (const period of periodsAt(at)) {
        period.approvedTasks++;
        addAgentInput(period.codex, tokens?.codex);
        addAgentInput(period.agy, tokens?.agy);
      }
    },
    scriptError(at: number, task: TaskKey) {
      if (!Number.isFinite(at) || !(at >= start)) return;
      for (const period of periodsAt(at)) {
        period.errorRows++;
        period.errorTasks.add(task);
      }
    },
    finish(rows: RecordData[], available: boolean) {
      for (const row of rows) {
        if (row.kind !== 'call') continue;
        const { input, cacheCreation, cacheRead, output } = row;
        const sessionId = label(row.sessionId);
        const at = timestamp(row.at);
        if (!sessionId || !Number.isFinite(at) || !(at >= start) ||
          !tokenCount(input) || !tokenCount(cacheCreation) || !tokenCount(cacheRead) || !tokenCount(output)) continue;
        const periods = periodsAt(at);
        const context = input + cacheRead + cacheCreation;
        addSession(sessions, sessionId, at, context);
        addSession(periods[0].sessions, sessionId, at, context);
        for (const { claude } of periods) {
          claude.calls++;
          claude.input += input;
          claude.cacheCreation += cacheCreation;
          claude.cacheRead += cacheRead;
          claude.output += output;
        }
      }

      function splitTotals(period: ReturnType<typeof newPeriod>) {
        const { approvedTasks, claude, perTask, codex, agy, scriptErrors } = periodTotals(period);
        return {
          approvedTasks, claudeCalls: claude.calls, claudeTotal: claude.total, costUnits: claude.costUnits,
          cacheReadShare: ratio(claude.cacheRead, claude.total, 3),
          perTask, codexPerTask: codex.perTask, agyPerTask: agy.perTask, scriptErrors,
          sessions: sessionStats(period.sessions, limits),
        };
      }

      if (comparison) {
        for (const [id, session] of sessions) {
          (session.firstAt < splitAt ? comparison.before : comparison.after).sessions.set(id, session);
        }
      }
      const byCalls = [...sessions].sort(([, a], [, b]) => b.calls - a.calls || a.firstAt - b.firstAt);
      return {
        headerStatus: available ? 'ok' as const : 'unavailable' as const,
        daily: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, period]) => {
          const totals = periodTotals(period);
          const { count, maxCalls, maxContext } = sessionStats(period.sessions, limits);
          return {
            date, ...totals,
            perTask: { ...totals.perTask, cacheRead: ratio(totals.claude.cacheRead, totals.approvedTasks) },
            sessions: { count, maxCalls, maxContext },
          };
        }),
        sessions: {
          ...sessionStats(sessions, limits),
          medianCalls: durationStats(byCalls.map(([, session]) => session.calls)).median ?? 0,
          limits,
          top: byCalls.slice(0, 5).map(([id, { calls, maxContext, firstAt }]) =>
            ({ sessionId: id.slice(0, 8), calls, maxContext, firstAt: new Date(firstAt).toISOString() })),
        },
        split: comparison ? {
          at: new Date(splitAt).toISOString(), before: splitTotals(comparison.before), after: splitTotals(comparison.after),
        } : null,
      };
    },
  };
}

/** Read-only rollup of recorded task outcomes and the optional Claude header usage. */
export async function taskPerformance({ supervisorFolder, headerUsageFile, since, split, sessionLimits }: Options) {
  let skipped = 0, excluded = 0;
  const skip = () => { skipped++; };
  const start = since === undefined ? -Infinity : Date.parse(since);

  async function read(path: string, optional = false, root?: string, onSkip = skip) {
    try {
      if (root) {
        path = await realpath(path);
        const rel = relative(root, path);
        if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
          onSkip();
          return undefined;
        }
      }
      return await readFile(path, 'utf8');
    } catch (error) {
      if (!optional || (error as NodeJS.ErrnoException).code !== 'ENOENT') onSkip();
      return undefined;
    }
  }

  function json(text: string) {
    const value = decode(text);
    if (!value) skip();
    return value;
  }

  function lines(text: string | undefined) {
    const rows: RecordData[] = [];
    for (const line of (text ?? '').split('\n')) {
      if (!line.trim()) continue;
      const value = json(line);
      if (value) rows.push(value);
    }
    return rows;
  }

  const root = await realpath(supervisorFolder).catch(() => { skip(); return undefined; });
  const tasks = new Map<string, TaskEvent[]>();
  const approvals = new Map<TaskKey, { dir: string; at: number }>();
  const taskKeys = new Map<string, TaskKey>();
  for (const row of lines(root ? await read(join(root, 'tasks.jsonl'), false, root) : undefined)) {
    const { dir, action, kind, critical, important } = row;
    const at = timestamp(row.at);
    if (typeof dir !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(dir) ||
        typeof action !== 'string' || !action || !Number.isFinite(at)) {
      skip();
      continue;
    }
    const events = tasks.get(dir) ?? [];
    events.push({ at, action, kind, critical, important });
    tasks.set(dir, events);
    const key = taskKey(row.task, dir);
    if (key !== dir) taskKeys.set(dir, key);
    if (action === 'approved' && at < (approvals.get(key)?.at ?? Infinity)) approvals.set(key, { dir, at });
  }

  const groups = new Map<string, ReturnType<typeof newGroup>>();
  const summaries = new Map<string, RecordData | undefined>();
  for (const [dir, events] of tasks) {
    events.sort((a, b) => a.at - b.at);
    const created = events.find(event => event.action === 'created' || event.action === 'new');
    if (!((created ?? events[0]).at >= start)) continue;
    if (events.some(event => event.kind === 'direct' || event.kind === 'choice')) {
      excluded++;
      continue;
    }

    const folder = join(root!, dir);
    const specText = await read(join(folder, 'task.json'), false, root);
    const spec = specText === undefined ? undefined : json(specText);
    if (!spec) continue;
    if (Array.isArray(spec.owns) && spec.owns.length > 0 && spec.owns.every(path =>
      typeof path === 'string' && posix.normalize(path.replaceAll('\\', '/')).startsWith('docs/spec-drafts/'))) {
      excluded++;
      continue;
    }
    const summaryText = await read(join(folder, 'run', 'summary.json'), true, root);
    const summary = summaryText === undefined ? undefined : json(summaryText);
    summaries.set(dir, summary);
    const launch = record(record(summary?.launch)?.codex);
    const agent = label(spec.agent) ?? UNKNOWN;
    const model = label(spec.model) ?? label(launch?.modelArg) ?? UNKNOWN;
    const effort = label(spec.effort) ?? label(launch?.effortArg) ?? UNKNOWN;
    const key = JSON.stringify([agent, model, effort]);
    const group = groups.get(key) ?? newGroup(agent, model, effort);
    groups.set(key, group);
    group.total++;

    const endIndex = events.map(event => event.action === 'approved' || event.action === 'closed').lastIndexOf(true);
    const end = events[endIndex];
    if (!end) group.pending++;
    else if (end.action === 'closed') group.closed++;
    else if ((summary?.rework === undefined || summary.rework === 0) &&
      !events.some((event, index) => event.action === 'rework' ||
        (index < endIndex && event.action === 'review' &&
          ((typeof event.critical === 'number' && event.critical !== 0) ||
           (typeof event.important === 'number' && event.important !== 0))))) group.firstPass++;

    if (created && end && end.at >= created.at) group.elapsedSeconds.push((end.at - created.at) / 1000);
    if (typeof summary?.seconds === 'number' && Number.isFinite(summary.seconds) && summary.seconds >= 0) {
      group.lastAttemptSeconds.push(summary.seconds);
    }
    const tokens = record(summary?.tokens);
    addSupervisorTokens(group.tokens.codex, tokens?.codex);
    addSupervisorTokens(group.tokens.agy, tokens?.agy);
  }

  const headerText = headerUsageFile === undefined ? undefined : await read(headerUsageFile, true);
  const headerRows = lines(headerText);
  const header = headerText === undefined ? { status: 'unavailable' as const } : headerPerformance(headerRows, start, skip);
  const efficiency = efficiencyRollup(start, split, sessionLimits);
  for (const [id, { dir, at }] of approvals) {
    if (!(at >= start)) continue;
    if (!summaries.has(dir)) {
      // Summaries outside the legacy groups must not change their skip count.
      const text = await read(join(root!, dir, 'run', 'summary.json'), true, root, () => {});
      summaries.set(dir, text === undefined ? undefined : decode(text));
    }
    const summary = summaries.get(dir);
    const summaryId = taskKey(summary?.task, dir);
    efficiency.approval(at, typeof id === 'number' && typeof summaryId === 'number' && id !== summaryId ? undefined : summary);
  }
  for (const dir of tasks.keys()) {
    for (const event of lines(await read(join(root!, dir, 'run', 'events.jsonl'), true, root))) {
      if (event.state !== 'SCRIPT_ERROR') continue;
      const key = taskKey(event.task_id, dir);
      efficiency.scriptError(timestamp(event.timestamp), key === dir ? taskKeys.get(dir) ?? dir : key);
    }
  }

  return {
    skipped,
    excluded,
    groups: [...groups.values()].map(({ elapsedSeconds, lastAttemptSeconds, ...group }) => {
      const finished = group.total - group.pending;
      return {
        ...group,
        firstPassRate: finished ? Number((group.firstPass / finished).toFixed(3)) : null,
        elapsedSeconds: durationStats(elapsedSeconds),
        lastAttemptSeconds: durationStats(lastAttemptSeconds),
      };
    }),
    header,
    efficiency: efficiency.finish(headerRows, headerText !== undefined),
  };
}
