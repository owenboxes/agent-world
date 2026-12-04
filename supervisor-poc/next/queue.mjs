import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';

export const SECURITY_FILES = ['backend/server.ts', 'backend/workplace-api.ts', 'backend/auto-approve.ts', 'backend/approval.ts', 'backend/runtime.ts', 'desktop/main.ts', 'desktop/policy.ts', 'desktop/preload.ts', 'desktop/supervisor-ipc.ts', 'hooks/'];
const RULE_FILES = ['agents.md', 'operating_rules.md', 'claude.md', 'docs/header_rules.md'];
export const USAGE_THRESHOLD = 80;
export const USAGE_MAX_AGE_MS = 15 * 60 * 1000;
const LOCK_STALE_MS = 30000;
const LOCK_WAIT_MS = 10000;

export function normPath(p) {
  return path.posix.normalize(p.replaceAll('\\', '/').toLowerCase()).replace(/\/$/, '');
}

export function overlaps(a, b) {
  a = normPath(a);
  b = normPath(b);
  return a === '.' || b === '.' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

export function isExclusive(owns) {
  return owns.some(scope => {
    const p = normPath(scope);
    return SECURITY_FILES.some(file => overlaps(p, file)) || RULE_FILES.some(file => overlaps(p, file))
      || (overlaps(p, 'supervisor-poc') && p !== 'supervisor-poc/next' && !p.startsWith('supervisor-poc/next/'));
  });
}

export function slotLimit(snapshot, now = Date.now()) {
  const {usedPercent, readAt} = snapshot?.fivehour ?? {};
  const age = now - (typeof readAt === 'string' ? Date.parse(readAt) : NaN);
  return Number.isFinite(usedPercent) && usedPercent >= 0 && usedPercent < USAGE_THRESHOLD
    && age >= 0 && age <= USAGE_MAX_AGE_MS ? 2 : 1;
}

export function readSlotLimit(here) {
  try { return slotLimit(JSON.parse(fs.readFileSync(path.join(here, 'usage-snapshot.json'), 'utf8'))); }
  catch { return 1; }
}

export function startConflict(state, req, limit) {
  const {running, blocked} = state;
  const conflict = (reason, holder) => ({reason, holder});
  if (state.integrating && (state.integrating.id === req.id || state.integrating.dir === req.dir)) {
    return conflict('integrating', state.integrating);
  }
  const duplicate = running.find(item => item.id === req.id || item.dir === req.dir);
  if (duplicate) return conflict('duplicate', duplicate);
  const sameAgent = running.find(item => item.agent === req.agent);
  if (sameAgent) return conflict('agent-busy', sameAgent);
  if (running.length >= limit) return conflict('quota', running[0]);
  const exclusive = isExclusive(req.owns) ? running[0] : running.find(item => isExclusive(item.owns));
  if (exclusive) return conflict('exclusive', exclusive);
  const touches = item => req.owns.some(a => item.owns.some(b => overlaps(a, b)));
  const overlapping = running.find(touches);
  if (overlapping) return conflict('owns-overlap', overlapping);
  const block = blocked.find(item => {
    const delegated = item.dir === req.dir && item.reason === 'QA_DELEGATED';
    return (delegated || touches(item)) && !(delegated && item.task === req.id && req.delegate
      && ['verify', 'rework'].includes(req.kind));
  });
  return block ? conflict('blocked', block) : null;
}

export function canStart(state, req, limit) {
  return startConflict(state, req, limit)?.reason ?? null;
}

export function pickNext(state, agent, limit) {
  const eligible = state.items.filter(item => item.agent === agent && item.status === 'queued'
    && (item.after ?? []).every(id => state.done.includes(id) && !state.failed.includes(id))
    && canStart(state, item, limit) === null);
  return eligible.find(item => item.delegate) ?? eligible[0] ?? null;
}

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

export function reconcile(state, alive) {
  state.running = state.running.filter(({id, dir, agent, kind, pid}) => {
    if (alive(pid)) return true;
    state.interrupted.push({id, dir, at: new Date().toISOString()});
    const item = state.items.find(entry => entry.id === id && entry.dir === dir
      && entry.agent === agent && entry.kind === kind && ['queued', 'running'].includes(entry.status));
    if (item) item.status = 'interrupted';
    return false;
  });
  if (state.integrating && !alive(state.integrating.pid)) delete state.integrating;
}

export function readQueue(here) {
  try { return JSON.parse(fs.readFileSync(path.join(here, 'queue.json'), 'utf8')); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return {items: [], running: [], blocked: [], done: [], failed: [], interrupted: []};
  }
}

function readLock(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const stat = fs.fstatSync(fd);
      let owner;
      try { owner = JSON.parse(fs.readFileSync(fd, 'utf8')); }
      catch (e) { if (!(e instanceof SyntaxError)) throw e; }
      return {stat, owner};
    } finally { fs.closeSync(fd); }
  } catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
}

function stale(lock) {
  if (!lock) return false;
  const at = lock.owner?.at;
  return Date.now() - (Number.isFinite(at) ? at : Date.parse(at) || lock.stat.mtimeMs) > LOCK_STALE_MS
    || (Number.isSafeInteger(lock.owner?.pid) && !pidAlive(lock.owner.pid));
}

function tryLock(file) {
  let fd;
  try { fd = fs.openSync(file, 'wx'); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (stale(readLock(file))) {
      // Recheck under a second exclusive claim so competing reapers cannot remove a new lock.
      const guard = tryLock(file + '.reap');
      if (guard) {
        try { if (stale(readLock(file))) fs.unlinkSync(file); }
        finally { guard.release(); }
      }
    }
    return null;
  }
  const owner = {pid: process.pid, at: Date.now()};
  try { fs.writeFileSync(fd, JSON.stringify(owner)); }
  catch (e) { fs.unlinkSync(file); throw e; }
  finally { fs.closeSync(fd); }
  const ownsLock = () => {
    if (Date.now() - owner.at > LOCK_STALE_MS) return false;
    const current = readLock(file)?.owner;
    return current?.pid === owner.pid && current.at === owner.at;
  };
  return {ownsLock, release: () => { if (ownsLock()) fs.unlinkSync(file); }};
}

const wait = new Int32Array(new SharedArrayBuffer(4));

// Transactions are synchronous so the Supervisor exit handler can commit them.
export function withQueue(here, fn) {
  const file = path.join(here, 'queue.json');
  const deadline = Date.now() + LOCK_WAIT_MS;
  let lock;
  while (!(lock = tryLock(path.join(here, 'queue.lock')))) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Error('queue.lock 대기 시간 초과');
    Atomics.wait(wait, 0, 0, Math.min(25, remaining));
  }
  try {
    const state = readQueue(here);
    const result = fn(state);
    if (typeof result?.then === 'function') throw Error('withQueue 콜백은 동기 함수여야 합니다');
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(state, null, 2) + '\n', {flag: 'wx'});
      if (!lock.ownsLock()) throw Error('queue.lock 소유권을 잃었습니다');
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, {force: true}); }
    return result;
  } finally { lock.release(); }
}

export async function withExclusiveCheck(here, fn) {
  while (pidAlive(readQueue(here).exclusiveCheck?.pid) || !withQueue(here, state => {
    if (pidAlive(state.exclusiveCheck?.pid)) return false;
    state.exclusiveCheck = {pid: process.pid};
    return true;
  })) await delay(100);
  try { return await fn(); }
  finally {
    withQueue(here, state => {
      if (state.exclusiveCheck?.pid === process.pid) delete state.exclusiveCheck;
    });
  }
}

export function gitOutput(cwd, ...args) {
  const env = {...process.env, GIT_OPTIONAL_LOCKS: '0'};
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']) delete env[key];
  return execFileSync('git', args, {cwd, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
}

export function registeredWorktree(root, target) {
  try {
    const [main, ...linked] = gitOutput(root, 'worktree', 'list', '--porcelain', '-z').split('\0')
      .filter(field => field.startsWith('worktree ')).map(field => path.normalize(field.slice(9)));
    const same = (left, right) => path.relative(left, right) === '';
    if (!main || !same(main, fs.realpathSync(root))) return false;
    if (same(root, target)) return true;
    const actual = fs.realpathSync(target);
    return same(actual, target) && linked.some(worktree => same(worktree, actual));
  } catch { return false; }
}

export function delegatedRequest(req, kind, verify) {
  const {id, dir, owns} = req;
  return {id, dir, agent: kind === 'verify' ? 'agy' : 'codex', delegate: true, kind,
    owns: kind === 'verify' ? [...new Set([...owns, normPath(verify.script), normPath(verify.report)])] : owns};
}
