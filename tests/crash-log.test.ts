import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createCrashLog, errorClass, limitedErrorLog } from '../backend/crash-log.js';

test('classifies errors by safe code or name without reading the message', () => {
  const syntax = new SyntaxError('private CLI output at C:/private/file');
  assert.equal(errorClass(Object.assign(syntax, { code: 'E_IO_42' })), 'E_IO_42');
  assert.equal(errorClass({ code: 'EEXIST' }), 'EEXIST');
  assert.equal(errorClass(Object.assign(syntax, { code: 'C:/private/file' })), 'SyntaxError');
  assert.equal(errorClass('EIO'), 'unknown');
  assert.equal(errorClass(null), 'unknown');
  const named = new Error('private message');
  named.name = 'A'.repeat(41);
  assert.equal(errorClass(named), 'A'.repeat(40));
});

test('limits attempted records per kind and swallows recorder failures', () => {
  const calls: [string, unknown][] = [];
  const log = limitedErrorLog((kind, detail) => {
    calls.push([kind, detail]);
    throw new Error('recorder failed');
  });
  for (let i = 0; i < 7; i++) assert.doesNotThrow(() => log('first', String(i)));
  log('second', 'independent');
  assert.deepEqual(calls, [
    ['first', '0'], ['first', '1'], ['first', '2'], ['first', '3'], ['first', '4'],
    ['second', 'independent'],
  ]);
  const unexpected: string[] = [];
  limitedErrorLog(kind => unexpected.push(kind), 0)('first', 'disabled');
  assert.deepEqual(unexpected, []);
});

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agent-world-crash-log-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('writes one JSON line per record and uses the injected time', t => {
  const file = join(fixture(t), 'nested', 'data', 'crash-log.jsonl');
  const at = '2026-11-23T10:00:00.000Z';
  const log = createCrashLog({ file, now: () => new Date(at) });
  log.record('unhandledRejection', 'first\nsecond');
  log.record('unhandledRejection', 42);
  const lines = readFileSync(file, 'utf8').split('\n');
  assert.equal(lines.pop(), '');
  assert.deepEqual(lines.map(line => JSON.parse(line)), [
    { at, kind: 'unhandledRejection', message: 'first\nsecond' },
    { at, kind: 'unhandledRejection', message: '42' },
  ]);
});

test('caps Error stacks at 20 lines and 4000 characters and caps other messages at 1000 characters', t => {
  const file = join(fixture(t), 'crash-log.jsonl');
  const log = createCrashLog({ file });
  const error = new Error('failed');
  const lines = Array.from({ length: 25 }, (_, n) => `stack line ${n}`);
  error.stack = lines.join('\n');
  log.record('uncaughtException', error);
  error.stack = 's'.repeat(5000);
  log.record('uncaughtException', error);
  log.record('unhandledRejection', 'm'.repeat(1500));
  const [shortStack, longStack, rejection] = readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(shortStack.message, 'failed');
  assert.equal(shortStack.stack, lines.slice(0, 20).join('\n'));
  assert.equal(longStack.stack, 's'.repeat(4000));
  assert.equal(rejection.message, 'm'.repeat(1000));
});

test('copies only allowed string and number fields from process details', t => {
  const file = join(fixture(t), 'crash-log.jsonl');
  const log = createCrashLog({ file, now: () => new Date(0) });
  log.record('child-process-gone', {
    reason: 'crashed', exitCode: 7, type: 'Utility', name: 'worker', serviceName: 'service', ignored: 'payload',
  });
  log.record('render-process-gone', { reason: true, exitCode: null, name: { path: 'ignored' } });
  const [child, renderer] = readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const at = '1970-01-01T00:00:00.000Z';
  assert.deepEqual(child, {
    at, kind: 'child-process-gone', message: '[object Object]',
    reason: 'crashed', exitCode: 7, type: 'Utility', name: 'worker', serviceName: 'service',
  });
  assert.deepEqual(renderer, { at, kind: 'render-process-gone', message: '[object Object]' });
});

test('redacts credentials in messages, stacks and process details', t => {
  const file = join(fixture(t), 'crash-log.jsonl');
  const log = createCrashLog({ file });
  const error = new Error('token=secret1&next=1 Bearer secret2');
  error.stack = 'X-Agent-World-Token: "secret3"\n"Authorization": "Bearer secret4"\nauthorization=secret5';
  log.record('uncaughtException', error);
  log.record('child-process-gone', { name: 'token=secret6' });
  const [failure, details] = readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(failure.message, 'token=[REDACTED]&next=1 Bearer [REDACTED]');
  assert.equal(failure.stack, 'X-Agent-World-Token: "[REDACTED]"\n"Authorization": "Bearer [REDACTED]"\nauthorization=[REDACTED]');
  assert.equal(details.name, 'token=[REDACTED]');
});

test('rotates at the size limit and replaces the previous backup', t => {
  const file = join(fixture(t), 'crash-log.jsonl');
  const now = () => new Date(0);
  const first = JSON.stringify({ at: now().toISOString(), kind: 'failure', message: 'first' }) + '\n';
  const log = createCrashLog({ file, maxBytes: Buffer.byteLength(first), now });
  log.record('failure', 'first');
  log.record('failure', 'second');
  assert.equal(readFileSync(file + '.1', 'utf8'), first);
  const second = readFileSync(file, 'utf8');
  assert.equal(JSON.parse(second).message, 'second');
  log.record('failure', 'third');
  assert.equal(readFileSync(file + '.1', 'utf8'), second);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).message, 'third');
});

test('does not throw on write failure or details that cannot be stringified', t => {
  const root = fixture(t);
  const directory = join(root, 'directory');
  mkdirSync(directory);
  assert.doesNotThrow(() => createCrashLog({ file: directory }).record('failure', 'message'));
  assert.doesNotThrow(() => createCrashLog({ file: join(root, 'crash-log.jsonl') }).record('failure', {
    toString() { throw new Error('cannot stringify'); },
  }));
});
