import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RuntimeManager } from '../backend/runtime.js';
import { createWorldServer } from '../backend/server.js';
import { WorldStore } from '../backend/store.js';
import type { SupervisorDashboardResponse } from '../shared/supervisor-dashboard.js';

const endpoint = '/api/supervisor/dashboard';
const privateText = 'private report and approval proof';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(process.cwd(), '.dashboard-test-'));
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 3}));
  return root;
}

async function serve(t: TestContext, options: Omit<Parameters<typeof createWorldServer>[0], 'store'> = {}) {
  const server = createWorldServer({store: new WorldStore(), ...options});
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const {port} = server.address() as {port: number};
  function send(path: string, method = 'GET', headers: Record<string, string> = {}) {
    return new Promise<{status: number; cache?: string; body: string}>((resolve, reject) => {
      request({host: '127.0.0.1', port, path, method, headers}, res => {
        let body = '';
        res.setEncoding('utf8').on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({status: res.statusCode!, cache: res.headers['cache-control'], body}));
        res.on('error', reject);
      }).on('error', reject).end();
    });
  }
  const {token} = JSON.parse((await send('/api/bootstrap')).body);
  const auth = {'X-Agent-World-Token': token as string};
  return {server, token: token as string, send, auth, get: (path = endpoint) => send(path, 'GET', auth)};
}

async function project(root: string, name: string) {
  const path = join(root, name), supervisorDir = join(path, 'supervisor-poc');
  await mkdir(supervisorDir, {recursive: true});
  await writeFile(join(supervisorDir, 'dispatch.mjs'), '');
  return {path, supervisorDir};
}

const jsonl = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

test('dashboard enforces Host, Origin, token, method and Supervisor configuration', async t => {
  const {get, send, auth} = await serve(t);
  assert.equal((await send(endpoint)).status, 403);
  assert.equal((await send(endpoint, 'GET', {'X-Agent-World-Token': 'wrong'})).status, 403);
  assert.equal((await send(endpoint, 'GET', {...auth, Host: 'invalid.example'})).status, 403);
  assert.equal((await send(endpoint, 'GET', {...auth, Origin: 'http://invalid.example'})).status, 403);
  assert.equal((await send(endpoint, 'POST', auth)).status, 405);
  assert.equal((await get()).status, 404);
});

test('dashboard counts approvals on the local day of approval and projects display fields', async t => {
  const {path, supervisorDir} = await project(await fixture(t), 'current');
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const today = midnight.toISOString();
  const yesterday = new Date(+midnight - 1).toISOString();
  const rows = [
    {dir: 'one', task: 1, action: 'rework', at: yesterday},
    {dir: 'one', task: 1, action: 'review', critical: 0, important: 0, at: yesterday},
    {dir: 'one', task: 1, action: 'approved', auto: true, at: yesterday},
    {dir: 'one', task: 1, action: 'approved', auto: true, at: today},
    {dir: 'one', task: 1, action: 'closed', at: today},
    {dir: 'two', task: 2, action: 'approved', auto: true, at: today},
    {dir: 'three', task: 3, action: 'approved', kind: 'direct', at: today},
    {dir: 'four', task: 4, action: 'approved', kind: 'choice', at: today},
    {dir: 'five', task: 5, action: 'approved', at: today},
    {dir: 'unknown', task: 6, action: 'approved', at: today},
    {dir: 'active', task: 7, action: 'new', at: today},
    {dir: 'anonymous', action: 'new', at: today},
    {dir: 'retry', task: 9, action: 'review', critical: 0, important: 0, at: yesterday},
    {dir: 'retry', task: 9, action: 'rework', at: today},
  ];
  await writeFile(join(supervisorDir, 'tasks.jsonl'), jsonl(rows));
  for (const {dir, task} of new Map(rows.map(row => [row.dir, row])).values()) {
    const run = join(supervisorDir, dir, 'run');
    await mkdir(run, {recursive: true});
    await writeFile(join(run, '..', 'task.json'), JSON.stringify({id: task, title: dir, prompt: privateText,
      owns: dir === 'five' ? ['docs/spec-drafts/only.md'] : ['backend/file.ts']}));
    if (dir === 'active' || dir === 'anonymous') {
      await writeFile(join(run, 'checkpoint.json'), JSON.stringify({pid: process.pid, stage: 'AGY', at: today}));
    }
    if (['one', 'two', 'three', 'four', 'five'].includes(dir)) {
      await writeFile(join(run, 'summary.json'), JSON.stringify({status: 'REVIEW_PENDING', rework: dir === 'two' ? 0 : 1,
        seconds: 12, tokens: {codex: {input: 12}, agy: {input: 5}}, report: privateText, root: path}));
    }
    if (dir === 'one' || dir === 'active' || dir === 'retry') {
      const event = (fields: object, timestamp = today, trace_id = 'new') => ({task_id: task, timestamp, trace_id, ...fields});
      const events = dir === 'active' ? [event({event: 'agent_started', agent: 'antigravity', state: 'VERIFYING'})] : [
        event({event: 'check_finished', agent: 'supervisor', index: 1, total: 1, baseline: false, state: 'PASS'}, yesterday, 'old'),
        ...(dir === 'one' ? [event({event: 'agent_finished', agent: 'codex', token_delta: 17}, yesterday, 'old')] : []),
        event({event: 'verification_failed', agent: 'antigravity', state: 'PRODUCT_DEFECT'}, yesterday, 'old'),
        ...(dir === 'retry' ? [event({event: 'agent_started', agent: 'codex', state: 'REWORK'})] : []),
        event({event: 'check_finished', agent: 'supervisor', index: 1, total: 1, baseline: true, state: 'FAIL'}, yesterday, dir === 'retry' ? 'new' : 'old'),
      ];
      await writeFile(join(run, 'events.jsonl'), jsonl(events));
    }
  }
  await writeFile(join(path, 'HANDOFF.md'), '## ▶ 다음 세션 시작점\n- 대기열:\n  - 7. 실행 과제\n  - G6. 대기 과제\n- 다음 할 일: G6\n');
  await mkdir(join(supervisorDir, 'audit'));
  const report = 'artifacts/role-audit-20261123-0149.md';
  await mkdir(join(path, 'artifacts'));
  await writeFile(join(path, report), '## 종합: 요약 — Claude C / Codex C / AGY B\n' + privateText);
  await writeFile(join(supervisorDir, 'audit', 'index.jsonl'), jsonl([
    {at: today, since: yesterday, status: 'REVIEW_PENDING', flags: 2, report, agyTokens: 999},
  ]));
  const {get, token, server} = await serve(t, {supervisorDir, projectRoot: path});
  t.mock.method(server.userApproval, 'pending', async () => [{task: 8, proof: token, path, report: privateText}]);
  const reply = await get(`${endpoint}?project=${encodeURIComponent(join(path, 'elsewhere'))}`);
  assert.equal(reply.status, 200);
  assert.equal(reply.cache, 'no-store');
  const data: SupervisorDashboardResponse = JSON.parse(reply.body);
  assert.deepEqual(Object.keys(data).sort(), ['asOf', 'dayZone', 'running', 'approvalPending', 'completedDays', 'tokenDays',
    'rework', 'autoApproval', 'supervisors', 'stages', 'queue', 'audit', 'recent'].sort());
  assert.equal(data.dayZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.ok(Number.isFinite(Date.parse(data.asOf)));
  // Approval counts include direct, choice, draft-only and unclassified tasks.
  assert.deepEqual(data.completedDays.map(day => day.count), [0, 0, 0, 0, 0, 1, 5]);
  assert.deepEqual(data.tokenDays, data.completedDays.map(({date}, i) => ({date, claude: null, codex: i === 5 ? 17 : null, agy: null})));
  assert.deepEqual(data.queue, [
    {key: '7', title: '실행 과제', status: 'running'},
    {key: 'G6', title: '대기 과제', status: 'queued'},
  ]);
  assert.deepEqual(data.audit, {warnings7d: 2, recent: [{at: today, claude: 'C', codex: 'C', agy: 'B'}]});
  assert.deepEqual(data.autoApproval, {enabled: false, today: 1});
  assert.deepEqual(data.rework, {reworked: 1, total: 2});
  assert.deepEqual(data.stages, {checks: {passed: 1, total: 1}, agy: {passed: 0, total: 1}, review: {passed: 1, total: 1}});
  assert.deepEqual(data.running, {count: 2, ids: [7]});
  assert.deepEqual(data.approvalPending, {ids: [8]});
  assert.deepEqual(data.supervisors, {codex: null, agy: {id: 7, phase: 'VERIFYING', startedAt: today}});
  assert.equal(data.recent?.length, 3);
  for (const secret of [JSON.stringify(path).slice(1, -1), token, privateText, 'checkpoint.json', 'proof']) {
    assert.equal(reply.body.includes(secret), false);
  }
});

test('dashboard distinguishes an empty index from a missing, cut or capped index', async t => {
  const {path, supervisorDir} = await project(await fixture(t), 'current');
  const {get} = await serve(t, {supervisorDir, projectRoot: path});
  const index = join(supervisorDir, 'tasks.jsonl');
  const read = async (): Promise<SupervisorDashboardResponse> => {
    const response = await get();
    assert.equal(response.status, 200);
    return JSON.parse(response.body);
  };
  for (const content of [null, '{"dir":', jsonl([{dir: 'task', action: 'created', at: new Date().toISOString()}]).repeat(10_000)]) {
    if (content !== null) await writeFile(index, content);
    const data = await read();
    assert.ok(data.completedDays.every(day => day.count === null));
    assert.equal(data.autoApproval.today, null);
    assert.equal(data.rework, null);
    assert.equal(data.recent, null);
    assert.equal(data.running, null);
  }
  await writeFile(index, '');
  const data = await read();
  assert.ok(data.completedDays.every(day => day.count === 0));
  assert.deepEqual(data.running, {count: 0, ids: []});
  assert.deepEqual(data.recent, []);
});

test('dashboard keeps index counts when a task event log is incomplete', async t => {
  const {path, supervisorDir} = await project(await fixture(t), 'current');
  const run = join(supervisorDir, 'task', 'run');
  const at = new Date().toISOString();
  await mkdir(run, {recursive: true});
  await writeFile(join(supervisorDir, 'tasks.jsonl'), jsonl([
    {dir: 'task', task: 1, action: 'approved', at, userApproval: {verified: true, nonce: privateText}},
  ]));
  const events = join(run, 'events.jsonl');
  await writeFile(events, jsonl([
    {task_id: 1, trace_id: 'latest', timestamp: at, event: 'verification_passed', agent: 'antigravity', state: 'PASS'},
  ]) + '{"trace_id":');
  const {get} = await serve(t, {supervisorDir, projectRoot: path});
  const incomplete: SupervisorDashboardResponse = JSON.parse((await get()).body);
  assert.equal(incomplete.completedDays.at(-1)?.count, 1);
  assert.equal(incomplete.autoApproval.today, 0);
  assert.equal(incomplete.stages.agy, null);
  assert.equal(incomplete.recent, null);

  await writeFile(events, '');
  const reply = await get();
  const complete: SupervisorDashboardResponse = JSON.parse(reply.body);
  assert.deepEqual(complete.recent?.[0]?.approval, {at, auto: false});
  assert.ok(!reply.body.includes(privateText));
});

test('dashboard discards an in-flight response when the selected project changes', async t => {
  const root = await fixture(t);
  const old = await project(root, 'old'), next = await project(root, 'next');
  await mkdir(join(old.supervisorDir, 'old-task'));
  await writeFile(join(old.supervisorDir, 'old-task', 'task.json'), JSON.stringify({title: 'old-project-title'}));
  await writeFile(join(old.supervisorDir, 'tasks.jsonl'), jsonl([{dir: 'old-task', task: 1, action: 'created', at: new Date().toISOString()}]));
  await writeFile(join(next.supervisorDir, 'tasks.jsonl'), '');
  const runtime = new RuntimeManager({layoutFile: join(root, 'layout.json'), providers: []});
  t.after(() => runtime.close());
  const snapshot = runtime.snapshot();
  let cwd = old.path;
  t.mock.method(runtime, 'snapshot', () => ({...snapshot, desks: snapshot.desks.map((desk, index) => index ? desk : {...desk, projectCwd: cwd})}));
  const {get, server} = await serve(t, {runtime});
  await server.supervisorReady();
  assert.match((await get()).body, /old-project-title/);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const pending = t.mock.method(server.userApproval, 'pending', async () => { entered(); await wait; return [{task: 321}]; });
  const inFlight = get();
  await Promise.race([started, inFlight.then(() => assert.fail('Dashboard never read pending approvals'))]);
  try {
    cwd = next.path;
    runtime.events.emit('change');
    await server.supervisorReady();
  } finally { release(); }
  const stale = await inFlight;
  assert.equal(stale.status, 409);
  assert.doesNotMatch(stale.body, /old-project-title|321/);
  pending.mock.restore();
  assert.deepEqual(JSON.parse((await get()).body).recent, []);
});
