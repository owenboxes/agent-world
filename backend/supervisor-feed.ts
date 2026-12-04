import { createHash } from 'node:crypto';
import { createReadStream, type Dirent } from 'node:fs';
import { lstat, open, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import type { PendingChoice, SupervisorDiffResponse, SupervisorRecord, SupervisorTask, SupervisorTaskResponse, SupervisorTasksResponse, SupervisorValue, SupervisorWorker } from '../shared/supervisor.js';
import { latestTime, progressData, PROGRESS_STATUSES, record, tokenCount, type IndexEntry } from './supervisor-progress.js';

const DIR = /^[a-z0-9][a-z0-9-]{0,63}$/;
const INDEX_LINE_LIMIT = 10_000;
const EVENT_LIMIT = 2 * 1024 * 1024;
const DIFF_LIMIT = 512 * 1024;
const PROGRESS_JSON_LIMIT = 256 * 1024;
export class SupervisorFeedError extends Error {
  constructor(public readonly status: number) { super('Supervisor record unavailable'); }
}
const missing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '');
export interface SupervisorTokenItem {
  source: 'supervisor-codex' | 'supervisor-agy';
  model: null;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: null;
  tasks: number;
}
export interface SupervisorDashboardRecord {
  index: SupervisorRecord[];
  spec: SupervisorRecord | null | undefined;
  summary: SupervisorRecord | null | undefined;
  checkpoint: SupervisorRecord | null | undefined;
  events: SupervisorRecord[] | undefined;
  live: boolean | null;
}
// Task specifications are never returned. Strip prompt fields even if copied into run metadata.
function publicValue(value: SupervisorValue): SupervisorValue {
  if (Array.isArray(value)) return value.map(publicValue);
  if (!record(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !['prompt', 'brief'].includes(key.toLowerCase())).map(([key, v]) => [key, publicValue(v)]));
}
function parseRecord(text: string): SupervisorRecord | null {
  try { const value: unknown = JSON.parse(text); return record(value) ? value : null; } catch { return null; }
}
export async function readSupervisorQueue(folder: string) {
  let text: string;
  try {
    const root = await realpath(folder), file = await realpath(join(root, 'queue.json'));
    if (!inside(root, file)) throw new SupervisorFeedError(403);
    text = await readFile(file, 'utf8');
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  const queue: unknown = JSON.parse(text);
  if (!record(queue)) throw new SyntaxError('Invalid Supervisor queue');
  const entries = (key: string): SupervisorRecord[] => {
    const value = queue[key];
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(record)) throw new SyntaxError('Invalid Supervisor queue');
    return value;
  };
  return { running: entries('running'), items: entries('items'), blocked: entries('blocked') };
}
function alive(pid: SupervisorValue | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function inside(parent: string, file: string): boolean {
  const rel = relative(parent, file);
  return rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel);
}

/** Read-only view of dispatch's index and recorded run artifacts. */
export class SupervisorFeed {
  constructor(private readonly folder: string, private readonly options: {isPidAlive?: (pid: number) => boolean} = {}) {}

  private async safePath(...parts: string[]): Promise<string | null> {
    try {
      const root = await realpath(this.folder), file = await realpath(join(root, ...parts));
      if (!inside(root, file)) throw new SupervisorFeedError(403);
      return file;
    } catch (error) { if (missing(error)) return null; throw error; }
  }
  private async index(requireComplete=false, progress=false): Promise<Map<string, IndexEntry>> {
    const entries = new Map<string, IndexEntry>(), file = await this.safePath('tasks.jsonl');
    if (!file) return entries;
    const stream = createReadStream(file, {encoding: 'utf8'}), lines = createInterface({input: stream, crlfDelay: Infinity});
    let count = 0;
    try {
      for await (const line of lines) {
        const entry = parseRecord(line);
        if (entry && typeof entry.dir === 'string' && DIR.test(entry.dir)) {
          const prev = entries.get(entry.dir);
          const isRun=['new','run','rework','verify','recover','recheck'].includes(String(entry.action)),ran=!!prev?.ran||isRun;
          const review=entry.action==='review' ? entry : ['new','run','rework','verify','recover','recheck','created'].includes(String(entry.action)) ? undefined : prev?.review;
          const closedReason = entry.action === 'closed' ? (typeof entry.reason === 'string' ? entry.reason : '') : isRun ? undefined : prev?.closedReason;
          const progressRecords = progress ? {
            progressRun: isRun ? entry : prev?.progressRun,
            progressApproval: entry.action === 'approved' ? entry : isRun ? undefined : prev?.progressApproval,
          } : {};
          entries.set(entry.dir, {latest: {...prev?.latest, ...entry}, approved: !!prev?.approved || entry.action === 'approved', at: latestTime(prev?.at, entry.at),review,ran,approvedSinceRun:entry.action==='approved'||(!isRun&&!!prev?.approvedSinceRun),closedReason,...progressRecords});
        }
        if (++count >= INDEX_LINE_LIMIT) {if(requireComplete)throw new SupervisorFeedError(413);break;}
      }
    } finally { lines.close(); stream.destroy(); }
    return entries;
  }
  private async json(dir: string, ...parts: string[]): Promise<SupervisorRecord | null> {
    const file = await this.safePath(dir, ...parts);
    if (!file) return null;
    try { return parseRecord(await readFile(file, 'utf8')); } catch (error) { if (missing(error)) return null; throw error; }
  }
  private async bytes(file: string | null, limit: number, regularFile = false): Promise<{buffer: Buffer; bytes: number; truncated: boolean}> {
    if (!file) return {buffer: Buffer.alloc(0), bytes: 0, truncated: false};
    const handle = await open(file, 'r');
    try {
      const info = await handle.stat();
      if (regularFile && !info.isFile()) throw new SupervisorFeedError(403);
      const buffer = Buffer.alloc(Math.min(info.size, limit));
      let offset = 0;
      while (offset < buffer.length) {
        const {bytesRead} = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return {buffer: buffer.subarray(0, offset), bytes: info.size, truncated: info.size > offset};
    } finally { await handle.close(); }
  }
  private async readEvents(file: string | null, regularFile = false) {
    const {buffer, truncated} = await this.bytes(file, EVENT_LIMIT, regularFile);
    let text = buffer.toString('utf8');
    // A cut final line is not a complete recorded event.
    if (truncated) text = text.slice(0, text.lastIndexOf('\n') + 1);
    let incomplete = truncated;
    const events = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const entry = parseRecord(line);
      if (entry) events.push(publicValue(entry) as SupervisorRecord);
      else incomplete = true;
    }
    return {events, incomplete};
  }
  private async dashboardPath(root: string, ...parts: string[]): Promise<string | null> {
    const file = await this.safePath(...parts);
    if (file && (relative(join(root, ...parts), file) || !(await stat(file)).isFile())) throw new SupervisorFeedError(403);
    return file;
  }
  private async dashboardJson(root: string, ...parts: string[]): Promise<SupervisorRecord | null | undefined> {
    try {
      const file = await this.dashboardPath(root, ...parts);
      if (!file) return null;
      const {buffer, truncated} = await this.bytes(file, PROGRESS_JSON_LIMIT, true);
      return truncated ? undefined : parseRecord(buffer.toString('utf8')) ?? undefined;
    } catch { return undefined; }
  }
  async dashboardRecords(): Promise<AsyncIterable<SupervisorDashboardRecord> | null> {
    const entries = new Map<string, SupervisorRecord[]>();
    let root: string;
    try {
      root = await realpath(this.folder);
      const file = await this.dashboardPath(root, 'tasks.jsonl');
      if (!file) return null;
      const {buffer, truncated} = await this.bytes(file, EVENT_LIMIT, true);
      if (truncated) return null;
      const lines = buffer.toString('utf8').split('\n');
      if (lines.at(-1) === '') lines.pop();
      if (lines.length >= INDEX_LINE_LIMIT) return null;
      for (const line of lines) {
        if (!line.trim()) continue;
        const row = parseRecord(line);
        if (!row || typeof row.dir !== 'string' || !DIR.test(row.dir) || typeof row.action !== 'string' ||
            typeof row.at !== 'string' || !Number.isFinite(Date.parse(row.at))) return null;
        const task = entries.get(row.dir) ?? [];
        task.push(row);
        entries.set(row.dir, task);
      }
    } catch { return null; }

    return this.dashboardTaskRecords(root, entries);
  }
  private async *dashboardTaskRecords(root: string, entries: Map<string, SupervisorRecord[]>) {
    for (const [dir, index] of entries) {
      const [spec, summary, checkpoint, events] = await Promise.all([
        this.dashboardJson(root, dir, 'task.json'),
        this.dashboardJson(root, dir, 'run', 'summary.json'),
        this.dashboardJson(root, dir, 'run', 'checkpoint.json'),
        this.dashboardPath(root, dir, 'run', 'events.jsonl').then(file => this.readEvents(file, true))
          .then(result => result.incomplete ? undefined : result.events).catch(() => undefined),
      ]);
      const pid = checkpoint?.pid;
      const live = checkpoint === null ? false : tokenCount(pid) && pid > 0
        ? (this.options.isPidAlive ?? alive)(pid) : null;
      yield {index, spec, summary, checkpoint, events, live};
    }
  }
  private async taskJson(file: string | null) {
    if (!file) return {value: null, usable: true};
    try {
      const {buffer, truncated} = await this.bytes(file, PROGRESS_JSON_LIMIT);
      // Legacy fields still use the original JSON contract. Progress cannot use this fallback.
      const value = parseRecord(truncated ? await readFile(file, 'utf8') : buffer.toString('utf8'));
      return {value, usable: !truncated && value !== null};
    } catch (error) { if (missing(error)) return {value: null, usable: false}; throw error; }
  }
  private async taskData(dir: string, entry: IndexEntry, detail = false) {
    const taskPath = await this.safePath(dir);
    if (!taskPath) throw new SupervisorFeedError(404);
    const specPath = await this.safePath(dir, 'task.json');
    const summaryPath = await this.safePath(dir, 'run', 'summary.json');
    const checkpointPath = await this.safePath(dir, 'run', 'checkpoint.json');
    const eventsPath = await this.safePath(dir, 'run', 'events.jsonl');
    const [specData, summaryData, checkpointData, eventData] = await Promise.all([
      this.taskJson(specPath), this.taskJson(summaryPath), this.taskJson(checkpointPath), this.readEvents(eventsPath),
    ]);
    const {value: spec} = specData, {value: summary} = summaryData, {value: checkpoint} = checkpointData;
    const {events, incomplete} = eventData;
    const status = checkpointPath ? (alive(checkpoint?.pid) ? 'RUNNING' : 'INTERRUPTED') : typeof summary?.status === 'string' ? summary.status : 'CREATED';
    const active = new Map<string, number>();
    events.forEach((event, index) => {
      if (typeof event.agent !== 'string') return;
      if (event.event === 'agent_started') active.set(event.agent, index);
      if (event.event === 'agent_finished') active.delete(event.agent);
    });
    const task: SupervisorTask = {
      id: typeof spec?.id === 'number' || typeof spec?.id === 'string' ? spec.id : typeof entry.latest.task === 'number' || typeof entry.latest.task === 'string' ? entry.latest.task : null,
      dir, title: typeof spec?.title === 'string' ? spec.title : null,
      agent: spec?.agent === 'agy' ? 'agy' : 'codex', status,
      ...(status === 'RUNNING' && typeof checkpoint?.stage === 'string' ? {stage: checkpoint.stage} : {}),
      active: status === 'RUNNING' ? [...active.entries()].sort((a,b) => b[1] - a[1])[0]?.[0] ?? null : null,
      approved: entry.approved,
      ...(entry.closedReason !== undefined ? {closed: true, closedReason: entry.closedReason} : {}),
      rework: typeof summary?.rework === 'number' ? summary.rework : null,
      seconds: typeof summary?.seconds === 'number' ? summary.seconds : null,
      tokens: publicValue(summary?.tokens ?? null),
      lastEventAt: events.reduce((latest, event) => latestTime(latest, event.timestamp), latestTime(entry.at, checkpoint?.at))
    };
    if ((detail || (!task.approved && !task.closed && PROGRESS_STATUSES.includes(status))) &&
        specData.usable && summaryData.usable && checkpointData.usable) {
      const root = await realpath(this.folder), run = join(taskPath, 'run');
      const runPath = await this.safePath(dir, 'run');
      const expected = (file: string | null, name: string) => !file || !relative(join(taskPath, name), file);
      if (!relative(join(root, dir), taskPath) && (!runPath || !relative(run, runPath)) &&
          expected(specPath, 'task.json') && expected(summaryPath, 'run/summary.json') &&
          expected(checkpointPath, 'run/checkpoint.json') && expected(eventsPath, 'run/events.jsonl')) {
        const {progress, timeline} = progressData(task, spec, checkpoint, !!checkpointPath, entry, events, incomplete, detail);
        if (progress) task.progress = progress;
        if (timeline) return {task, summary: summary ? publicValue(summary) as SupervisorRecord : null, events, timeline};
      }
    }
    return {task, summary: summary ? publicValue(summary) as SupervisorRecord : null, events};
  }
  async list(): Promise<SupervisorTasksResponse> {
    const tasks: SupervisorTask[] = [];
    for (const [dir, entry] of await this.index(false, true)) {
      try { tasks.push((await this.taskData(dir, entry)).task); }
      catch (error) { if (!(error instanceof SupervisorFeedError) && !missing(error)) throw error; }
    }
    tasks.sort((a,b) => (b.lastEventAt ? Date.parse(b.lastEventAt) : 0) - (a.lastEventAt ? Date.parse(a.lastEventAt) : 0));
    return {enabled: true, tasks};
  }
  async tokenTotals(since: string): Promise<SupervisorTokenItem[]> {
    const start = Date.parse(since);
    if (!Number.isFinite(start)) throw new SupervisorFeedError(400);
    const totals = (['codex', 'agy'] as const).map((agent): [typeof agent, SupervisorTokenItem] => [
      agent, {source: `supervisor-${agent}`, model: null, input: 0, output: 0, cacheRead: 0, cacheCreation: null, tasks: 0},
    ]);

    for (const dir of (await this.index(true)).keys()) {
      const {events} = await this.readEvents(await this.safePath(dir, 'run', 'events.jsonl'));
      const timestamp = events.find(entry => entry.event === 'task_created')?.timestamp;
      if (typeof timestamp !== 'string') continue;
      const created = Date.parse(timestamp);
      if (!Number.isFinite(created) || created < start) continue;
      const tokens = (await this.json(dir, 'run', 'summary.json'))?.tokens;
      if (!record(tokens)) continue;
      for (const [agent, total] of totals) {
        const usage = tokens[agent];
        if (!record(usage)) continue;
        const {input, cached, output} = usage;
        if (!tokenCount(input) || !tokenCount(cached) || !tokenCount(output)) continue;
        if (input === 0 && cached === 0 && output === 0) continue;
        total.input += input;
        total.output += output;
        total.cacheRead += cached;
        total.tasks++;
      }
    }
    return totals.map(([, total]) => total).filter(total => total.tasks > 0);
  }

  async workers(): Promise<SupervisorWorker[] | null> {
    try {
      const root = await realpath(this.folder);
      const workerPath = async (...parts: string[]) => {
        const path = join(root, ...parts);
        try { await lstat(path); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
        const file = await realpath(path);
        if (!inside(root, file)) throw new SupervisorFeedError(403);
        return file;
      };
      const locks = await workerPath('locks');
      if (!locks) return [];
      const entries = await readdir(locks, {withFileTypes: true});
      const workers: SupervisorWorker[] = [];
      const checkPid = this.options.isPidAlive ?? isPidAlive;
      for (const entry of entries) {
        if (entry.isDirectory()) continue;
        if (!entry.isFile() || !entry.name.endsWith('.json')) return null;
        let lock: SupervisorRecord | null;
        try {
          const file = await realpath(join(locks, entry.name));
          if (!inside(root, file)) return null;
          const {buffer, truncated} = await this.bytes(file, PROGRESS_JSON_LIMIT, true);
          if (truncated) return null;
          lock = parseRecord(buffer.toString('utf8'));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          return null;
        }
        const pid = lock?.pid;
        if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null;
        if (!checkPid(pid)) continue;
        if (!lock || (lock.agent !== 'codex' && lock.agent !== 'agy') ||
            typeof lock.dir !== 'string' || !isAbsolute(lock.dir) || !DIR.test(basename(lock.dir)) ||
            typeof lock.at !== 'string' || !Number.isFinite(Date.parse(lock.at))) return null;
        const owner: SupervisorWorker = {agent: lock.agent, state: 'idle'};
        workers.push(owner);
        try {
          // Validate the task directory before resolving even a missing events file.
          const task = await realpath(lock.dir);
          if (!inside(root, task) || !(await stat(task)).isDirectory()) throw new SupervisorFeedError(403);
          const run = await workerPath(relative(root, task), 'run');
          if (run && !(await stat(run)).isDirectory()) throw new SupervisorFeedError(403);
          const file = run ? await workerPath(relative(root, run), 'events.jsonl') : null;
          const {events, incomplete} = await this.readEvents(file, true).catch(error => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {events: [], incomplete: false};
            throw error;
          });
          if (incomplete) { owner.state = 'unknown'; continue; }
          const active = new Set<SupervisorWorker['agent']>();
          const startedAt = Date.parse(lock.at);
          for (const event of events) {
            if (event.task_id !== lock.task || typeof event.timestamp !== 'string' ||
                !Number.isFinite(Date.parse(event.timestamp)) || Date.parse(event.timestamp) < startedAt) continue;
            const agent = event.agent === 'antigravity' ? 'agy' : event.agent === 'codex' ? 'codex' : null;
            if (!agent) continue;
            if (event.event === 'agent_started') active.add(agent);
            if (event.event === 'agent_finished') active.delete(agent);
          }
          if (active.has(owner.agent)) owner.state = 'working';
          const other = owner.agent === 'codex' ? 'agy' : 'codex';
          if (active.has(other)) workers.push({agent: other, state: 'working'});
        } catch {
          // Only a missing events file is idle; task/path/read failures are unknown.
          owner.state = 'unknown';
        }
      }
      const rank = {working: 0, unknown: 1, idle: 2};
      return workers.sort((a,b) => (a.agent === b.agent ? 0 : a.agent === 'codex' ? -1 : 1) || rank[a.state] - rank[b.state]);
    } catch { return null; }
  }

  private async lockedApprovalDirs(): Promise<Set<string> | null> {
    const locks = join(this.folder, 'locks'), locked = new Set<string>();
    let entries: Dirent[];
    try { entries = await readdir(locks, {withFileTypes: true}); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null; entries = []; }
    const checkPid = this.options.isPidAlive ?? isPidAlive;
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      if (!entry.isFile() || !entry.name.endsWith('.json')) return null;
      let lock: SupervisorRecord | null;
      try { lock = parseRecord(await readFile(join(locks, entry.name), 'utf8')); }
      catch { return null; }
      const pid = lock?.pid;
      if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
      if (!checkPid(pid)) continue;
      if (typeof lock?.dir !== 'string') return null;
      locked.add(basename(lock.dir));
    }
    try {
      const queue = await readSupervisorQueue(this.folder);
      if (queue) for (const item of [...queue.running, ...queue.blocked.filter(item => item.reason === 'QA_DELEGATED')]) {
        if (typeof item.dir !== 'string' || !DIR.test(item.dir)) return null;
        locked.add(item.dir);
      }
    } catch { return null; }
    return locked;
  }

  async approvalCandidates() {
    const locked = await this.lockedApprovalDirs();
    if (!locked) return [];
    const result=[];
    for(const [dir,entry] of await this.index(true)) {
      if(locked.has(dir) || entry.closedReason !== undefined || !entry.ran || entry.approvedSinceRun || !['VERIFY_PENDING','REVIEW_PENDING'].includes(String(entry.latest.status)) || !entry.review)continue;
      const review=entry.review,task=entry.latest.task;
      if(typeof task!=='number' || !Number.isSafeInteger(task) || task<1 || review.task!==task || review.critical!==0 || typeof review.important!=='number' || !Number.isSafeInteger(review.important) || review.important<0)continue;
      const spec=await this.json(dir,'task.json'),summary=await this.json(dir,'run','summary.json');
      result.push({task,dir,spec,summary,review:{critical:review.critical,important:review.important}});
    }
    return result;
  }
  async choiceCandidates(): Promise<Omit<PendingChoice,'projectId'>[]> {
    const result:Omit<PendingChoice,'projectId'>[]=[];
    for(const [dir,{latest}] of await this.index(true)) {
      if(latest.action!=='choice-asked'||latest.status!=='CHOICE_PENDING')continue;
      const task=latest.task;
      if(typeof task!=='number'||!Number.isSafeInteger(task)||task<1)continue;
      const spec=await this.json(dir,'task.json'),summary=await this.json(dir,'run','summary.json');
      if(spec?.kind!=='choice'||spec.agent!=='claude'||spec.id!==task||summary?.kind!=='choice'||summary.task!==task||summary.status!=='CHOICE_PENDING')continue;
      const {title:question,options}=spec;
      if(typeof question!=='string'||!question.trim()||question.length>500||!Array.isArray(options)||options.length<2||options.length>5||
        !options.every((value):value is string=>typeof value==='string'&&!!value.trim()&&value.length<=200))continue;
      const optionsDigest=createHash('sha256').update(JSON.stringify({options,question})).digest('hex');
      result.push({task,dir,question,options,optionsDigest});
    }
    return result;
  }
  private async entry(dir: string, progress = false): Promise<IndexEntry> {
    if (!DIR.test(dir)) throw new SupervisorFeedError(400);
    const entry = (await this.index(false, progress)).get(dir);
    if (!entry) throw new SupervisorFeedError(404);
    if (!await this.safePath(dir)) throw new SupervisorFeedError(404);
    return entry;
  }
  async detail(dir: string): Promise<SupervisorTaskResponse> {
    const data = await this.taskData(dir, await this.entry(dir, true), true);
    const diff = await this.safePath(dir, 'run', 'review.diff');
    return {...data, checks: Array.isArray(data.summary?.checks) ? data.summary.checks : [], qa: data.summary?.qa ?? null, reviewDiffBytes: diff ? (await stat(diff)).size : 0};
  }
  async historyTarget(dir: string): Promise<{agent: 'codex' | 'agy'; id: string | undefined}> {
    await this.entry(dir);
    const file = await this.dashboardPath(await realpath(this.folder), dir, 'run', 'summary.json');
    const {value: summary} = await this.taskJson(file);
    if (typeof summary?.codexThread === 'string') return {agent: 'codex', id: summary.codexThread};
    if (typeof summary?.agyConversation === 'string') return {agent: 'agy', id: summary.agyConversation};
    return {agent: 'codex', id: undefined};
  }
  async diff(dir: string): Promise<SupervisorDiffResponse> {
    await this.entry(dir);
    const {buffer, bytes, truncated} = await this.bytes(await this.safePath(dir, 'run', 'review.diff'), DIFF_LIMIT);
    // Streaming decoding omits an incomplete UTF-8 character at the byte boundary.
    const text = new TextDecoder().decode(buffer, {stream: truncated});
    return {text, truncated, bytes};
  }
  async fingerprints(): Promise<Map<string, string>> {
    const fingerprints = new Map<string, string>();
    const fingerprint = async (...parts: string[]) => {
      try { const file = await this.safePath(...parts); if (!file) return ''; const info = await stat(file); return `${info.size}:${info.mtimeMs}`; }
      catch (error) { if (missing(error) || error instanceof SupervisorFeedError) return ''; throw error; }
    };
    fingerprints.set('', await fingerprint('tasks.jsonl'));
    for (const [dir, entry] of await this.index()) {
      fingerprints.set(dir, JSON.stringify(entry) + '|' + (await Promise.all(['summary.json', 'events.jsonl', 'checkpoint.json'].map(file => fingerprint(dir, 'run', file)))).join('|'));
    }
    return fingerprints;
  }
}
