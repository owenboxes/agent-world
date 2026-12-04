import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import vm from 'node:vm';
import {validate} from '../dispatch.mjs';

const next = fileURLToPath(new URL('../', import.meta.url));
const fixtures = path.join(next, 't6-fixtures');
const spec = check => ({name: 'check-limits-fixture', id: 991239, title: 'fixture', agent: 'agy',
  prompt: 'RISK: low — test fixture\nFixture without real model calls.', owns: ['owned.txt'], checks: [check]});

test('check limits accept positive finite numbers and unknown keys, reject every other value', () => {
  for (const field of ['timeoutSec', 'idleSec']) {
    for (const value of [undefined, 0.1, 1, 600]) {
      const check = {name: 'fixture', node: ['fixture.mjs'], unknown: true};
      if (value !== undefined) check[field] = value;
      assert.deepEqual(validate(spec(check)), []);
    }
    for (const value of [undefined, null, 0, -1, NaN, Infinity, -Infinity, '2', true, {}, []]) {
      assert.ok(validate(spec({name: 'fixture', node: ['fixture.mjs'], [field]: value}))
        .includes(`checks[0].${field}: 양수`), `${field}: ${String(value)}`);
    }
  }
});

for (const mode of ['idle', 'total', 'pass', 'fail']) test(`check progress and summary: ${mode}`, t => {
  const project = fs.mkdtempSync(path.join(fixtures, 'tmp-check-'));
  t.after(() => fs.rmSync(project, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}));
  const here = path.join(project, 'supervisor-poc', 'next');
  fs.mkdirSync(path.join(here, 't6-fixtures'), {recursive: true});
  fs.mkdirSync(path.join(project, 'shared'));
  fs.copyFileSync(path.join(next, '../../shared/model-settings.mjs'), path.join(project, 'shared/model-settings.mjs'));
  fs.copyFileSync(path.join(next, 'supervisor.mjs'), path.join(here, 'supervisor.mjs'));
  fs.copyFileSync(path.join(next, 'queue.mjs'), path.join(here, 'queue.mjs'));
  fs.copyFileSync(path.join(next, 'qa-report.mjs'), path.join(here, 'qa-report.mjs'));
  fs.copyFileSync(path.join(next, 'qa-static-check.mjs'), path.join(here, 'qa-static-check.mjs'));
  fs.copyFileSync(path.join(next, 'check-output.mjs'), path.join(here, 'check-output.mjs'));
  fs.copyFileSync(path.join(next, 'codex-report.mjs'), path.join(here, 'codex-report.mjs'));
  fs.copyFileSync(path.join(next, 'review-brief.mjs'), path.join(here, 'review-brief.mjs'));
  for (const file of ['agent.mjs', 'check.mjs']) fs.copyFileSync(path.join(fixtures, file), path.join(here, 't6-fixtures', file));
  const taskDir = path.join(here, 'task-fixture');
  fs.mkdirSync(taskDir);
  const check = {name: 'fixture', node: ['supervisor-poc/next/t6-fixtures/check.mjs', mode],
    timeoutSec: mode === 'total' ? 1.5 : 5, idleSec: mode === 'idle' ? 0.6 : 1};
  fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({...spec(check), project: '../../..'}));
  const result = spawnSync(process.execPath, [path.join(here, 'supervisor.mjs'), path.join(taskDir, 'task.json')], {
    cwd: project, encoding: 'utf8', timeout: 25000, windowsHide: true,
    env: {...process.env, SUPERVISOR_TEST_AGENT: path.join(here, 't6-fixtures/agent.mjs'),
      SUPERVISOR_FIXTURE_PROJECT: project, SUPERVISOR_FIXTURE_EDITS: '[]'},
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const runDir = path.join(taskDir, 'run');
  const summary = JSON.parse(fs.readFileSync(path.join(runDir, 'summary.json')));
  const [entry] = summary.checks;
  assert.equal(entry.pass, mode === 'pass');
  assert.ok(Number.isFinite(entry.seconds) && entry.seconds >= 0);
  const reason = mode === 'idle' ? '출력 없음 0.6초 — 멈춤으로 종료' : mode === 'total' ? '시간 초과 1.5초' : undefined;
  assert.equal(entry.reason, reason);
  assert.equal(entry.stalled, mode === 'idle' ? true : undefined);
  assert.equal(entry.timedOut, mode === 'total' ? true : undefined);
  if (reason) {
    assert.ok(entry.outputTail.endsWith(reason));
  }
  assert.ok(entry.outputTail.length <= 1500);
  const events = fs.readFileSync(path.join(runDir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const progress = events.filter(e => /^check_(started|finished)$/.test(e.event));
  assert.equal(progress.length, 4);
  for (const [i, e] of progress.entries()) {
    assert.equal(e.agent, 'supervisor');
    assert.equal(e.check, 'fixture');
    assert.equal(e.index, 1); assert.equal(e.total, 1);
    assert.equal(e.baseline, i < 2);
    assert.equal(e.event, i % 2 ? 'check_finished' : 'check_started');
    assert.equal(e.state, i % 2 ? ({idle: 'STALLED', total: 'TIMED_OUT', pass: 'PASS', fail: 'FAIL'})[mode] : 'CHECKING');
    if (i % 2) { assert.ok(Number.isFinite(e.seconds)); assert.equal(typeof e.concise_summary, 'string'); }
    assert.doesNotMatch(JSON.stringify(e), /CHECK_OUTPUT_PRIVATE|check\.mjs|timeoutSec|PROJ/);
  }
  const verification = events.filter(e => /^verification_/.test(e.event));
  assert.equal(verification.length, 1, 'baseline must not emit legacy verification events');
  assert.equal(verification[0].event, mode === 'pass' ? 'verification_passed' : 'verification_failed');
  if (reason) assert.ok(entry.seconds < 3.5, 'check must be killed before the fixture exits');
});

test('run timeout resolves on exit or 10-second fallback and clears every timer exactly once', async () => {
  const source = fs.readFileSync(path.join(next, 'supervisor.mjs'), 'utf8');
  const runSource = source.slice(source.indexOf('function run('), source.indexOf('\nfunction snapshot('));
  for (const outcome of ['exit', 'close', 'fallback', 'error']) {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 12345;
    child.stdout.destroy = child.stderr.destroy = child.unref = () => {};
    const timers = new Map(); const kills = []; let id = 0;
    const run = vm.runInNewContext(`(${runSource})`, {
      spawn: (exe, args, opts) => {
        if (exe === 'fixture') return child;
        kills.push({exe, args: [...args], shell: opts.shell});
        const killer = new EventEmitter(); killer.unref = () => {}; return killer;
      },
      setTimeout: (fn, ms) => { timers.set(++id, {fn, ms}); return id; },
      clearTimeout: key => timers.delete(key),
      fs, path, runDir: fixtures, process,
    });
    const promise = run(['fixture', []], [], fixtures, null, null, 100, 50);
    const idle = [...timers.values()].find(t => t.ms === 50);
    assert.ok(idle, 'idle timer is installed');
    idle.fn();
    assert.equal(kills.length, 1);
    assert.deepEqual(kills[0], {exe: 'taskkill', args: ['/PID', '12345', '/T', '/F'], shell: false});
    if (outcome === 'fallback') {
      const fallback = [...timers.values()].find(t => t.ms === 10000);
      assert.ok(fallback); fallback.fn();
    } else if (outcome === 'error') child.emit('error', new Error('fixture'));
    else child.emit(outcome, 0);
    const result = await promise;
    assert.equal(result.stalled, true); assert.equal(result.timedOut, false);
    assert.equal(result.code, -1);
    assert.equal(timers.size, 0);
    child.emit('close', 0); child.emit('exit', 0);
    assert.equal(timers.size, 0);
  }
});
