import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { version } from '../package.json';
import { UsageLimits, type UsageLimitsSpawn } from '../backend/usage-limits.js';

const readAt = '2026-11-20T00:00:00.000Z';
const fivehourReset = '2026-11-20T05:00:00.000Z';
const weeklyReset = '2026-11-27T00:00:00.000Z';
const initialTime = Date.parse(readAt);
const executable = 'C:/allowed/codex.exe';

function limit(usedPercent: number, windowDurationMins: number, resetsAt: string) {
  return { usedPercent, windowDurationMins, resetsAt: Date.parse(resetsAt) / 1000 };
}

const fivehour = limit(0, 300, fivehourReset);
const weekly = limit(100, 10080, weeklyReset);

function fixture(timeoutMs?: number, cwd?: string) {
  let now = initialTime;
  const calls: Parameters<UsageLimitsSpawn>[] = [];
  const children: FakeChild[] = [];
  const spawn: UsageLimitsSpawn = (...args) => {
    calls.push(args);
    const child = new FakeChild();
    children.push(child);
    return child;
  };
  const options = { executable, spawn, now: () => now, timeoutMs, cwd };
  const limits = new UsageLimits(options);
  return { limits, calls, children, advance: (ms: number) => { now += ms; } };
}

class FakeChild extends EventEmitter {
  readonly requests: unknown[] = [];
  readonly stdin = new Writable({
    write: (chunk: Buffer, _encoding, callback) => {
      this.requests.push(JSON.parse(chunk.toString()));
      callback();
    },
  });
  readonly stdout = new PassThrough();
  readonly pid = undefined;
  readonly exitCode = null;
  readonly signalCode = null;
  kills = 0;

  kill() {
    this.kills++;
    return true;
  }

  reply(message: unknown) {
    this.stdout.write(JSON.stringify(message) + '\n');
  }

  complete(primary: unknown = fivehour, secondary: unknown = weekly) {
    this.reply({ id: 0, result: {} });
    this.reply({
      id: 1,
      result: {
        accountId: 'test-account',
        rateLimits: {
          primary, secondary, credits: { balance: '5' }, planType: 'pro', rateLimitResetCredits: 8,
        },
      },
    });
  }
}

test('Codex app-server starts in the configured working directory', async () => {
  const cwd = 'C:/Agent World/app-data';
  const { limits, calls, children } = fixture(undefined, cwd);
  const pending = limits.refresh();
  children[0].complete();
  await pending;
  assert.equal(calls[0][2].cwd, cwd);
});

test('Codex starts with fixed argv and completes the JSONL handshake before returning only window fields', async () => {
  const { limits, calls, children } = fixture();
  const pending = limits.refresh();
  const [child] = children;
  assert.deepEqual(calls.map(([file, args, options]) => [file, args, options.shell]), [
    [executable, ['app-server'], false],
  ]);
  assert.equal(child.requests.length, 1);
  assert.deepEqual(child.requests[0], {
    method: 'initialize',
    id: 0,
    params: { clientInfo: { name: 'agent-world', version } },
  });
  child.reply({ id: 1, result: {} });
  child.stdout.write('{"id":0,"res');
  await setImmediate();
  assert.equal(child.requests.length, 1);
  child.stdout.write('ult":{}}\r\n');
  await setImmediate();
  assert.deepEqual(child.requests.slice(1), [
    { method: 'initialized' },
    { method: 'account/rateLimits/read', id: 1 },
  ]);
  child.reply({
    id: 1,
    result: {
      accountId: 'test-account',
      rateLimits: {
        primary: { ...weekly, accountId: 'test-account' },
        secondary: fivehour,
        credits: { balance: '5' },
        planType: 'pro',
        rateLimitResetCredits: 8,
      },
    },
  });
  assert.deepEqual(await pending, { ok: true });
  assert.deepEqual(limits.snapshot(), {
    codex: {
      status: 'ok',
      fivehour: { usedPercent: 0, resetsAt: fivehourReset, readAt },
      weekly: { usedPercent: 100, resetsAt: weeklyReset, readAt },
    },
  });
  assert.equal(child.kills, 1);
});

test('unsupported durations, nonnumeric values, and out-of-range values are discarded per window', async () => {
  const { limits, children } = fixture();
  for (const invalid of [
    { ...fivehour, windowDurationMins: 60 },
    { ...fivehour, windowDurationMins: '300' },
    { ...fivehour, usedPercent: '20' },
    { ...fivehour, usedPercent: -1 },
    { ...fivehour, usedPercent: 101 },
    { ...fivehour, resetsAt: '1795150800' },
    { ...fivehour, resetsAt: -1 },
    { ...fivehour, resetsAt: 9e12 },
    null,
  ]) {
    const pending = limits.refresh({ force: true });
    children.at(-1)!.complete(invalid, weekly);
    assert.deepEqual(await pending, { ok: true });
    assert.deepEqual(limits.snapshot().codex, {
      status: 'partial',
      fivehour: null,
      weekly: { usedPercent: 100, resetsAt: weeklyReset, readAt },
    });
  }
});

test('a timeout terminates the owned child and reports failure', async () => {
  const { limits, children } = fixture(15);
  const pending = limits.refresh();
  assert.deepEqual(await pending, { ok: false, reason: 'timeout' });
  assert.equal(children[0].kills, 1);
  assert.deepEqual(limits.snapshot().codex, { status: 'unavailable', fivehour: null, weekly: null });
});

test('refresh shares one pending request, reuses the TTL cache and honors force', async () => {
  const { limits, children, advance } = fixture();
  const pending = limits.refresh();
  assert.strictEqual(limits.refresh({ force: true }), pending);
  assert.equal(children.length, 1);
  children[0].complete();
  await pending;

  advance(299_999);
  assert.deepEqual(await limits.refresh(), { ok: true });
  assert.equal(children.length, 1);

  advance(1);
  const expired = limits.refresh();
  assert.equal(children.length, 2);
  children[1].complete();
  await expired;

  const forced = limits.refresh({ force: true });
  assert.equal(children.length, 3);
  children[2].complete();
  await forced;
});

test('snapshot tracks independent sources and hides expired values but keeps read time', () => {
  const { limits } = fixture();
  limits.record('claude', { fivehour: { usedPercent: 25, resetsAt: fivehourReset }, weekly: null }, initialTime);
  limits.record('agy:gemini', {
    fivehour: { usedPercent: 50, resetsAt: fivehourReset },
    weekly: { usedPercent: 70, resetsAt: weeklyReset },
  }, initialTime + 1000);
  const beforeReset = limits.snapshot(Date.parse(fivehourReset) - 1);
  assert.equal(beforeReset.codex.status, 'unavailable');
  assert.equal(beforeReset.claude.status, 'partial');
  assert.equal(beforeReset['agy:gemini'].status, 'ok');

  const afterReset = limits.snapshot(Date.parse(fivehourReset) + 1);
  assert.deepEqual(afterReset.claude, {
    status: 'unavailable', fivehour: { stale: true, readAt }, weekly: null,
  });
  assert.deepEqual(afterReset['agy:gemini'], {
    status: 'partial',
    fivehour: { stale: true, readAt: '2026-11-20T00:00:01.000Z' },
    weekly: { usedPercent: 70, resetsAt: weeklyReset, readAt: '2026-11-20T00:00:01.000Z' },
  });
});

test('protocol failures hide cached values and never return raw error text', async () => {
  const { limits, children } = fixture();
  const good = limits.refresh();
  children[0].complete();
  await good;

  for (const fail of [
    (child: FakeChild) => child.stdout.write('not-json\n'),
    (child: FakeChild) => child.reply({ id: 0, error: { message: 'private detail' } }),
    (child: FakeChild) => {
      child.reply({ id: 0, result: {} });
      child.reply({ id: 1, error: { message: 'private detail' } });
    },
  ]) {
    const pending = limits.refresh({ force: true });
    const child = children.at(-1)!;
    fail(child);
    assert.deepEqual(await pending, { ok: false, reason: 'protocol-error' });
    assert.equal(child.kills, 1);
    assert.deepEqual(limits.snapshot().codex, {
      status: 'unavailable', fivehour: { readAt }, weekly: { readAt },
    });
  }
});

test('stop terminates the owned child once and prevents further executions', async () => {
  const { limits, children } = fixture();
  const pending = limits.refresh();
  limits.stop();
  limits.stop();
  assert.deepEqual(await pending, { ok: false, reason: 'stopped' });
  assert.deepEqual(await limits.refresh({ force: true }), { ok: false, reason: 'stopped' });
  assert.equal(children.length, 1);
  assert.equal(children[0].kills, 1);
});

test('a child process error terminates the child without exposing the exception', async () => {
  const { limits, children } = fixture();
  const pending = limits.refresh();
  const [child] = children;
  child.emit('error', new Error('private process detail'));
  assert.deepEqual(await pending, { ok: false, reason: 'process-error' });
  assert.equal(child.kills, 1);
});
