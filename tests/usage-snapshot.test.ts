import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeManager } from '../backend/runtime.js';
import { createWorldServer } from '../backend/server.js';
import { WorldStore } from '../backend/store.js';
import type { UsageSourceSnapshot } from '../backend/usage-limits.js';
import { pickFivehour, writeUsageSnapshot } from '../backend/usage-snapshot.js';
import { defaultDesks } from '../shared/workplace.js';
// @ts-expect-error The Supervisor queue is a plain .mjs module.
import { slotLimit } from '../supervisor-poc/queue.mjs';

const now = Date.parse('2026-11-26T00:10:00Z');
const older = '2026-11-26T00:00:00Z';
const newer = '2026-11-26T00:05:00Z';
const filename = 'usage-snapshot.json';
const source = (usedPercent: number, readAt: string): UsageSourceSnapshot => ({
  fivehour: { usedPercent, readAt, resetsAt: '2026-11-26T05:00:00Z' },
  weekly: null,
  status: 'partial',
});

async function temporarySupervisorDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'usage-snapshot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('picks the highest usage and oldest read time from Codex and AGY Gemini', () => {
  assert.deepEqual(pickFivehour({
    codex: source(50, older),
    'agy-gemini': source(70, newer),
    claude: source(99, '2026-11-25T23:30:00Z'),
  }), { usedPercent: 70, readAt: older, sources: ['codex', 'agy-gemini'] });
});

test('skips writing without a Codex window that contains usage', async t => {
  const dir = await temporarySupervisorDir(t);
  const agy = { 'agy-gemini': source(70, newer) };
  assert.equal(await writeUsageSnapshot(dir, agy, now), false);
  for (const fivehour of [{ readAt: older }, { stale: true as const, readAt: older }]) {
    assert.equal(await writeUsageSnapshot(dir, {
      ...agy, codex: { fivehour, weekly: null, status: 'unavailable' },
    }, now), false);
  }
  assert.deepEqual(await readdir(dir), []);
});

test('writes a snapshot the Supervisor uses to enforce the 80 percent threshold', async t => {
  const dir = await temporarySupervisorDir(t);
  const file = join(dir, filename);
  assert.equal(await writeUsageSnapshot(dir, {
    codex: source(50, older), 'agy-gemini': source(70, newer),
  }, now), true);
  const snapshot = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(snapshot, {
    fivehour: { usedPercent: 70, readAt: older },
    sources: ['codex', 'agy-gemini'],
    writtenAt: '2026-11-26T00:10:00.000Z',
  });
  assert.equal(slotLimit(snapshot, now), 2);
  assert.equal(await writeUsageSnapshot(dir, { codex: source(80, newer) }, now), true);
  assert.equal(slotLimit(JSON.parse(await readFile(file, 'utf8')), now), 1);
  assert.deepEqual(await readdir(dir), [filename]);
});

test('returns false and removes the temporary snapshot if rename fails', async t => {
  const dir = await temporarySupervisorDir(t);
  await mkdir(join(dir, filename));
  assert.equal(await writeUsageSnapshot(dir, { codex: source(50, older) }, now), false);
  assert.deepEqual(await readdir(dir), [filename]);
});

test('server publishes usage on startup and clears its refresh interval on close', async t => {
  const supervisorDir = await temporarySupervisorDir(t);
  const runtime = new RuntimeManager({ providers: [] });
  const refresh = t.mock.method(runtime, 'usageLimits', async () => ({ codex: source(50, older) }));
  const intervals = t.mock.method(globalThis, 'setInterval');
  const cleared = t.mock.method(globalThis, 'clearInterval');
  const server = createWorldServer({ store: new WorldStore(), runtime, supervisorDir });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const file = join(supervisorDir, filename);
    let files = await readdir(supervisorDir);
    for (let attempt = 0; attempt < 100 && !files.includes(filename); attempt++) {
      await delay(10);
      files = await readdir(supervisorDir);
    }
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).fivehour, { usedPercent: 50, readAt: older });
    assert.deepEqual(refresh.mock.calls.map(call => call.arguments), [[true]]);
    const interval = intervals.mock.calls.find(call => call.arguments[1] === 10 * 60 * 1000);
    assert.ok(interval?.result);
    assert.equal(interval.result.hasRef(), false);
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    assert.ok(cleared.mock.calls.some(call => call.arguments[0] === interval.result));
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    runtime.close();
  }
});

test('server publishes usage on startup in the Supervisor folder resolved from the desk layout', async t => {
  const projectRoot = await temporarySupervisorDir(t);
  const supervisorDir = join(projectRoot, 'supervisor-poc');
  await mkdir(supervisorDir);
  await writeFile(join(supervisorDir, 'dispatch.mjs'), '');
  const layoutFile = join(projectRoot, 'layout.json');
  const desks = defaultDesks();
  Object.assign(desks[0], { projectCwd: projectRoot, provider: 'codex' });
  await writeFile(layoutFile, JSON.stringify({ desks }));

  const runtime = new RuntimeManager({ layoutFile, providers: [] });
  await runtime.initialize();
  const refresh = t.mock.method(runtime, 'usageLimits', async () => ({ codex: source(50, older) }));
  const server = createWorldServer({ store: new WorldStore(), runtime });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    let files = await readdir(supervisorDir);
    for (let attempt = 0; attempt < 100 && !files.includes(filename); attempt++) {
      await delay(10);
      files = await readdir(supervisorDir);
    }
    assert.deepEqual(JSON.parse(await readFile(join(supervisorDir, filename), 'utf8')).fivehour, {
      usedPercent: 50, readAt: older,
    });
    assert.deepEqual(refresh.mock.calls.map(call => call.arguments), [[true]]);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    runtime.close();
  }
});

test('server skips usage refresh when no Supervisor folder is configured', async t => {
  const projectRoot = await temporarySupervisorDir(t);
  const runtime = new RuntimeManager({ defaultCwd: projectRoot, providers: [] });
  const refresh = t.mock.method(runtime, 'usageLimits', async () => ({ codex: source(50, older) }));
  const server = createWorldServer({ store: new WorldStore(), runtime });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    await server.supervisorReady();
    assert.deepEqual(server.supervisorState(), { enabled: false, cause: 'PROJECT_FOLDER_REQUIRED' });
    assert.equal(refresh.mock.callCount(), 0);
    assert.deepEqual(await readdir(projectRoot), []);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    runtime.close();
  }
});
