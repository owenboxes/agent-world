import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {appServer} from './approval-fixture.mjs';

const next = fileURLToPath(new URL('../', import.meta.url));
const fixtures = path.join(next, 't6-fixtures');
const windows = process.platform === 'win32';
const timeout = 20000;

function sandbox(t) {
  const project = fs.mkdtempSync(path.join(fixtures, 'tmp-parallel-'));
  const here = path.join(project, 'supervisor-poc', 'next');
  const markers = path.join(here, 't6-fixtures');
  const home = path.join(project, 'home');
  const release = path.join(markers, 'release');
  const runs = [];
  t.after(async () => {
    for (const {child, result} of runs) {
      if (result || !child.pid || child.exitCode !== null || child.signalCode !== null) continue;
      if (windows) {
        const killed = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'],
          {stdio: 'ignore', timeout: 1500, windowsHide: true});
        if (killed.status !== 0) child.kill('SIGKILL');
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
    }
    await Promise.all(runs.map(run => run.done));
    fs.rmSync(project, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  });
  for (const dir of [markers, path.join(project, 'shared'), home]) {
    fs.mkdirSync(dir, {recursive: true});
  }
  const modelSettings = path.join('shared', 'model-settings.mjs');
  fs.copyFileSync(path.join(next, '../..', modelSettings), path.join(project, modelSettings));
  for (const file of ['supervisor.mjs', 'dispatch.mjs', 'queue.mjs', 'qa-report.mjs', 'qa-static-check.mjs', 'check-output.mjs', 'codex-report.mjs',
    'review-brief.mjs', 't6-fixtures/parallel-agent.mjs', 't6-fixtures/agent.mjs']) {
    fs.copyFileSync(path.join(next, file), path.join(here, file));
  }

  const hash = createHash('sha1').update(project.toLowerCase()).digest('hex').slice(0, 16);
  const write = (file, value) => fs.writeFileSync(path.join(here, file), JSON.stringify(value));
  function launch(script, args, run = {}, env = {}) {
    const child = spawn(process.execPath, [path.join(here, script), ...args], {
      cwd: project, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, APPDATA: home, USERPROFILE: home, HOME: home,
        SUPERVISOR_TEST_AGENT: path.join(markers, 'parallel-agent.mjs'),
        SUPERVISOR_FIXTURE_PROJECT: project, ...env},
    });
    run.child = child;
    let stdout = '', stderr = '', spawnError;
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => { spawnError = error; });
    run.done = new Promise(resolve => {
      child.once('close', (code, signal) => {
        run.result = {code, signal, stdout, stderr, spawnError};
        resolve(run.result);
      });
    });
    runs.push(run);
    return run;
  }
  return {
    here, project, write,
    read: file => JSON.parse(fs.readFileSync(path.join(here, file), 'utf8')),
    snapshot: (usedPercent = 20, readAt = new Date().toISOString()) => write('usage-snapshot.json', {fivehour: {usedPercent, readAt}}),
    lock: agent => path.join(here, 'locks', hash + '-' + agent + '.json'),
    cli: (...args) => launch('dispatch.mjs', args),
    cliWith: (env, ...args) => launch('dispatch.mjs', args, {}, env),
    supervise: (name, env = {}, ...args) => launch('supervisor.mjs', [path.join(here, name, 'task.json'), ...args], {}, env),
    started: agent => path.join(markers, agent + '.started'),
    start(agent, id, owns = [agent + '.txt'], checks = [], env = {}) {
      const dir = path.join(here, 'task-' + id);
      fs.mkdirSync(dir);
      const taskFile = path.join(dir, 'task.json');
      fs.writeFileSync(taskFile, JSON.stringify({
        id, title: agent + ' parallel fixture', project: '../../..', agent,
        prompt: 'Wait for release.', owns, checks,
      }));
      return launch('supervisor.mjs', [taskFile], {id, dir, agent, started: path.join(markers, agent + '.started')}, env);
    },
    release: () => fs.writeFileSync(release, ''),
  };
}

async function waitForStarts(t, ...runs) {
  const deadline = Date.now() + 10000;
  for (;;) {
    for (const run of runs) {
      if (run.result) {
        assert.ifError(run.result.spawnError);
        assert.fail(`${run.agent} exited before release (${run.result.code ?? run.result.signal}): ${run.result.stderr}`);
      }
    }
    const pending = runs.filter(run => !fs.existsSync(run.started));
    if (pending.length === 0) return;
    assert.ok(Date.now() < deadline, `Missing start marker: ${pending.map(run => run.agent).join(', ')}`);
    await delay(25, undefined, {signal: t.signal});
  }
}

async function assertCompleted(run, expectedStatus) {
  const result = await run.done;
  assert.ifError(result.spawnError);
  assert.equal(result.code, 0, result.stderr);
  const summary = JSON.parse(fs.readFileSync(path.join(run.dir, 'run', 'summary.json'), 'utf8'));
  assert.equal(summary.status, expectedStatus, summary.why);
}

async function foreignRetryFixture(t, options = {}) {
  const s = sandbox(t);
  s.snapshot();
  const markers = path.join(s.here, 't6-fixtures');
  const calls = path.join(markers, 'foreign-calls');
  const runDir = path.join(s.here, 'task-401', 'run');
  const locations = options.locations ?? ['tests/한 글.test.ts'];
  const check = {name: 'foreign TAP', countTests: true, timeoutSec: options.timeout ? 0.5 : 5,
    idleSec: options.stall ? 0.3 : 3, node: ['-e', `
      const fs = require('node:fs'), path = require('node:path');
      const options = JSON.parse(process.argv[1]), calls = process.argv[2], markers = process.argv[3];
      const n = fs.existsSync(calls) ? Number(fs.readFileSync(calls, 'utf8')) + 1 : 1;
      fs.writeFileSync(calls, String(n));
      const once = path.join(markers, 'fail-next');
      const failed = n > 1 && (n === 2 || options.permanent || fs.existsSync(path.join(markers, 'fail-again')) || fs.existsSync(once));
      if (fs.existsSync(once)) fs.unlinkSync(once);
      if (n === 3 && options.holdRetry) {
        fs.writeFileSync(path.join(markers, 'retry.started'), String(process.pid));
        const timer = setInterval(() => {
          if (fs.existsSync(path.join(markers, 'retry.release'))) { clearInterval(timer); console.log('# pass 1'); }
        }, 25);
      } else if (failed && !options.countOnly) {
        const locations = options.locations.map(file => path.resolve(file));
        for (const [i, file] of locations.entries()) console.log('not ok ' + (i + 1) + ' - failure\\n  ---\\n  failureType: uncaughtException\\n  location: ' + JSON.stringify(file + ':262:1') + '\\n  ...');
        console.log('attempt ' + n);
        console.log('# noise ' + 'padding'.repeat(400));
        console.log('# tests ' + locations.length + '\\n# pass 0\\n# fail ' + locations.length + '\\n# cancelled 0\\n# skipped 0\\n# todo 0');
        if (options.timeout || options.stall) setInterval(() => {}, 1000);
        else process.exitCode = 1;
      } else console.log('# pass ' + ((options.dropCount && n > 2) || (options.countOnly && n > 1) ? 0 : 1));
    `, JSON.stringify({...options, locations}), calls, markers]};
  const whole = {name: 'whole list', node: ['-e', `
    const fs = require('node:fs');
    fs.appendFileSync(process.argv[1], 'whole\\n');
    if (process.argv[3] === 'true' && fs.existsSync(process.argv[2])) fs.unlinkSync(process.argv[2]);
    if (process.argv[4] === 'true' && Number(fs.readFileSync(process.argv[5], 'utf8')) > 1) {
      console.log('build failed'); process.exitCode = 1;
    }
  `, path.join(markers, 'whole-calls'), path.join(runDir, 'check-1-1.log'), String(Boolean(options.copyFail)), String(Boolean(options.buildFail)), calls]};
  const self = s.start(options.agent ?? 'codex', 401, options.noOwns ? null : ['self.txt'], [check, whole], {
    SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: 'self.txt'}]),
    SUPERVISOR_FIXTURE_EDITS_ONCE: '1',
    ...(options.feedback ? {SUPERVISOR_FIXTURE_EXPECT_FEEDBACK: options.feedback} : {}),
  });
  await waitForStarts(t, self);
  s.release();
  return {s, self, markers, runDir,
    count: () => Number(fs.readFileSync(calls, 'utf8')),
    summary: () => s.read('task-401/run/summary.json'),
    agentCalls: () => fs.readdirSync(runDir).filter(file => /^codex-\d+\.ndjson$/.test(file)).length,
  };
}

test('foreign TAP failure before the tail retries all checks without another Codex or rework', {timeout}, async t => {
  const f = await foreignRetryFixture(t);
  await assertCompleted(f.self, 'VERIFY_PENDING');
  const summary = f.summary();
  assert.equal(f.agentCalls(), 1);
  assert.equal(summary.rework, 0);
  assert.equal(f.count(), 3); // baseline + initial check + retry
  assert.equal(fs.readFileSync(path.join(f.markers, 'whole-calls'), 'utf8').trim().split('\n').length, 3);
  const [retry] = summary.foreignTestRetry;
  assert.deepEqual({round: retry.round, check: retry.check, tests: retry.tests, retryPass: retry.retryPass},
    {round: 1, check: ['foreign TAP'], tests: ['tests/한 글.test.ts'], retryPass: true});
  assert.ok(retry.seconds >= 0 && Number.isFinite(Date.parse(retry.at)));
  assert.equal(retry.logs.length, 1);
  const saved = fs.readFileSync(path.join(f.runDir, '..', retry.logs[0]), 'utf8');
  assert.match(saved, /not ok/);
  assert.ok(!saved.slice(-1500).includes('location:'));
  assert.match(summary.why, /담당 밖 시험 실패 뒤 재검사 통과: tests\/한 글.test.ts/);
  assert.ok(summary.progress.some(line => line.includes('담당 밖 시험만 실패: tests/한 글.test.ts · 재검사 1회')));
  assert.ok(summary.progress.some(line => line.includes('담당 밖 시험 재검사 통과')));
  assert.ok(summary.checks.every(check => check.pass));
  assert.deepEqual(f.s.read('task-401/run/state.json').foreignTestRetry, summary.foreignTestRetry);
});

test('foreign retry failure runs once and uses the retry failure for existing rework', {timeout}, async t => {
  const f = await foreignRetryFixture(t, {permanent: true, feedback: 'attempt 3'});
  await assertCompleted(f.self, 'FAIL');
  assert.equal(f.count(), 3);
  assert.equal(f.agentCalls(), 2);
  assert.equal(f.summary().rework, 1);
  assert.match(f.summary().why, /재작업에서 파일 수정 없음/);
  assert.deepEqual(f.s.read('task-401/run/state.json').agy.claudeFeedback ?? [], []);
  assert.equal(f.summary().foreignTestRetry.length, 1);
  assert.equal(f.summary().foreignTestRetry[0].retryPass, false);
  assert.match(fs.readFileSync(path.join(f.runDir, 'check-1-1.log'), 'utf8'), /not ok/);
  assert.ok(f.summary().checks.some(check => !check.pass));
});

for (const [name, options] of [
  ['owned location', {locations: ['self.txt']}],
  ['mixed locations', {locations: ['self.txt', 'tests/foreign.ts']}],
  ['outside project', {locations: ['../outside.ts']}],
  ['missing owns', {noOwns: true}],
  ['build failure', {buildFail: true}],
  ['timeout', {timeout: true}],
  ['stall', {stall: true}],
  ['test count only', {countOnly: true}],
  ['AGY only', {agent: 'agy'}],
]) test(`foreign retry skips ${name}`, {timeout}, async t => {
  const f = await foreignRetryFixture(t, options);
  await expectCode(f.self, 0);
  assert.equal(f.count(), 2);
  assert.equal(f.summary().foreignTestRetry, undefined);
});

test('foreign retry passing with fewer tests still fails the existing count guard', {timeout}, async t => {
  const f = await foreignRetryFixture(t, {dropCount: true});
  await assertCompleted(f.self, 'FAIL');
  assert.equal(f.count(), 3);
  assert.equal(f.summary().foreignTestRetry[0].retryPass, true);
  assert.equal(f.summary().rework, 1);
  assert.equal(f.summary().checks[0].count, 0);
});

test('foreign retry skips when preserving the original log fails', {timeout}, async t => {
  const f = await foreignRetryFixture(t, {copyFail: true});
  await expectCode(f.self, 0);
  assert.equal(f.count(), 2);
  assert.equal(f.summary().foreignTestRetry, undefined);
  assert.ok(f.summary().progress.some(line => /재검사 생략.*로그 복사/.test(line)));
});

test('foreign retry history and unique logs survive recheck rework recover and verify', {timeout}, async t => {
  const f = await foreignRetryFixture(t, {locations: ['tests/a.ts', 'tests/a.ts', 'tests/b.ts', 'tests/c.ts', 'tests/d.ts']});
  await assertCompleted(f.self, 'VERIFY_PENDING');
  let history = f.summary().foreignTestRetry;
  assert.equal(history[0].tests.length, 4);
  assert.match(f.summary().why, /tests\/a.ts, tests\/b.ts, tests\/c.ts 외 1개/);
  const firstLog = history[0].logs[0];
  const firstContent = fs.readFileSync(path.join(f.runDir, '..', firstLog), 'utf8');
  fs.writeFileSync(path.join(f.markers, 'fail-again'), '');
  const prior = f.count();
  await expectCode(f.s.supervise('task-401', {}, '--recheck'), 0);
  assert.equal(f.count(), prior + 1);
  assert.equal(f.summary().status, 'NEEDS_USER');
  assert.deepEqual(f.summary().foreignTestRetry, history);
  fs.unlinkSync(path.join(f.markers, 'fail-again'));
  fs.writeFileSync(path.join(f.markers, 'fail-next'), '');
  const feedback = path.join(f.runDir, 'feedback.txt');
  fs.writeFileSync(feedback, 'fixture review');
  await expectCode(f.s.supervise('task-401', {SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: 'self.txt', content: 'reworked'}])}, '--rework', feedback), 0);
  assert.equal(f.summary().status, 'VERIFY_PENDING');
  assert.equal(f.summary().rework, 1);
  assert.equal(f.s.read('task-401/run/state.json').agy.claudeFeedback?.[0].text, 'fixture review');
  history = f.summary().foreignTestRetry;
  assert.equal(history.length, 2);
  assert.notEqual(history[1].logs[0], firstLog);
  assert.equal(fs.readFileSync(path.join(f.runDir, '..', firstLog), 'utf8'), firstContent);
  const saved = f.s.read('task-401/run/state.json');
  f.s.write('task-401/run/checkpoint.json', {...saved, pid: 0, stage: '검사 실행', at: new Date().toISOString()});
  await expectCode(f.s.supervise('task-401', {}, '--recover'), 0);
  assert.equal(f.summary().status, 'INTERRUPTED');
  assert.deepEqual(f.summary().foreignTestRetry, history);
  const qa = sharedQa(f.s, 'task-401', 401);
  f.s.write('task-401/task.json', {...f.s.read('task-401/task.json'), verify: qa.task.verify});
  await expectCode(f.s.supervise('task-401', qa.env, '--verify'), 0);
  assert.equal(f.summary().status, 'REVIEW_PENDING');
  assert.deepEqual(f.summary().foreignTestRetry, history);
});

test('foreign retry interrupted in checks keeps its pending entry through recover and recheck', {timeout}, async t => {
  const f = await foreignRetryFixture(t, {holdRetry: true});
  await waitForStarts(t, {...f.self, started: path.join(f.markers, 'retry.started')});
  const pending = f.s.read('task-401/run/checkpoint.json').foreignTestRetry;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].retryPass, null);
  assert.deepEqual(f.s.read('task-401/run/state.json').foreignTestRetry, pending);
  const checkPid = Number(fs.readFileSync(path.join(f.markers, 'retry.started'), 'utf8'));
  process.kill(f.self.child.pid, 'SIGKILL');
  process.kill(checkPid, 'SIGKILL');
  assert.notEqual((await f.self.done).code, 0);
  await expectCode(f.s.supervise('task-401', {}, '--recover'), 0);
  assert.deepEqual(f.summary().foreignTestRetry, pending);
  fs.writeFileSync(path.join(f.markers, 'fail-again'), '');
  const prior = f.count();
  await expectCode(f.s.supervise('task-401', {}, '--recheck'), 0);
  assert.equal(f.count(), prior + 1);
  assert.equal(f.summary().status, 'NEEDS_USER');
  assert.deepEqual(f.summary().foreignTestRetry, pending);
});

for (const permanent of [false, true]) test(`foreign retry skips after parallel ${permanent ? 'timeout' : 'retry'}`, {timeout}, async t => {
  const s = sandbox(t);
  s.snapshot();
  const other = s.start('agy', 402, ['other.txt'], [], {SUPERVISOR_FIXTURE_RELEASE: 'sibling.release'});
  await waitForStarts(t, other);
  const calls = path.join(s.here, 't6-fixtures/check-calls');
  const self = s.start('codex', 403, ['self.txt'], [{name: 'foreign TAP', node: ['-e', `
    const fs = require('node:fs'), path = require('node:path');
    const n = fs.existsSync(process.argv[1]) ? Number(fs.readFileSync(process.argv[1], 'utf8')) + 1 : 1;
    fs.writeFileSync(process.argv[1], String(n));
    if (n > 1) {
      console.log('not ok 1 - failed\\n  ---\\n  location: ' + JSON.stringify(path.resolve('tests/foreign.ts') + ':1:2') + '\\n  ...\\n# pass 0\\n# fail 1\\n# cancelled 0');
      process.exitCode = 1;
    }
  `, calls]}], {SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: 'self.txt'}]),
    SUPERVISOR_PARALLEL_CHECK_RETRY_TIMEOUT_MS: permanent ? '100' : '10000'});
  await waitForStarts(t, self);
  s.release();
  await waitForCondition(t, () => {
    try { return s.read('task-403/run/checkpoint.json').stage.includes('병렬 재검사 대기'); }
    catch { return false; }
  });
  if (!permanent) fs.writeFileSync(path.join(s.here, 't6-fixtures/sibling.release'), '');
  await expectCode(self, 0);
  if (permanent) fs.writeFileSync(path.join(s.here, 't6-fixtures/sibling.release'), '');
  await expectCode(other, 0);
  const summary = s.read('task-403/run/summary.json');
  assert.equal(summary.foreignTestRetry, undefined);
  assert.equal(summary.parallelCheckRetry.length, 1);
  assert.equal(summary.parallelCheckRetry[0].retryPass, permanent ? null : false);
  assert.equal(Number(fs.readFileSync(calls, 'utf8')), permanent ? 2 : 3);
});

async function waitForCondition(t, predicate) {
  const deadline = Date.now() + 7000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Fixture condition timed out');
    await delay(25, undefined, {signal: t.signal});
  }
}

test('PL baseline rejects a second run in one project', {timeout}, async t => {
  const s = sandbox(t);
  s.snapshot();
  const first = s.start('codex', 991240);
  await waitForStarts(t, first);

  const second = s.start('codex', 991241, ['other.txt']);
  const rejected = await second.done;
  assert.ifError(rejected.spawnError);
  assert.equal(rejected.code, 3, rejected.stderr);
  assert.match(rejected.stderr, /agent-busy.*#991240/);
  const lock = JSON.parse(fs.readFileSync(s.lock('codex'), 'utf8'));
  assert.equal(lock.task, first.id);
  assert.equal(lock.dir, first.dir);
  assert.equal(lock.pid, first.child.pid);
  assert.equal(lock.agent, 'codex');
  assert.deepEqual(lock.owns, ['codex.txt']);

  s.release();
  await assertCompleted(first, 'VERIFY_PENDING');
  assert.equal(fs.existsSync(s.lock('codex')), false);
});

test('PL two disjoint lanes run concurrently', {timeout}, async t => {
  const s = sandbox(t);
  s.snapshot();
  const codex = s.start('codex', 991240);
  const agy = s.start('agy', 991241);
  await waitForStarts(t, codex, agy);
  assert.deepEqual([s.lock('codex'), s.lock('agy')].map(file => JSON.parse(fs.readFileSync(file, 'utf8')).task),
    [codex.id, agy.id]);
  s.release();
  await Promise.all([assertCompleted(codex, 'VERIFY_PENDING'), assertCompleted(agy, 'REVIEW_PENDING')]);
  assert.deepEqual(s.read('queue.json').running, []);
  assert.deepEqual(s.read('queue.json').done.sort(), [codex.id, agy.id]);
});

test('PL serializes checks across two lanes without worktrees', {timeout}, async t => {
  const s = sandbox(t);
  s.snapshot();
  const script = path.join(s.here, 'timed-check.mjs');
  fs.writeFileSync(script, `
    import fs from 'node:fs';
    import {setTimeout as delay} from 'node:timers/promises';
    const start = Date.now();
    await delay(750);
    fs.appendFileSync(process.argv[2], JSON.stringify({start, end: Date.now()}) + '\\n');
  `);
  const run = (agent, id) => s.start(agent, id, [agent + '.txt'], [{
    name: 'timed check', node: [script, path.join(s.here, agent + '.jsonl')], timeoutSec: 4,
  }]);
  const codex = run('codex', 991240);
  const agy = run('agy', 991241);
  await waitForStarts(t, codex, agy);
  s.release();
  await Promise.all([assertCompleted(codex, 'VERIFY_PENDING'), assertCompleted(agy, 'REVIEW_PENDING')]);

  const intervals = ['codex', 'agy'].flatMap(agent => {
    const records = fs.readFileSync(path.join(s.here, agent + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(records.length, 2, agent);
    return records.map(record => ({...record, agent}));
  }).sort((a, b) => a.start - b.start);
  for (let i = 1; i < intervals.length; i++) {
    assert.ok(intervals[i - 1].end <= intervals[i].start, `Checks overlapped: ${JSON.stringify(intervals)}`);
  }
});

test('PL a check replaces an exclusive lock from an exited process', {timeout: 8000}, async t => {
  const s = sandbox(t);
  const exited = s.cli('list');
  await expectCode(exited, 0);
  const {pidAlive, readQueue} = await import('../queue.mjs');
  assert.equal(pidAlive(exited.child.pid), false);
  s.write('queue.json', {...readQueue(s.here), exclusiveCheck: {pid: exited.child.pid}});
  s.release();
  const run = s.start('agy', 991241, ['agy.txt'], [{
    name: 'check lock owner',
    node: ['-e', `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      assert.equal(process.env.PROJ, process.cwd());
      const queue = JSON.parse(fs.readFileSync('supervisor-poc/next/queue.json', 'utf8'));
      assert.equal(queue.exclusiveCheck.pid, process.ppid);
    `],
    timeoutSec: 3,
  }]);
  await assertCompleted(run, 'REVIEW_PENDING');
  assert.equal(s.read('queue.json').exclusiveCheck, undefined);
});

test('PL list shows live queue entries without checkpoints', {timeout: 8000}, async t => {
  const s = sandbox(t);
  const exited = s.cli('list');
  await expectCode(exited, 0);
  const {readQueue} = await import('../queue.mjs');
  s.write('queue.json', {...readQueue(s.here), running: [
    {id: 991240, dir: 'task-991240', agent: 'codex', pid: process.pid},
    {id: 991241, dir: 'task-991241', agent: 'agy', pid: process.pid},
    {id: 991242, dir: 'task-991242', agent: 'agy', pid: exited.child.pid},
  ]});
  const output = await expectCode(s.cli('list'), 0);
  assert.match(output, /^task-991240: 실행 중 · 줄 codex$/m);
  assert.match(output, /^task-991241: 실행 중 · 줄 agy$/m);
  assert.doesNotMatch(output, /task-991242|진행 중이거나 중단된 실행 없음/);

  fs.mkdirSync(path.join(s.here, 'task-991240', 'run'), {recursive: true});
  s.write('task-991240/run/checkpoint.json', {pid: process.pid, stage: 'fixture', at: new Date().toISOString()});
  const withCheckpoint = await expectCode(s.cli('list'), 0);
  assert.match(withCheckpoint, /^task-991240: 실행 중 · 'fixture' · /m);
  assert.doesNotMatch(withCheckpoint, /^task-991240: 실행 중 · 줄 codex$/m);
});

test('PL prioritizes delegation and honors overlap and exclusive scopes', async () => {
  const {normPath, overlaps, isExclusive, slotLimit, canStart, pickNext} = await import('../queue.mjs');
  assert.equal(normPath('./Docs\\A.md/'), 'docs/a.md');
  assert.equal(overlaps('DOCS/', './docs/a.md'), true);
  assert.equal(overlaps('doc', 'docs/a.md'), false);
  for (const scope of ['Backend/Server.ts', 'desktop', 'hooks/setup.mjs', 'AGENTS.md',
    'OPERATING_RULES.md', 'CLAUDE.md', 'docs/HEADER_RULES.md', 'supervisor-poc/dispatch.mjs', 'supervisor-poc']) {
    assert.equal(isExclusive([scope]), true, scope);
  }
  assert.equal(isExclusive(['supervisor-poc/next', 'supervisor-poc/next/queue.mjs']), false);
  const readAt = new Date().toISOString();
  assert.equal(slotLimit({fivehour: {usedPercent: '1', readAt}}), 1);
  assert.equal(slotLimit({fivehour: {usedPercent: 1, readAt: 'bad timestamp'}}), 1);
  const item = (id, overrides = {}) => ({id, dir: 'task-' + id, agent: 'agy', owns: ['frontend/x.ts'],
    delegate: false, after: [], status: 'queued', ...overrides});
  const running = item(10, {agent: 'codex', owns: ['frontend/y.ts']});
  const state = {running: [running], items: [
    item(1), item(2, {delegate: true, after: [9]}), item(3, {delegate: true, owns: ['frontend']}),
    item(4, {delegate: true, owns: ['claude.md']}), item(5, {delegate: true}), item(6, {delegate: true}),
  ], done: [], failed: [9], blocked: []};
  assert.equal(canStart(state, item(10), 2), 'duplicate');
  assert.equal(canStart(state, item(20, {agent: 'codex'}), 2), 'agent-busy');
  assert.equal(canStart(state, state.items[2], 2), 'owns-overlap');
  assert.equal(canStart(state, state.items[3], 2), 'exclusive');
  assert.equal(canStart({...state, running: [{...running, owns: ['hooks']}]}, item(1), 2), 'exclusive');
  assert.equal(pickNext(state, 'agy', 2)?.id, 5);
  state.items[4].status = 'dispatched';
  assert.equal(pickNext(state, 'agy', 2)?.id, 6);
  state.items[5].status = 'dispatched';
  assert.equal(pickNext(state, 'agy', 2)?.id, 1);
});

test('PL serializes task IDs and reconciles interrupted reservations', {timeout}, async t => {
  const s = sandbox(t);
  fs.writeFileSync(path.resolve(s.here, '../../input.txt'), '');
  const asks = ['first-ask', 'second-ask'].map(name => s.cli('ask', name, '--title', name, '--files', 'input.txt'));
  for (const result of await Promise.all(asks.map(run => run.done))) assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(['first-ask', 'second-ask'].map(name => s.read(name + '/task.json').id).sort(), [1, 2]);
  const spec = {id: 11, agent: 'agy', title: 'Parallel fixture', prompt: 'RISK: low — local test fixture', owns: ['AGY.txt'], checks: []};
  s.write('a.json', {...spec, name: 'first-new'});
  s.write('b.json', {...spec, name: 'second-new'});
  s.release();
  const attempts = await Promise.all(['a.json', 'b.json'].map(file => s.cli('new', path.join(s.here, file)).done));
  assert.deepEqual(attempts.map(result => result.code).sort(), [0, 2], attempts.map(result => result.stderr).join('\n'));
  assert.equal(['first-new', 'second-new'].filter(name => fs.existsSync(path.join(s.here, name, 'task.json'))).length, 1);

  const queue = s.read('queue.json');
  const deadPid = asks[0].child.pid;
  const interrupted = {id: 12, dir: 'interrupted-task', agent: 'agy', owns: ['stale.txt']};
  queue.running.push({...interrupted, pid: deadPid});
  queue.items.push({...interrupted, status: 'queued', delegate: true, after: []});
  s.write('queue.json', queue);
  s.write('queue.lock', {pid: deadPid, at: new Date().toISOString()});
  const empty = await s.cli('run-next', 'agy').done;
  assert.equal(empty.code, 0, empty.stderr);
  assert.equal(empty.stdout.trim(), '실행할 항목 없음');
  const recovered = s.read('queue.json');
  assert.deepEqual(recovered.running, []);
  assert.deepEqual(recovered.interrupted.map(({id, dir}) => ({id, dir})), [{id: 12, dir: 'interrupted-task'}]);
  assert.equal(fs.existsSync(path.join(s.here, interrupted.dir)), false);

  s.write('c.json', {...spec, id: 13, name: 'queued-task'});
  const queued = await s.cli('enqueue', path.join(s.here, 'c.json'), '--delegate', '--after', '11').done;
  assert.equal(queued.code, 0, queued.stderr);
  assert.equal(fs.existsSync(path.join(s.here, 'queued-task')), false);
  const item = s.read('queue.json').items.find(item => item.id === 13);
  assert.deepEqual(item.owns, ['agy.txt']);
  assert.equal(item.status, 'queued');
  assert.equal(item.delegate, true);
  assert.deepEqual(item.after, [11]);
  assert.equal(Object.hasOwn(item, 'prompt'), false);
  const nextRuns = await Promise.all([s.cli('run-next', 'agy').done, s.cli('run-next', 'agy').done]);
  assert.deepEqual(nextRuns.map(result => result.code), [0, 0], nextRuns.map(result => result.stderr).join('\n'));
  assert.equal(nextRuns.filter(result => result.stdout.trim() === '실행할 항목 없음').length, 1);
  assert.equal(s.read('queued-task/run/summary.json').status, 'REVIEW_PENDING');
  assert.ok(s.read('queue.json').done.includes(13));
});

test('PL blocked scope and low quota gate new starts', {timeout}, async t => {
  const s = sandbox(t);
  const registered = await s.cli('block', '123', '--owns', 'Docs/Area', '--reason', 'audit high').done;
  assert.equal(registered.code, 0, registered.stderr);
  const blocked = await s.start('agy', 21, ['./docs/area/note.md']).done;
  assert.equal(blocked.code, 3, blocked.stderr);
  assert.match(blocked.stderr, /blocked.*#123/);
  const codex = s.start('codex', 22, ['docs/other.md']);
  await waitForStarts(t, codex);
  const quota = async id => {
    const result = await s.start('agy', id).done;
    assert.equal(result.code, 3, result.stderr);
    assert.match(result.stderr, /quota.*#22/);
  };
  await quota(23);
  s.snapshot(20, new Date(Date.now() - 16 * 60 * 1000).toISOString());
  await quota(24);
  s.snapshot(80);
  await quota(25);
  s.snapshot();
  const agy = s.start('agy', 26);
  await waitForStarts(t, agy);
  const list = await s.cli('list').done;
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /줄: codex 실행 #22 · 대기 0 \| agy 실행 #26 · 대기 0 · 차단 1 · limit 2/);
  s.release();
  await Promise.all([assertCompleted(codex, 'VERIFY_PENDING'), assertCompleted(agy, 'REVIEW_PENDING')]);

  const needingUser = s.start('agy', 27, ['./QA/Area'], [{name: 'fixture failure', node: ['-e', 'process.exitCode = 1']}]);
  await assertCompleted(needingUser, 'NEEDS_USER');
  const block = s.read('queue.json').blocked.find(item => item.task === 27);
  assert.deepEqual(block, {task: 27, owns: ['qa/area'], reason: 'NEEDS_USER', evidence: 'AGY 완료'});
  const summaryFile = 'task-27/run/summary.json';
  s.write(summaryFile, {...s.read(summaryFile), qaFailure: true});
  const finish = await s.cli('finish', 'task-27').done;
  assert.equal(finish.code, 0, finish.stderr);
  const choice = s.read('task-27-qa/task.json');
  assert.equal(choice.qaForTask, 27);
  assert.deepEqual(s.read('queue.json').blocked.find(item => item.task === choice.id)?.owns, block.owns);
  await appServer(t, path.resolve(s.here, '../..'), (_req, res) =>
    res.end(JSON.stringify({ok: true, choice: 2, nonce: 'a'.repeat(32)})));
  const answer = await s.cli('choice', 'task-27-qa').done;
  assert.equal(answer.code, 0, answer.stderr);
  assert.deepEqual(s.read('queue.json').blocked.map(item => item.task), [123]);
  assert.ok(s.read('queue.json').done.includes(27));

  assert.equal((await s.cli('block', '26', '--owns', 'agy.txt', '--reason', 'fixture close').done).code, 0);
  const close = await s.cli('close', 'task-26', '--reason', 'fixture close').done;
  assert.equal(close.code, 0, close.stderr);
  assert.deepEqual(s.read('queue.json').blocked.map(item => item.task), [123]);
});

function gitFixture(s, ...args) {
  const result = spawnSync('git', args, {cwd: s.project, encoding: 'utf8', windowsHide: true});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function initRepo(s) {
  for (const file of ['owned.txt', 'removed.txt', 'foreign.txt']) {
    fs.writeFileSync(path.join(s.project, file), 'base');
  }
  gitFixture(s, 'init', '--quiet');
  gitFixture(s, 'add', 'owned.txt', 'removed.txt', 'foreign.txt');
  gitFixture(s, '-c', 'user.email=fixture@example.test', '-c', 'user.name=Fixture', 'commit', '--quiet', '-m', 'base');
  fs.symlinkSync(path.join(next, '../../node_modules'), path.join(s.project, 'node_modules'), 'junction');
}

const specFor = (name, id, agent, overrides = {}) => ({
  name, id, agent, title: name, prompt: 'RISK: low — local worktree fixture',
  worktree: true, owns: [`${name}.txt`], checks: agent === 'codex'
    ? [{name: 'counter', node: ['-e', 'console.log("# pass 1")'], countTests: true}] : [],
  ...overrides,
});

async function expectCode(run, code, reason) {
  const result = await run.done;
  assert.ifError(result.spawnError);
  assert.equal(result.code, code, result.stderr);
  if (reason) assert.match(result.stderr, reason);
  return result.stdout;
}

function submit(s, spec, cmd = 'new', env = {}) {
  const file = `${spec.name}-spec.json`;
  s.write(file, spec);
  return s.cliWith(env, cmd, path.join(s.here, file));
}

test('PL summaries exclude sibling edits and detect foreign edits', {timeout}, async t => {
  const s = sandbox(t);
  initRepo(s);
  s.snapshot();
  const codex = submit(s, specFor('tree-one', 31, 'codex'));
  const agy = submit(s, specFor('tree-two', 32, 'agy'));
  await waitForStarts(t, Object.assign(codex, {agent: 'codex', started: s.started('codex')}),
    Object.assign(agy, {agent: 'agy', started: s.started('agy')}));
  const edit = (name, file) => fs.writeFileSync(path.join(s.here, name, 'aw-impl', file), name);
  edit('tree-one', 'tree-one.txt');
  edit('tree-two', 'tree-two.txt');
  edit('tree-two', 'foreign.txt');
  s.release();
  await Promise.all([expectCode(codex, 0), expectCode(agy, 0)]);
  const first = s.read('tree-one/run/summary.json');
  const second = s.read('tree-two/run/summary.json');
  assert.deepEqual(first.worktree, {path: 'aw-impl', baseHead: gitFixture(s, 'rev-parse', 'HEAD')});
  assert.deepEqual(first.changedFiles, ['tree-one.txt']);
  assert.deepEqual(second.changedFiles.sort(), ['foreign.txt', 'tree-two.txt']);
  assert.equal(second.status, 'NEEDS_COORDINATION');
  assert.match(second.why, /foreign\.txt/);

  const dir = path.join(s.here, 'unregistered');
  fs.mkdirSync(path.join(dir, 'aw-impl'), {recursive: true});
  const template = s.read('tree-one/task.json');
  s.write('unregistered/task.json', {...template, id: 33});
  await expectCode(s.supervise('unregistered'), 2, /작업 트리/);

  const sibling = path.join(s.here, 'tree-two', 'aw-impl');
  const siblingMarkers = path.join(sibling, 'supervisor-poc', 'next', 't6-fixtures');
  fs.mkdirSync(siblingMarkers, {recursive: true});
  const legacy = submit(s, specFor('legacy', 34, 'agy', {worktree: false, allowSupervisorEdit: true}), 'new',
    {SUPERVISOR_FIXTURE_PROJECT: sibling});
  await waitForStarts(t, Object.assign(legacy, {agent: 'agy', started: path.join(siblingMarkers, 'agy.started')}));
  edit('tree-two', 'later-sibling-change.txt');
  fs.writeFileSync(path.join(siblingMarkers, 'release'), '');
  await expectCode(legacy, 0);
  assert.deepEqual(s.read('legacy/run/summary.json').changedFiles, []);

  fs.unlinkSync(path.join(s.project, 'node_modules'));
  const failure = await submit(s, specFor('missing-modules', 35, 'agy')).done;
  assert.equal(failure.code, 1, failure.stderr);
  assert.equal(failure.stderr.trim().split(/\r?\n/).length, 1);
  assert.equal(fs.existsSync(path.join(s.here, 'missing-modules')), false);
  assert.deepEqual(s.read('queue.json').running, []);
  assert.equal(fs.existsSync(path.join(dir, 'run')), false);
  s.write('unregistered/task.json', {...template, id: 33, project: '../tree-one/aw-impl'});
  await expectCode(s.supervise('unregistered'), 2, /작업 트리/);
});

function projectEdit(s, file, content = 'sibling edit') {
  const target = path.join(s.project, file);
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, content);
}

async function retryFixture(t, {agent = 'codex', sibling = true, duringCheck = false, permanent = false, timeoutMs} = {}) {
  const s = sandbox(t);
  s.snapshot();
  const markers = path.join(s.here, 't6-fixtures');
  const calls = path.join(markers, 'check-calls');
  const busy = path.join(markers, 'sibling.busy');
  const fail = path.join(markers, 'permanent.fail');
  const hold = path.join(markers, 'check.hold');
  if (duringCheck) fs.writeFileSync(hold, '');
  const checks = [{name: 'parallel-sensitive', node: ['-e', `
    const fs = require('node:fs');
    fs.appendFileSync(process.argv[1], 'check\\n');
    if (fs.existsSync(process.argv[4]) && fs.existsSync(process.argv[5])) {
      fs.writeFileSync(process.argv[4] + '.started', '');
      const deadline = Date.now() + 5000;
      while (fs.existsSync(process.argv[4]) && Date.now() < deadline)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    process.exitCode = Number(fs.existsSync(process.argv[2]) || fs.existsSync(process.argv[3]));
  `, calls, busy, fail, hold, path.join(markers, 'self.release')]}, {name: 'whole-list', node: ['-e', `
    require('node:fs').appendFileSync(process.argv[1], 'whole\\n');
  `, calls]}];
  const startOther = () => s.start(agent === 'codex' ? 'agy' : 'codex', 302, ['other.txt'], [], {
    SUPERVISOR_FIXTURE_RELEASE: 'sibling.release', SUPERVISOR_FIXTURE_BUSY: 'sibling.busy',
  });
  let other = sibling && !duringCheck ? startOther() : null;
  if (other) await waitForStarts(t, other);
  const env = {SUPERVISOR_FIXTURE_RELEASE: 'self.release',
    SUPERVISOR_FIXTURE_USAGE: JSON.stringify({input_tokens: 11, output_tokens: 6, total_tokens: 17}),
    SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: 'self.txt'}]),
    ...(timeoutMs === undefined ? {} : {SUPERVISOR_PARALLEL_CHECK_RETRY_TIMEOUT_MS: String(timeoutMs)})};
  const self = s.start(agent, 301, ['self.txt'], checks, env);
  await waitForStarts(t, self);
  if (permanent) fs.writeFileSync(fail, '');
  fs.writeFileSync(path.join(markers, 'self.release'), '');
  if (duringCheck) {
    await waitForStarts(t, {...self, started: hold + '.started'});
    other = startOther();
    await waitForStarts(t, other);
    await delay(200, undefined, {signal: t.signal});
    fs.rmSync(hold);
  }
  const count = () => fs.readFileSync(calls, 'utf8').trim().split('\n');
  const summary = () => s.read('task-301/run/summary.json');
  const release = async () => {
    fs.writeFileSync(path.join(markers, 'sibling.release'), '');
    if (other) await expectCode(other, 0);
  };
  const waiting = async (run = self) => {
    const deadline = Date.now() + 7000;
    for (;;) {
      let stage;
      try { stage = s.read('task-301/run/checkpoint.json').stage; }
      catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
      if (stage?.includes('병렬 재검사 대기')) return;
      assert.ok(!run.result, run.result?.stdout);
      assert.ok(Date.now() < deadline, 'Missing parallel retry wait');
      await delay(25, undefined, {signal: t.signal});
    }
  };
  return {s, self, other, env, calls, fail, count, summary, release, waiting};
}

test('PL check retry observes a sibling admitted during the failed check', {timeout}, async t => {
  const f = await retryFixture(t, {duringCheck: true});
  await f.waiting();
  await f.release();
  await assertCompleted(f.self, 'VERIFY_PENDING');
  assert.equal(f.summary().rework, 0);
  assert.deepEqual(f.summary().parallelCheckRetry.map(retry => [retry.other, retry.retryPass]), [[[302], true]]);
});

test('PL check retry breaks mutual waits and retries each lane only once', {timeout: 15000}, async t => {
  const s = sandbox(t);
  s.snapshot();
  const markers = path.join(s.here, 't6-fixtures');
  const retryLimit = 20000;
  const start = (agent, id, otherAgent, otherId) => {
    const calls = path.join(markers, agent + '.checks');
    return s.start(agent, id, [agent + '.txt'], [{name: 'mutual-sensitive', node: ['-e', `
      const fs = require('node:fs');
      const calls = process.argv[1];
      fs.appendFileSync(calls, 'check\\n');
      const count = fs.readFileSync(calls, 'utf8').trim().split('\\n').length;
      if (count === 2) {
        const deadline = Date.now() + 5000;
        while (!fs.existsSync(process.argv[2]) && Date.now() < deadline)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        if (!fs.existsSync(process.argv[2])) throw new Error('Peer did not create its edit marker');
      }
      if (count === 3) {
        const deadline = Date.now() + 7000;
        for (;;) {
          let peer;
          try { peer = JSON.parse(fs.readFileSync(process.argv[3], 'utf8')).parallelCheckRetry?.at(-1); }
          catch {}
          if (peer?.reason === 'mutual') break;
          if (Date.now() >= deadline) throw new Error('Peer did not acknowledge mutual retry');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        }
      }
      process.exitCode = Number(fs.existsSync(process.argv[2]));
    `, calls, path.join(s.project, otherAgent + '.txt'), path.join(s.here, 'task-' + otherId, 'run/state.json')],
    timeoutSec: 10}], {
      SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: agent + '.txt'}]),
      SUPERVISOR_FIXTURE_EDITS_ONCE: '1',
      SUPERVISOR_PARALLEL_CHECK_RETRY_TIMEOUT_MS: String(retryLimit),
    });
  };
  const codex = start('codex', 311, 'agy', 312);
  const agy = start('agy', 312, 'codex', 311);
  await waitForStarts(t, codex, agy);
  const started = Date.now();
  s.release();
  await Promise.all([assertCompleted(codex, 'FAIL'), assertCompleted(agy, 'NEEDS_USER')]);
  assert.ok(Date.now() - started < retryLimit / 2, 'Mutual retry must finish well before the wait limit');
  for (const run of [codex, agy]) {
    const summary = s.read('task-' + run.id + '/run/summary.json');
    assert.equal(summary.parallelCheckRetry.length, 1);
    const [retry] = summary.parallelCheckRetry;
    assert.deepEqual([retry.reason, retry.retryPass, retry.waiting], ['mutual', false, false]);
    assert.deepEqual(fs.readFileSync(path.join(markers, run.agent + '.checks'), 'utf8').trim().split('\n'),
      ['check', 'check', 'check']);
    assert.equal(summary.checks[0].pass, false);
    assert.equal(summary.checks[0].outputTail, '');
    assert.deepEqual(s.read('task-' + run.id + '/run/state.json').parallelCheckRetry, summary.parallelCheckRetry);
  }
});

test('PL check retry keeps waiting for an editing sibling with stale or unreadable retry state', {timeout}, async t => {
  const f = await retryFixture(t, {agent: 'agy', timeoutMs: 20000});
  const state = 'task-302/run/state.json';
  f.s.write(state, {parallelCheckRetry: [
    {retryPass: null, reason: 'timeout', waiting: true},
    {retryPass: null, reason: 'timeout', waiting: false},
  ]});
  await f.waiting();
  await delay(2200, undefined, {signal: t.signal});
  assert.equal(f.self.result, undefined);
  assert.deepEqual(f.count(), ['check', 'whole', 'check', 'whole']);
  fs.writeFileSync(path.join(f.s.here, state), '{');
  await delay(2200, undefined, {signal: t.signal});
  assert.equal(f.self.result, undefined);
  assert.deepEqual(f.count(), ['check', 'whole', 'check', 'whole']);
  await f.release();
  await assertCompleted(f.self, 'REVIEW_PENDING');
  assert.deepEqual(f.summary().parallelCheckRetry.map(retry => [retry.reason, retry.retryPass]), [['retry', true]]);
  assert.deepEqual(f.count(), ['check', 'whole', 'check', 'whole', 'check', 'whole']);
});

for (const agent of ['codex', 'agy']) test(`PL check retry passes after ${agent} sibling exits without rework`, {timeout}, async t => {
  const f = await retryFixture(t, {agent});
  await f.waiting();
  assert.deepEqual(f.s.read('queue.json').running.map(item => item.id).sort(), [301, 302]);
  await f.release();
  await assertCompleted(f.self, agent === 'codex' ? 'VERIFY_PENDING' : 'REVIEW_PENDING');
  const summary = f.summary();
  assert.equal(summary.rework, 0);
  assert.deepEqual(f.count(), ['check', 'whole', 'check', 'whole', 'check', 'whole']);
  assert.equal(summary.parallelCheckRetry.length, 1);
  const [retry] = summary.parallelCheckRetry;
  assert.deepEqual({...retry, seconds: 0}, {other: [302], check: ['parallel-sensitive'], firstFail: true,
    retryPass: true, reason: 'retry', waiting: false, seconds: 0, codexTokens: agent === 'codex' ? 17 : 0, agyTokens: agent === 'agy' ? 17 : 0});
  assert.ok(retry.seconds >= 0);
  assert.equal(summary.progress.filter(line => line.includes('⏳ 병렬 재검사 대기: #302')).length, 1);
  assert.match(f.self.result.stdout, /✔ 병렬 원인 실패: parallel-sensitive · 재검사 통과/);
  assert.ok(summary.checks.every(check => check.pass));
  assert.deepEqual(f.s.read('task-301/run/state.json').parallelCheckRetry, summary.parallelCheckRetry);
});

test('PL check retry fails once then takes the existing AGY failure path', {timeout}, async t => {
  const f = await retryFixture(t, {agent: 'agy', permanent: true});
  await f.waiting();
  await f.release();
  await assertCompleted(f.self, 'NEEDS_USER');
  assert.equal(f.summary().rework, 0);
  assert.equal(f.summary().parallelCheckRetry.length, 1);
  assert.equal(f.summary().parallelCheckRetry[0].retryPass, false);
  assert.equal(f.summary().checks[0].pass, false);
  assert.deepEqual(f.count(), ['check', 'whole', 'check', 'whole', 'check', 'whole']);
});

test('PL check retry does nothing without an observed sibling', {timeout}, async t => {
  const f = await retryFixture(t, {agent: 'agy', sibling: false, permanent: true});
  await assertCompleted(f.self, 'NEEDS_USER');
  assert.equal(f.summary().parallelCheckRetry, undefined);
  assert.deepEqual(f.count(), ['check', 'whole', 'check', 'whole']);
  assert.doesNotMatch(f.self.result.stdout, /병렬 재검사 대기/);
});

test('PL check retry timeout skips retry and records the original failure', {timeout}, async t => {
  const f = await retryFixture(t, {agent: 'agy', timeoutMs: 100});
  await assertCompleted(f.self, 'NEEDS_USER');
  assert.equal(f.summary().parallelCheckRetry.length, 1);
  const retry = f.summary().parallelCheckRetry[0];
  assert.deepEqual([retry.other, retry.retryPass, retry.reason], [[302], null, 'timeout']);
  assert.equal(retry.waiting, false);
  assert.ok(retry.seconds >= 0.1 && retry.seconds < 5);
  assert.deepEqual(f.count(), ['check', 'whole', 'check', 'whole']);
  await f.release();
});

test('PL check retry history survives rework recheck recovery and verify', {timeout}, async t => {
  const f = await retryFixture(t);
  await f.waiting();
  await f.release();
  await assertCompleted(f.self, 'VERIFY_PENDING');
  const history = f.summary().parallelCheckRetry;
  const feedback = path.join(f.s.here, 'task-301/run/feedback.txt');
  fs.writeFileSync(feedback, 'Fixture rework');
  await expectCode(f.s.supervise('task-301', {...f.env,
    SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: 'self.txt', content: 'reworked'}])}, '--rework', feedback), 0);
  assert.equal(f.summary().rework, 1);
  assert.deepEqual(f.summary().parallelCheckRetry, history);
  fs.writeFileSync(f.fail, '');
  await expectCode(f.s.supervise('task-301', {}, '--recheck'), 0);
  assert.equal(f.summary().status, 'NEEDS_USER');
  assert.deepEqual(f.summary().parallelCheckRetry, history);
  fs.rmSync(f.fail);
  await expectCode(f.s.supervise('task-301', {}, '--recheck'), 0);
  assert.deepEqual(f.summary().parallelCheckRetry, history);
  const saved = f.s.read('task-301/run/state.json');
  f.s.write('task-301/run/checkpoint.json', {...saved, pid: 0, agent: 'codex', stage: '검사 실행', at: new Date().toISOString()});
  await expectCode(f.s.supervise('task-301', {}, '--recover'), 0);
  assert.equal(f.summary().status, 'INTERRUPTED');
  assert.deepEqual(f.summary().parallelCheckRetry, history);
  const qa = sharedQa(f.s, 'task-301', 301);
  f.s.write('task-301/task.json', {...f.s.read('task-301/task.json'), verify: qa.task.verify});
  await expectCode(f.s.supervise('task-301', qa.env, '--verify'), 0);
  assert.equal(f.summary().status, 'REVIEW_PENDING', f.summary().why);
  assert.deepEqual(f.summary().parallelCheckRetry, history);
});

test('PL check retry applies to recheck and appends to saved history', {timeout}, async t => {
  const f = await retryFixture(t);
  await f.waiting();
  await f.release();
  await assertCompleted(f.self, 'VERIFY_PENDING');
  const first = f.summary().parallelCheckRetry[0];
  fs.rmSync(f.s.started('agy'));
  const other = f.s.start('agy', 303, ['later.txt'], [], {
    SUPERVISOR_FIXTURE_RELEASE: 'later.release', SUPERVISOR_FIXTURE_BUSY: 'sibling.busy',
  });
  await waitForStarts(t, other);
  const recheck = f.s.supervise('task-301', {}, '--recheck');
  await f.waiting(recheck);
  fs.writeFileSync(path.join(f.s.here, 't6-fixtures/later.release'), '');
  await expectCode(other, 0);
  await expectCode(recheck, 0);
  const summary = f.summary();
  assert.equal(summary.status, 'VERIFY_PENDING');
  assert.equal(summary.rework, 0);
  assert.equal(summary.parallelCheckRetry.length, 2);
  assert.deepEqual(summary.parallelCheckRetry[0], first);
  assert.equal(summary.parallelCheckRetry[1].retryPass, true);
  assert.deepEqual(summary.parallelCheckRetry[1].other, [303]);
});

function assertParallelSummary(s, dir, status, excluded) {
  const summary = s.read(dir + '/run/summary.json');
  assert.equal(summary.status, status, summary.why);
  assert.deepEqual(summary.changedFiles, ['self.txt']);
  assert.deepEqual(Object.keys(summary.fileHashes), ['self.txt']);
  assert.deepEqual(summary.parallelExcluded?.sort((a, b) => a.file.localeCompare(b.file)),
    excluded.map(file => ({file, task: 202})).sort((a, b) => a.file.localeCompare(b.file)));
  const review = fs.readFileSync(path.join(s.here, dir, 'run/review.diff'), 'utf8');
  assert.match(review, /self\.txt/);
  for (const file of excluded) assert.ok(!review.includes(file), file);
  return summary;
}

for (const agent of ['codex', 'agy']) test(`PL shared ${agent} excludes running sibling owns and delegated QA scopes`, {timeout}, async t => {
  const s = sandbox(t);
  s.snapshot();
  const self = s.start(agent, 201, ['self.txt'], [], {SUPERVISOR_FIXTURE_RELEASE: 'self.release',
    SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: 'self.txt'}])});
  await waitForStarts(t, self);
  const sibling = s.start(agent === 'codex' ? 'agy' : 'codex', 202, ['docs/a']);
  await waitForStarts(t, sibling);
  s.write('task-202/task.json', {...s.read('task-202/task.json'), project: s.project.toUpperCase().replaceAll('\\', '/')});
  const queue = s.read('queue.json');
  // The admitted verify request owns QA paths in addition to task.json's implementation scope.
  queue.running.find(item => item.id === 202).owns.push('scripts/sibling-qa.mjs', 'reports/sibling.json');
  s.write('queue.json', queue);
  const files = ['docs/a/file.txt', 'scripts/sibling-qa.mjs', 'reports/sibling.json'];
  for (const file of files) projectEdit(s, file);
  fs.writeFileSync(path.join(s.here, 't6-fixtures/self.release'), '');
  await assertCompleted(self, agent === 'codex' ? 'VERIFY_PENDING' : 'REVIEW_PENDING');
  assertParallelSummary(s, 'task-201', agent === 'codex' ? 'VERIFY_PENDING' : 'REVIEW_PENDING', files);
  s.release();
  await expectCode(sibling, 0);
});

test('PL shared keeps a finished sibling through recheck and recovery and warns on hash drift', {timeout}, async t => {
  const s = sandbox(t);
  s.snapshot();
  projectEdit(s, 'docs/a/file.txt', 'baseline');
  const sibling = s.start('agy', 202, ['docs/a'], [], {SUPERVISOR_FIXTURE_RELEASE: 'sibling.release',
    SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: 'docs/a/file.txt', content: 'recorded'}])});
  await waitForStarts(t, sibling);
  const self = s.start('codex', 201, ['self.txt'], [], {SUPERVISOR_FIXTURE_RELEASE: 'self.release',
    SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: 'self.txt'}])});
  await waitForStarts(t, self);
  fs.writeFileSync(path.join(s.here, 't6-fixtures/sibling.release'), '');
  await assertCompleted(sibling, 'REVIEW_PENDING');
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(s.here, 'tasks.jsonl'), JSON.stringify({at, task: 202, dir: 'task-202',
    action: 'new', status: 'REVIEW_PENDING'}) + '\n');
  projectEdit(s, 'docs/a/file.txt', 'drifted');
  fs.writeFileSync(path.join(s.here, 't6-fixtures/self.release'), '');
  await expectCode(self, 0);
  const summary = assertParallelSummary(s, 'task-201', 'VERIFY_PENDING', ['docs/a/file.txt']);
  const warning = {file: 'docs/a/file.txt', task: 202,
    expected: createHash('sha256').update('recorded').digest('hex'),
    actual: createHash('sha256').update('drifted').digest('hex')};
  assert.deepEqual(summary.parallelWarnings, [warning]);
  assert.match(self.result.stdout, /⚠ 병렬: docs\/a\/file.txt 상대 #202 기록과 다름/);
  await expectCode(s.supervise('task-201', {}, '--recheck'), 0);
  assertParallelSummary(s, 'task-201', 'VERIFY_PENDING', ['docs/a/file.txt']);
  fs.rmSync(path.join(s.project, 'docs/a/file.txt'));
  await expectCode(s.supervise('task-201', {}, '--recheck'), 0);
  assert.deepEqual(s.read('task-201/run/summary.json').parallelWarnings, [{...warning, actual: null}]);
  const saved = s.read('task-201/run/state.json');
  s.write('task-201/run/checkpoint.json', {...saved, pid: 0, agent: 'codex', stage: 'Codex 구현', at});
  await expectCode(s.supervise('task-201', {}, '--recover'), 0);
  assertParallelSummary(s, 'task-201', 'INTERRUPTED', ['docs/a/file.txt']);
});

test('PL shared persists start observations without an index through rework', {timeout}, async t => {
  const s = sandbox(t);
  s.snapshot();
  const sibling = s.start('agy', 202, ['docs/a'], [], {SUPERVISOR_FIXTURE_RELEASE: 'sibling.release',
    SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: 'docs/a/file.txt'}])});
  await waitForStarts(t, sibling);
  const self = s.start('codex', 201, ['self.txt'], [], {SUPERVISOR_FIXTURE_RELEASE: 'self.release',
    SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: 'self.txt'}])});
  await waitForStarts(t, self);
  const history = s.read('task-201/run/state.json').parallel;
  assert.deepEqual(history.observed, [{id: 202, dir: 'task-202', scope: 'docs/a'}]);
  fs.writeFileSync(path.join(s.here, 't6-fixtures/sibling.release'), '');
  await expectCode(sibling, 0);
  fs.writeFileSync(path.join(s.here, 't6-fixtures/self.release'), '');
  await expectCode(self, 0);
  assertParallelSummary(s, 'task-201', 'VERIFY_PENDING', ['docs/a/file.txt']);
  const feedback = path.join(s.here, 'task-201/run/feedback.txt');
  fs.writeFileSync(feedback, 'Fixture rework');
  s.release();
  await expectCode(s.supervise('task-201', {SUPERVISOR_FIXTURE_EDITS: JSON.stringify([
    {file: 'self.txt', content: 'reworked'},
  ])}, '--rework', feedback), 0);
  assertParallelSummary(s, 'task-201', 'VERIFY_PENDING', ['docs/a/file.txt']);
  assert.deepEqual(s.read('task-201/run/state.json').parallel, history);
});

test('PL shared completed index excludes only recent unapproved tasks in the same project', {timeout}, async t => {
  const s = sandbox(t);
  const self = s.start('codex', 201, ['self.txt'], [], {SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: 'self.txt'}])});
  await waitForStarts(t, self);
  fs.mkdirSync(path.join(s.here, 'task-202/run'), {recursive: true});
  s.write('task-202/task.json', {id: 202, project: '../../..', owns: ['docs/a']});
  s.write('task-202/run/summary.json', {task: 202, changedFiles: ['reports/sibling.json'], fileHashes: {'reports/sibling.json': null}});
  fs.writeFileSync(path.join(s.here, 'tasks.jsonl'), JSON.stringify({at: new Date().toISOString(), task: 202,
    dir: 'task-202', action: 'new', status: 'REVIEW_PENDING'}) + '\n');
  projectEdit(s, 'docs/a/file.txt');
  projectEdit(s, 'reports/sibling.json');
  s.release();
  await expectCode(self, 0);
  const summary = assertParallelSummary(s, 'task-201', 'VERIFY_PENDING', ['docs/a/file.txt', 'reports/sibling.json']);
  assert.equal(summary.parallelWarnings.length, 1);
  assert.equal(summary.parallelWarnings[0].expected, null);
});

for (const mode of ['create', 'modify', 'delete']) test(`PL shared still coordinates unrelated ${mode}`, {timeout}, async t => {
  const s = sandbox(t);
  if (mode !== 'create') projectEdit(s, 'foreign.txt', 'before');
  const self = s.start('codex', 201, ['self.txt'], [], {SUPERVISOR_FIXTURE_EDITS: JSON.stringify([
    {file: 'self.txt'}, {file: 'foreign.txt', remove: mode === 'delete'},
  ])});
  await waitForStarts(t, self);
  s.release();
  await assertCompleted(self, 'NEEDS_COORDINATION');
  assert.match(s.read('task-201/run/summary.json').why, /foreign\.txt/);
});

const deniedParallel = [
  {name: 'security file', scope: 'backend/server.ts', file: 'backend/server.ts'},
  {name: 'security ancestor', scope: 'backend', file: 'backend/helper.ts'},
  {name: 'security ancestor in index', scope: 'backend', file: 'backend/helper.ts', action: 'new'},
  {name: 'rule file', scope: 'OPERATING_RULES.md', file: 'OPERATING_RULES.md'},
  {name: 'rule ancestor', scope: 'docs', file: 'docs/a.txt'},
  {name: 'dot', scope: '.', file: 'other.txt'},
  {name: 'dot in index', scope: '.', file: 'other.txt', action: 'new'},
  {name: 'operating supervisor in index', scope: 'supervisor-poc', file: 'other.txt', action: 'new'},
  {name: 'parent traversal', scope: 'docs/../other.txt', file: 'other.txt'},
  {name: 'absolute', scope: 'C:/other.txt', file: 'other.txt'},
  {name: 'empty', scope: '', file: 'other.txt'},
  {name: 'scope boundary', scope: 'docs/a', file: 'docs/ab/file.txt'},
  {name: 'other project', scope: 'docs/a', file: 'docs/a/file.txt', project: '../../other'},
  {name: 'broken task', scope: 'docs/a', file: 'docs/a/file.txt', broken: true},
  {name: 'missing task', scope: 'docs/a', file: 'docs/a/file.txt', missing: true},
  {name: 'approved index', scope: 'docs/a', file: 'docs/a/file.txt', action: 'approved'},
  {name: 'closed index', scope: 'docs/a', file: 'docs/a/file.txt', action: 'closed'},
  {name: 'old index', scope: 'docs/a', file: 'docs/a/file.txt', action: 'new', old: true},
  {name: 'corrupt index', scope: 'docs/a', file: 'docs/a/file.txt', action: 'corrupt'},
];
for (const sample of deniedParallel) test(`PL shared never exempts ${sample.name}`, {timeout}, async t => {
  const s = sandbox(t);
  const self = s.start('codex', 201, ['self.txt'], [], {SUPERVISOR_FIXTURE_EDITS: JSON.stringify([
    {file: 'self.txt'}, {file: sample.file},
  ])});
  await waitForStarts(t, self);
  fs.mkdirSync(path.join(s.here, 'sibling/run'), {recursive: true});
  if (!sample.missing) s.write('sibling/task.json', {id: 202, project: sample.project ?? '../../..', owns: [sample.scope]});
  if (sample.broken) fs.writeFileSync(path.join(s.here, 'sibling/task.json'), '{');
  if (sample.action) {
    s.write('sibling/run/summary.json', {task: 202, changedFiles: [sample.file]});
    const at = sample.old ? '2000-01-01T00:00:00.000Z' : new Date().toISOString();
    const row = {at, task: 202, dir: 'sibling', action: 'new', status: 'REVIEW_PENDING'};
    fs.writeFileSync(path.join(s.here, 'tasks.jsonl'), JSON.stringify(row) + '\n' +
      (sample.action === 'corrupt' ? '{' : JSON.stringify({...row, action: sample.action}) + '\n'));
  } else {
    const queue = s.read('queue.json');
    queue.running.push({id: 202, dir: 'sibling', owns: [sample.scope], agent: 'agy', pid: process.pid});
    s.write('queue.json', queue);
  }
  s.release();
  await assertCompleted(self, 'NEEDS_COORDINATION');
  assert.equal(s.read('task-201/run/summary.json').parallelExcluded?.length ?? 0, 0);
});

for (const source of ['running', 'index']) test(`PL shared preserves self owns in ${source} approval hashes`, {timeout}, async t => {
  const s = sandbox(t);
  const self = s.start('codex', 201, ['self.txt'], [], {SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: 'self.txt'}])});
  await waitForStarts(t, self);
  fs.mkdirSync(path.join(s.here, 'sibling/run'), {recursive: true});
  s.write('sibling/task.json', {id: 202, project: '../../..', owns: ['self.txt']});
  if (source === 'running') {
    const queue = s.read('queue.json');
    queue.running.push({id: 202, dir: 'sibling', owns: ['self.txt'], agent: 'agy', pid: process.pid});
    s.write('queue.json', queue);
  } else {
    s.write('sibling/run/summary.json', {task: 202, changedFiles: ['self.txt']});
    fs.writeFileSync(path.join(s.here, 'tasks.jsonl'), JSON.stringify({at: new Date().toISOString(), task: 202,
      dir: 'sibling', action: 'new', status: 'REVIEW_PENDING'}) + '\n');
  }
  s.release();
  await assertCompleted(self, 'VERIFY_PENDING');
  const summary = s.read('task-201/run/summary.json');
  assert.deepEqual(summary.changedFiles, ['self.txt']);
  assert.deepEqual(Object.keys(summary.fileHashes), ['self.txt']);
  assert.equal(summary.parallelExcluded, undefined);
});

test('PL shared verify excludes sibling edits during QA prep and judgement', {timeout}, async t => {
  const s = sandbox(t);
  const qa = sharedQa(s, 'qa-self', 201);
  await expectCode(submit(s, qa.task, 'new', qa.env), 0);
  const active = qa.start('run-next', 'agy');
  await waitForStarts(t, active);
  s.snapshot();
  const sibling = s.start('codex', 202, ['docs/a']);
  await waitForStarts(t, sibling);
  projectEdit(s, 'docs/a/file.txt');
  qa.release();
  await expectCode(active, 0);
  const summary = qa.summary();
  assert.equal(summary.status, 'REVIEW_PENDING', summary.why);
  assert.deepEqual(summary.parallelExcluded, [{file: 'docs/a/file.txt', task: 202}]);
  assert.deepEqual(summary.changedFiles, [path.normalize(qa.task.verify.script)]);
  assert.deepEqual(Object.keys(summary.fileHashes), [qa.task.verify.script]);
  assert.ok(!fs.readFileSync(path.join(s.here, qa.task.name, 'run/review.diff'), 'utf8').includes('docs/a/file.txt'));
  s.release();
  await expectCode(sibling, 0);
});

test('PL shared uses actual delegated verify owns for sibling script and report', {timeout}, async t => {
  const s = sandbox(t);
  const qa = sharedQa(s, 'qa-sibling', 202);
  await expectCode(submit(s, qa.task, 'new', qa.env), 0);
  const active = qa.start('run-next', 'agy');
  await waitForStarts(t, active);
  s.snapshot();
  const self = s.start('codex', 201, ['self.txt'], [], {SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{file: 'self.txt'}])});
  await waitForStarts(t, self);
  assert.deepEqual(s.read('queue.json').running.find(item => item.id === 202).owns, qa.scope);
  qa.release();
  await expectCode(active, 0);
  s.release();
  await expectCode(self, 0);
  const summary = assertParallelSummary(s, 'task-201', 'VERIFY_PENDING', [qa.task.verify.script]);
  assert.equal(fs.existsSync(path.join(s.project, qa.task.verify.report)), true);
  assert.equal(summary.changedFiles.includes(qa.task.verify.report), false);
  assert.equal(Object.hasOwn(summary.fileHashes, qa.task.verify.report), false);
});

test('PL delegates QA to the agy lane and returns defects to codex', {timeout}, async t => {
  const s = sandbox(t);
  initRepo(s);
  const fakeQa = path.join(s.here, 't6-fixtures', 'agent.mjs');
  const qaEnv = (name, verdict, phase = 'prep') => ({
    SUPERVISOR_TEST_AGENT: fakeQa, SUPERVISOR_FIXTURE_PROJECT: path.join(s.here, name, 'aw-impl'),
    SUPERVISOR_FIXTURE_QA_VERDICT: verdict,
    SUPERVISOR_FIXTURE_EDITS: JSON.stringify(phase === 'prep' ? [{
      phase, file: 'scripts/verify-fixture.ts', content: `
        import fs from 'node:fs';
        fs.mkdirSync('artifacts', {recursive: true});
        const evidence = 'artifacts/qa-41-evidence.txt';
        fs.writeFileSync(evidence, 'fixture evidence');
        fs.writeFileSync('artifacts/qa-41-report.json', JSON.stringify({
          items: [{id: 'check', expected: 'present', measured: 'present', pass: true, evidence: [evidence]}]
        }));
      `,
    }] : [{phase, file: `${name}.txt`, content: 'reworked'}]),
  });
  const task = specFor('qa-parent', 41, 'codex', {verify: {
    brief: 'Measure the fixture evidence.', script: 'scripts/verify-fixture.ts',
    report: 'artifacts/qa-41-report.json', run: ['scripts/verify-fixture.ts'],
  }});
  await expectCode(submit(s, specFor('ordinary-agy', 42, 'agy'), 'enqueue'), 0);
  await expectCode(submit(s, task, 'enqueue'), 0);
  await expectCode(submit(s, specFor('ordinary-codex', 43, 'codex'), 'enqueue'), 0);
  s.release();
  await expectCode(s.cli('run-next', 'codex'), 0);
  assert.equal(s.read('qa-parent/run/summary.json').status, 'QA_DELEGATED');
  let queue = s.read('queue.json');
  assert.ok(queue.blocked.some(item => item.task === 41 && item.reason === 'QA_DELEGATED' && item.owns.includes('qa-parent.txt')));
  assert.deepEqual(queue.items.find(item => item.id === 41 && item.kind === 'verify'), {
    id: 41, dir: 'qa-parent', agent: 'agy', delegate: true, kind: 'verify',
    owns: ['qa-parent.txt', 'scripts/verify-fixture.ts', 'artifacts/qa-41-report.json'], status: 'queued',
  });
  assert.equal(fs.existsSync(s.started('agy')), false);
  await expectCode(s.start('agy', 44, ['qa-parent.txt']), 3, /blocked.*#41/);
  await expectCode(s.cliWith(qaEnv('qa-parent', 'PRODUCT_DEFECT'), 'run-next', 'agy'), 0);
  queue = s.read('queue.json');
  assert.equal(queue.items.find(item => item.id === 42).status, 'queued');
  assert.deepEqual(queue.items[0], {
    id: 41, dir: 'qa-parent', agent: 'codex', delegate: true, kind: 'rework',
    owns: ['qa-parent.txt'], status: 'queued',
  });
  await expectCode(s.cliWith(qaEnv('qa-parent', '', 'codex'), 'run-next', 'codex'), 0);
  assert.equal(s.read('qa-parent/run/summary.json').rework, 1);
  assert.equal(s.read('queue.json').items.find(item => item.id === 43).status, 'queued');
  await expectCode(s.cliWith(qaEnv('qa-parent', 'PRODUCT_DEFECT'), 'run-next', 'agy'), 0);
  await expectCode(s.cliWith(qaEnv('qa-parent', '', 'codex'), 'run-next', 'codex'), 0);
  await expectCode(s.cliWith(qaEnv('qa-parent', 'PRODUCT_DEFECT'), 'run-next', 'agy'), 0);
  const capped = s.read('qa-parent/run/summary.json');
  assert.equal(capped.rework, 2);
  assert.equal(capped.status, 'NEEDS_USER');
  assert.equal(s.read('queue.json').items.some(item => item.id === 41 && item.status === 'queued'), false);
  await expectCode(s.cliWith(qaEnv('qa-parent', 'PASS'), 'verify', 'qa-parent'), 0);
  assert.equal(s.read('qa-parent/run/summary.json').status, 'REVIEW_PENDING');
  queue = s.read('queue.json');
  assert.equal(queue.blocked.some(item => item.task === 41), false);
  assert.ok(queue.done.includes(41));
});

test('PL records a reserved checkpoint refusal and resumes the same task after recover', {timeout}, async t => {
  const s = sandbox(t);
  initRepo(s);
  s.snapshot();
  const name = 'checkpoint-qa', id = 991232;
  const run = `${name}/run`;
  const tree = path.join(s.here, name, 'aw-impl');
  const report = `artifacts/qa-${id}-fixture.json`;
  const task = specFor(name, id, 'codex', {verify: {
    brief: 'Measure the fixture evidence.', script: 'scripts/verify-fixture.ts', report,
    run: ['scripts/verify-fixture.ts'],
  }});
  const qa = {
    SUPERVISOR_TEST_AGENT: path.join(s.here, 't6-fixtures', 'agent.mjs'),
    SUPERVISOR_FIXTURE_PROJECT: tree,
    SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{phase: 'prep', file: task.verify.script, content: `
      import fs from 'node:fs';
      fs.mkdirSync('artifacts', {recursive: true});
      const evidence = 'artifacts/qa-${id}-evidence.txt';
      fs.writeFileSync(evidence, 'fixture evidence');
      fs.writeFileSync('${report}', JSON.stringify({
        items: [{id: 'check', expected: 'present', measured: 'present', pass: true, evidence: [evidence]}]
      }));
    `}]),
  };
  const events = () => fs.readFileSync(path.join(s.here, run, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const agentStarts = () => events().filter(event => event.event === 'agent_started');
  s.release();
  await expectCode(submit(s, task), 0);
  await expectCode(submit(s, specFor('sibling-codex', id + 1, 'codex'), 'enqueue'), 0);
  const checkpoint = {...s.read(`${run}/state.json`), stage: 'AGY QA 스크립트 준비', pid: 0, at: new Date().toISOString()};
  assert.ok(checkpoint.checks.length > 0 && checkpoint.checks.every(check => check.pass));
  s.write(`${run}/checkpoint.json`, checkpoint);
  const before = s.read('queue.json');
  const sibling = before.items.find(item => item.id === id + 1);
  const startsBefore = agentStarts();

  await expectCode(s.cliWith(qa, 'run-next', 'agy'), 2, /run\/checkpoint\.json/);
  assert.deepEqual(agentStarts(), startsBefore);
  assert.equal(fs.existsSync(path.join(tree, task.verify.script)), false);
  const rejected = s.read('queue.json');
  const rejection = rejected.items.find(item => item.id === id && item.kind === 'verify');
  assert.equal(rejection.status, 'start_rejected');
  assert.equal(rejection.reason, 'checkpoint');
  assert.deepEqual(rejected.failed, before.failed);
  assert.deepEqual(rejected.blocked, before.blocked);
  assert.deepEqual(rejected.running, []);
  assert.equal(fs.existsSync(s.lock('agy')), false);
  assert.deepEqual(s.read(`${run}/checkpoint.json`), checkpoint);
  for (const args of [['list'], ['status', name]]) {
    const output = await expectCode(s.cli(...args), 0);
    assert.match(output, /start_rejected.*checkpoint/);
    assert.ok(output.includes(`dispatch recover ${name}`));
  }

  await expectCode(s.cliWith(qa, 'recover', name), 0);
  assert.equal(s.read(`${run}/summary.json`).status, 'INTERRUPTED');
  assert.equal(fs.existsSync(path.join(s.here, run, 'checkpoint.json')), false);
  for (const args of [['list'], ['status', name]]) {
    const output = await expectCode(s.cli(...args), 0);
    assert.doesNotMatch(output, /dispatch recover/);
    assert.match(output, /INTERRUPTED/);
    assert.match(output, /dispatch verify/);
  }
  await expectCode(s.cliWith(qa, 'run-next', 'agy'), 0);
  await expectCode(submit(s, task, 'new', qa), 2, /이미 사용/);
  assert.deepEqual(agentStarts(), startsBefore);

  await expectCode(s.cliWith(qa, 'verify', name), 0);
  const starts = agentStarts().slice(startsBefore.length);
  assert.ok(starts.every(event => event.task_id === id && event.agent === 'antigravity'));
  assert.equal(starts.filter(event => event.session_id === null).length, 1);
  const summary = s.read(`${run}/summary.json`);
  assert.equal(summary.task, id);
  assert.equal(summary.status, 'REVIEW_PENDING');
  assert.deepEqual(s.read('queue.json').items.find(item => item.id === id + 1), sibling);
});

function sharedQa(s, name, id) {
  const verify = {
    brief: 'Measure the fixture evidence.', script: 'scripts/verify-shared.ts',
    report: `artifacts/qa-${id}-report.json`, run: ['scripts/verify-shared.ts'],
  };
  const task = specFor(name, id, 'codex', {worktree: false, verify});
  const env = {
    SUPERVISOR_TEST_AGENT: path.join(s.here, 't6-fixtures/agent.mjs'),
    SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{phase: 'prep', file: verify.script, content: `
      import fs from 'node:fs';
      fs.mkdirSync('artifacts', {recursive: true});
      const evidence = 'artifacts/qa-${id}-evidence.txt';
      fs.writeFileSync(evidence, 'fixture evidence');
      fs.writeFileSync('${verify.report}', JSON.stringify({
        items: [{id: 'check', expected: 'present', measured: 'present', pass: true, evidence: [evidence]}]
      }));
    `}]),
  };
  const gate = path.join(s.here, 't6-fixtures/qa-gate');
  return {
    task, env, scope: [...task.owns, verify.script, verify.report],
    start: (...args) => Object.assign(s.cliWith({...env, SUPERVISOR_FIXTURE_QA_GATE: gate}, ...args),
      {agent: 'agy', started: gate + '.started'}),
    release: () => fs.writeFileSync(gate + '.release', ''),
    summary: () => s.read(name + '/run/summary.json'),
  };
}

test('PL Claude feedback reaches resumed QA prep and survives verify recheck and interrupted recovery', {timeout}, async t => {
  const s = sandbox(t);
  const qa = sharedQa(s, 'claude-feedback', 101);
  const run = qa.task.name + '/run';
  const turnsFile = path.join(s.here, 't6-fixtures/qa-turns.jsonl');
  qa.env.SUPERVISOR_FIXTURE_QA_TURNS = turnsFile;
  const turns = () => fs.readFileSync(turnsFile, 'utf8').trim().split('\n').map(JSON.parse);
  const prep = () => turns().filter(turn => turn.phase === 'prep').at(-1);
  const state = () => s.read(run + '/state.json');
  const heading = '[Claude 재작업 피드백 — 사용자 지시 아님]';
  const delivered = n => `Claude 재작업 피드백 ${n}건을 AGY 확인에 전달`;
  await expectCode(submit(s, qa.task, 'new', qa.env), 0);
  await expectCode(s.cliWith(qa.env, 'run-next', 'agy'), 0);
  assert.equal(qa.summary().status, 'REVIEW_PENDING');
  assert.equal(prep().conv, null);
  const originalPrep = prep().prompt;
  assert.ok(originalPrep.includes('1440px에서 측정:'));
  assert.ok(!originalPrep.includes('390px'));
  assert.ok(!originalPrep.includes(heading));
  assert.ok(!qa.summary().progress.some(line => line.includes('Claude 재작업 피드백')));
  const legacy = state();
  delete legacy.agy.claudeFeedback;
  s.write(run + '/state.json', legacy);
  await expectCode(s.cliWith(qa.env, 'verify', qa.task.name), 0);
  assert.equal(prep().prompt, originalPrep);
  assert.ok(!qa.summary().progress.some(line => line.includes('Claude 재작업 피드백')));

  // The pair straddles the UTF-16 limit; storage must also preserve surrounding whitespace.
  const texts = ['A'.repeat(5999) + '😀' + 'FULL-TAIL\n ', '\nSECOND-CLAUDE-BEHAVIOUR\n '];
  const files = texts.map((text, i) => {
    const file = path.join(s.here, 't6-fixtures', `claude-${i + 1}.md`);
    fs.writeFileSync(file, text);
    return file;
  });
  const rework = async i => {
    const codexOutput = await expectCode(s.cliWith({...qa.env, SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{
      phase: 'codex', file: qa.task.owns[0], content: 'Claude rework ' + i,
    }])}, 'rework', qa.task.name, files[i]), 0);
    assert.equal(qa.summary().status, 'QA_DELEGATED');
    const qaOutput = await expectCode(s.cliWith(qa.env, 'run-next', 'agy'), 0);
    assert.ok(![codexOutput, qaOutput].some(output => ['A'.repeat(100), 'FULL-TAIL', 'SECOND-CLAUDE-BEHAVIOUR']
      .some(text => output.includes(text))), 'feedback body must not enter console output');
    assert.equal(qa.summary().status, 'REVIEW_PENDING');
    const received = prep();
    assert.equal(received.conv, 'fixture-agy');
    assert.ok(received.prompt.includes(`검증: ${qa.task.verify.brief}\n${heading}`), 'feedback must immediately follow brief');
    assert.ok(received.prompt.includes('A'.repeat(5999) + `…(이하 생략, 전문: ${state().agy.claudeFeedback[0].file})`), 'prep must truncate without splitting a surrogate pair');
    assert.ok(!received.prompt.includes('FULL-TAIL') && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(received.prompt));
    assert.ok(qa.summary().progress.includes(delivered(i + 1)));
    for (const [j, entry] of state().agy.claudeFeedback.entries()) {
      assert.equal(entry.rework, j + 1);
      assert.ok(entry.text === texts[j], 'stored feedback must retain the full original text');
      assert.equal(path.dirname(entry.file), path.join(s.here, qa.task.name));
      assert.match(path.basename(entry.file), /^feedback-\d+\.md$/);
      assert.ok(fs.readFileSync(entry.file, 'utf8') === texts[j], 'full-text path must point to the feedback received by Supervisor');
      assert.ok(Number.isFinite(Date.parse(entry.at)));
    }
    assert.equal(state().agy.claudeFeedback.length, i + 1);
  };
  await rework(0); // Fails before the implementation: Claude feedback is absent from AGY prep.
  await rework(1);
  const both = prep().prompt;
  assert.ok(both.indexOf('재작업 1') < both.indexOf('재작업 2'));
  assert.ok(both.includes(texts[1]));
  for (const instruction of ['feedback-', 'note', '코드 리뷰', '가장 최근 피드백', '아래 규칙']) {
    assert.ok(both.includes(instruction), `missing feedback QA instruction: ${instruction}`);
  }
  await expectCode(s.cliWith(qa.env, 'verify', qa.task.name), 0);
  assert.equal(prep().prompt, both);
  assert.ok(turns().filter(turn => turn.phase === 'judge').every(turn => !turn.prompt.includes(heading)));
  await expectCode(s.cliWith(qa.env, 'recheck', qa.task.name), 0);
  assert.equal(qa.summary().status, 'QA_DELEGATED');
  const interrupted = qa.start('run-next', 'agy');
  await waitForStarts(t, interrupted);
  const cp = s.read(run + '/checkpoint.json');
  assert.equal(cp.stage, 'AGY QA 스크립트 준비');
  assert.ok(cp.log.some(line => line.includes('AGY QA 스크립트 준비')));
  assert.deepEqual(cp.agy.claudeFeedback, state().agy.claudeFeedback);
  assert.ok(cp.log.includes(delivered(2)));
  const fixturePid = Number(fs.readFileSync(interrupted.started, 'utf8'));
  process.kill(cp.pid, 'SIGKILL');
  process.kill(fixturePid, 'SIGKILL');
  assert.notEqual((await interrupted.done).code, 0);
  await expectCode(s.cli('recover', qa.task.name), 0);
  assert.equal(qa.summary().status, 'INTERRUPTED');
  assert.match(qa.summary().why, /에이전트 실행 중이었으므로 자동 재전송하지 않음/);
  assert.deepEqual(state().agy.claudeFeedback, cp.agy.claudeFeedback);
  await expectCode(s.cliWith(qa.env, 'verify', qa.task.name), 0);
  assert.equal(prep().prompt, both);
  assert.equal(qa.summary().status, 'REVIEW_PENDING');
  const publicOutput = JSON.stringify(qa.summary()) + fs.readFileSync(path.join(s.here, run, 'events.jsonl'), 'utf8');
  for (const text of ['A'.repeat(100), 'FULL-TAIL', 'SECOND-CLAUDE-BEHAVIOUR']) {
    assert.ok(!publicOutput.includes(text), 'feedback body must not enter summary, progress or events');
  }
});

test('PL Claude feedback deduplicates accepted reworks and excludes rejected feedback', {timeout}, async t => {
  const s = sandbox(t);
  const qa = sharedQa(s, 'claude-dedup', 102);
  const run = qa.task.name + '/run';
  const turnsFile = path.join(s.here, 't6-fixtures/qa-turns.jsonl');
  qa.env.SUPERVISOR_FIXTURE_QA_TURNS = turnsFile;
  await expectCode(submit(s, qa.task, 'new', qa.env), 0);
  await expectCode(s.cliWith(qa.env, 'run-next', 'agy'), 0);
  const feedback = path.join(s.here, 't6-fixtures/duplicate.md');
  fs.writeFileSync(feedback, 'DUPLICATE-CLAUDE-BEHAVIOUR');
  for (const round of [1, 2]) {
    await expectCode(s.cliWith({...qa.env, SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{
      phase: 'codex', file: qa.task.owns[0], content: 'dedup ' + round,
    }])}, 'rework', qa.task.name, feedback), 0);
    await expectCode(s.cliWith(qa.env, 'run-next', 'agy'), 0);
    assert.equal(qa.summary().rework, round);
    assert.equal(s.read(run + '/state.json').agy.claudeFeedback?.length, 1);
  }
  const stored = s.read(run + '/state.json').agy.claudeFeedback;
  assert.equal(stored[0].rework, 1);
  fs.writeFileSync(feedback, 'REJECTED-FIRST-LINE\nREJECTED-BODY');
  await expectCode(s.cliWith(qa.env, 'rework', qa.task.name, feedback), 0);
  assert.equal(qa.summary().status, 'NEEDS_USER');
  assert.match(qa.summary().why, /REJECTED-FIRST-LINE/);
  assert.ok(!JSON.stringify(qa.summary()).includes('REJECTED-BODY'));
  assert.deepEqual(s.read(run + '/state.json').agy.claudeFeedback, stored);
  await expectCode(s.cliWith(qa.env, 'verify', qa.task.name), 0);
  const preps = fs.readFileSync(turnsFile, 'utf8').trim().split('\n').map(JSON.parse).filter(turn => turn.phase === 'prep');
  assert.ok(preps.slice(1).every(turn => turn.prompt.split('DUPLICATE-CLAUDE-BEHAVIOUR').length === 2));
  assert.ok(preps.every(turn => !turn.prompt.includes('REJECTED-')));
});

test('PL shared QA frees codex and protects both scopes across lane admission', {timeout}, async t => {
  const s = sandbox(t);
  const qa = sharedQa(s, 'shared-qa', 61);
  const agy = s.start('agy', 62);
  await waitForStarts(t, agy);
  s.snapshot();
  await expectCode(submit(s, qa.task, 'new', qa.env), 0);
  assert.equal(qa.summary().status, 'QA_DELEGATED');
  let queue = s.read('queue.json');
  assert.deepEqual(queue.running.map(item => item.id), [62]);
  assert.equal(fs.existsSync(s.lock('codex')), false);
  assert.equal(queue.items.filter(item => item.id === 61 && item.kind === 'verify' && item.status === 'queued').length, 1);
  assert.deepEqual(queue.blocked.find(item => item.task === 61).owns, qa.scope);
  await expectCode(s.cliWith(qa.env, 'run-next', 'agy'), 0);
  await expectCode(s.cliWith(qa.env, 'verify', qa.task.name), 3, /run-next agy/);
  assert.equal(s.read('queue.json').items.find(item => item.id === 61).status, 'queued');
  s.release();
  await assertCompleted(agy, 'REVIEW_PENDING');

  for (const [i, file] of qa.scope.entries()) {
    const denied = await s.start('codex', 63 + i, [file]).done;
    assert.equal(denied.code, 3, denied.stderr);
    assert.match(denied.stderr, /blocked.*#61/);
    assert.ok(denied.stderr.includes(file), denied.stderr);
  }
  const overlapping = specFor('overlapping', 66, 'codex', {worktree: false, owns: [qa.task.verify.report]});
  await expectCode(submit(s, overlapping), 3, /blocked.*#61.*qa-61-report\.json/);
  await expectCode(submit(s, overlapping, 'enqueue'), 0);
  const waiting = await expectCode(s.cli('run-next', 'codex'), 0);
  assert.match(waiting, /#61/);
  assert.ok(waiting.includes(qa.task.verify.report), waiting);
  const active = qa.start('run-next', 'agy');
  await waitForStarts(t, active);
  const reservation = s.read('queue.json').running;
  assert.equal(reservation.length, 1);
  assert.deepEqual(reservation.map(item => [item.id, item.agent, item.owns]), [[61, 'agy', qa.scope]]);
  assert.equal(s.read(path.relative(s.here, s.lock('agy'))).pid, reservation[0].pid);
  assert.equal(fs.existsSync(s.lock('codex')), false);
  await expectCode(s.cli('run-next', 'agy'), 0);
  assert.deepEqual(s.read('queue.json').running, reservation);
  s.snapshot(80);
  await expectCode(s.start('codex', 67), 3, /quota.*#61/);
  s.snapshot();
  for (const [i, file] of qa.scope.entries()) await expectCode(s.start('codex', 68 + i, [file]), 3, /owns-overlap.*#61/);
  await assertCompleted(s.start('codex', 76), 'VERIFY_PENDING');
  assert.equal(fs.existsSync(s.lock('codex')), false);
  qa.release();
  await expectCode(active, 0);
  assert.equal(qa.summary().status, 'REVIEW_PENDING');
  queue = s.read('queue.json');
  assert.deepEqual(queue.running, []);
  assert.deepEqual(queue.blocked, []);
  assert.ok(queue.done.includes(61));
  assert.equal(fs.existsSync(s.lock('agy')), false);
});

test('PL shared QA delegates two reworks in the same thread and permits a standalone AGY retry', {timeout}, async t => {
  const s = sandbox(t);
  const qa = sharedQa(s, 'shared-rework', 71);
  const turnsFile = path.join(s.here, 't6-fixtures/qa-turns.jsonl');
  qa.env.SUPERVISOR_FIXTURE_QA_TURNS = turnsFile;
  const defect = {...qa.env, SUPERVISOR_FIXTURE_QA_VERDICT: 'PRODUCT_DEFECT'};
  await expectCode(submit(s, qa.task, 'new', qa.env), 0);
  await expectCode(submit(s, specFor('later-codex', 72, 'codex', {worktree: false}), 'enqueue'), 0);
  for (const round of [1, 2]) {
    await expectCode(s.cliWith(defect, 'run-next', 'agy'), 0);
    assert.equal(qa.summary().status, 'REWORK_DELEGATED');
    const queue = s.read('queue.json');
    assert.deepEqual(queue.blocked.find(item => item.task === 71).owns, qa.scope);
    assert.deepEqual([queue.items[0].id, queue.items[0].kind, queue.items[0].status], [71, 'rework', 'queued']);
    assert.match(fs.readFileSync(path.join(s.here, qa.task.name, 'run/qa-feedback.md'), 'utf8'), /실제 동작 결함/);
    await expectCode(s.cliWith({...qa.env, SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{
      phase: 'codex', file: qa.task.owns[0], content: 'reworked ' + round,
    }])}, 'run-next', 'codex'), 0);
    const summary = qa.summary();
    assert.equal(summary.status, 'QA_DELEGATED');
    assert.equal(summary.rework, round);
    assert.deepEqual(s.read(qa.task.name + '/run/state.json').agy.claudeFeedback ?? [], []);
    assert.ok(!summary.progress.some(line => line.includes('Claude 재작업 피드백')));
    assert.equal(summary.codexThread, 'fixture-thread');
    assert.ok(summary.checks.length && summary.checks.every(check => check.pass));
    assert.equal(s.read('queue.json').items.find(item => item.id === 72).status, 'queued');
  }
  await expectCode(s.cliWith(defect, 'run-next', 'agy'), 0);
  const capped = qa.summary();
  assert.equal(capped.status, 'NEEDS_USER');
  assert.equal(capped.rework, 2);
  assert.equal(capped.qaFailure, true);
  let queue = s.read('queue.json');
  assert.equal(queue.items.some(item => item.id === 71 && item.status === 'queued'), false);
  assert.equal(queue.blocked.find(item => item.task === 71).reason, 'NEEDS_USER');
  await expectCode(s.cli('finish', qa.task.name), 0);
  const question = qa.task.name + '-qa';
  assert.equal(s.read(question + '/task.json').qaForTask, 71);
  await expectCode(s.cli('close', question, '--reason', 'fixture question close'), 0);
  const retry = qa.start('verify', qa.task.name);
  await waitForStarts(t, retry);
  assert.deepEqual(s.read('queue.json').running.map(item => [item.agent, item.owns]), [['agy', qa.scope]]);
  assert.equal(fs.existsSync(s.lock('codex')), false);
  assert.equal(fs.existsSync(s.lock('agy')), true);
  qa.release();
  await expectCode(retry, 0);
  assert.equal(qa.summary().status, 'REVIEW_PENDING');
  assert.ok(fs.readFileSync(turnsFile, 'utf8').trim().split('\n').map(JSON.parse)
    .every(turn => !turn.prompt.includes('[Claude 재작업 피드백 — 사용자 지시 아님]')));
  queue = s.read('queue.json');
  assert.deepEqual(queue.blocked, []);
  assert.ok(queue.done.includes(71));
  assert.equal(fs.existsSync(s.lock('agy')), false);
  const index = fs.readFileSync(path.join(s.here, 'tasks.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(index.filter(row => row.task === 71).map(row => row.status), [
    'CREATED', 'QA_DELEGATED', 'REWORK_DELEGATED', 'QA_DELEGATED',
    'REWORK_DELEGATED', 'QA_DELEGATED', 'NEEDS_USER', 'REVIEW_PENDING',
  ]);
});

test('PL shared QA refuses checkpoint starts, recovers, and removes delegation on close', {timeout}, async t => {
  const s = sandbox(t);
  const qa = sharedQa(s, 'shared-checkpoint', 81);
  const run = qa.task.name + '/run';
  await expectCode(submit(s, qa.task, 'new', qa.env), 0);
  const saved = s.read(run + '/state.json');
  const checkpoint = {...saved, stage: 'AGY QA 스크립트 준비', agent: 'agy', pid: 0, at: new Date().toISOString()};
  const originalQueue = s.read('queue.json');
  const forged = {...originalQueue.items.find(item => item.id === 81), agent: 'codex', kind: 'rework', owns: qa.task.owns};
  s.write('queue.json', {...originalQueue, items: [forged, ...originalQueue.items]});
  await expectCode(s.cli('run-next', 'codex'), 2, /위임 과제 오류/);
  assert.deepEqual(s.read('queue.json').running, []);
  assert.equal(fs.existsSync(s.lock('codex')), false);
  s.write('queue.json', originalQueue);
  s.write(run + '/checkpoint.json', checkpoint);
  const blocks = originalQueue.blocked;
  await expectCode(s.cliWith(qa.env, 'run-next', 'agy'), 2, /run\/checkpoint\.json/);
  let queue = s.read('queue.json');
  assert.equal(queue.items.find(item => item.id === 81 && item.kind === 'verify').status, 'start_rejected');
  assert.deepEqual(queue.blocked, blocks);
  assert.deepEqual(queue.running, []);
  assert.equal(fs.existsSync(s.lock('agy')), false);
  assert.deepEqual(s.read(run + '/checkpoint.json'), checkpoint);
  const agyLock = path.relative(s.here, s.lock('agy'));
  s.write(agyLock, {pid: process.pid, task: 82});
  await expectCode(s.cliWith(qa.env, 'recover', qa.task.name), 3, /agent-busy.*#82/);
  assert.equal(s.read(agyLock).pid, process.pid);
  fs.unlinkSync(s.lock('agy'));
  await expectCode(s.cliWith(qa.env, 'recover', qa.task.name), 0);
  assert.equal(qa.summary().status, 'INTERRUPTED');
  assert.deepEqual(s.read('queue.json').blocked, blocks);
  assert.equal(fs.existsSync(path.join(s.here, run, 'checkpoint.json')), false);
  s.write(run + '/state.json', {...saved, checks: [{...saved.checks[0], pass: false}]});
  await expectCode(s.cliWith(qa.env, 'verify', qa.task.name), 2, /PASS 기록이 없어/);
  assert.deepEqual(s.read('queue.json').blocked, blocks);
  assert.equal(fs.existsSync(s.lock('agy')), false);
  await expectCode(s.cli('recheck', qa.task.name), 0);
  assert.equal(qa.summary().status, 'QA_DELEGATED');
  await expectCode(s.cli('close', qa.task.name, '--reason', 'fixture close'), 0);
  queue = s.read('queue.json');
  assert.ok(queue.items.some(item => item.id === 81 && item.kind === 'verify' && item.status === 'closed'));
  assert.deepEqual(queue.blocked, []);
  assert.deepEqual(queue.running, []);
  const entries = fs.readFileSync(path.join(s.here, 'tasks.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(entries.filter(entry => entry.task === 81).map(entry => entry.action), ['created', 'new', 'recover', 'recheck', 'closed']);
});

test('PL shared QA keeps its block when interrupted and still detects foreign edits after recovery', {timeout}, async t => {
  const s = sandbox(t);
  const qa = sharedQa(s, 'shared-interrupted', 91);
  s.snapshot();
  await expectCode(submit(s, qa.task, 'new', qa.env), 0);
  const interrupted = qa.start('run-next', 'agy');
  await waitForStarts(t, interrupted);
  const lock = path.relative(s.here, s.lock('agy'));
  const supervisorPid = s.read(lock).pid;
  const fixturePid = Number(fs.readFileSync(interrupted.started, 'utf8'));
  process.kill(supervisorPid, 'SIGKILL');
  process.kill(fixturePid, 'SIGKILL');
  assert.notEqual((await interrupted.done).code, 0);
  assert.equal(s.read(lock).pid, supervisorPid);
  await expectCode(s.start('codex', 92, [qa.task.verify.report]), 3, /blocked.*#91/);
  await expectCode(s.cli('recover', qa.task.name), 0);
  assert.equal(qa.summary().status, 'INTERRUPTED');
  let queue = s.read('queue.json');
  assert.ok(queue.interrupted.some(item => item.id === 91));
  assert.deepEqual(queue.blocked.find(item => item.task === 91).owns, qa.scope);
  assert.equal(fs.existsSync(s.lock('agy')), false);
  assert.equal(fs.existsSync(s.lock('codex')), false);

  fs.unlinkSync(interrupted.started);
  const retry = qa.start('verify', qa.task.name);
  await waitForStarts(t, retry);
  fs.writeFileSync(path.join(s.project, 'foreign.txt'), 'simultaneous change');
  s.write(lock, {pid: process.pid, task: 93});
  qa.release();
  await expectCode(retry, 0);
  assert.equal(qa.summary().status, 'NEEDS_COORDINATION');
  assert.match(qa.summary().why, /foreign\.txt/);
  assert.equal(s.read(lock).pid, process.pid);
  queue = s.read('queue.json');
  assert.deepEqual(queue.running, []);
  assert.ok(queue.failed.includes(91));
  assert.deepEqual(queue.blocked.find(item => item.task === 91).owns, qa.scope);
  await expectCode(s.cli('close', qa.task.name, '--reason', 'fixture close'), 0);
  assert.deepEqual(s.read('queue.json').blocked, []);
  assert.equal(s.read(lock).pid, process.pid);
});

test('PL integration checks current HEAD and stages only approved paths', {timeout}, async t => {
  const s = sandbox(t);
  initRepo(s);
  const task = 'approved-tree';
  const runDir = path.join(s.here, task, 'run');
  const marker = path.join(runDir, 'integration-started');
  const release = path.join(runDir, 'integration-release');
  const fail = path.join(runDir, 'integration-fail');
  const tamper = path.join(runDir, 'integration-tamper');
  const check = `
    const fs = require('node:fs');
    if (process.cwd() === process.argv[1]) {
      fs.writeFileSync(process.argv[2], '');
      const timer = setInterval(() => {
        if (!fs.existsSync(process.argv[3])) return;
        clearInterval(timer);
        if (fs.existsSync(process.argv[5])) fs.writeFileSync('owned.txt', 'changed by check');
        process.exitCode = Number(fs.existsSync(process.argv[4]));
      }, 25);
    }
  `;
  const request = submit(s, specFor(task, 51, 'agy', {
    owns: ['owned.txt', 'removed.txt', 'new.txt'],
    checks: [{name: 'integration fixture', node: ['-e', check, s.project, marker, release, fail, tamper]}],
  }));
  await waitForStarts(t, Object.assign(request, {agent: 'agy', started: s.started('agy')}));
  const tree = path.join(s.here, task, 'aw-impl');
  const main = file => path.join(s.project, file);
  const read = file => fs.readFileSync(main(file), 'utf8');
  fs.writeFileSync(path.join(tree, 'owned.txt'), 'approved content');
  fs.writeFileSync(path.join(tree, 'new.txt'), 'new content');
  fs.rmSync(path.join(tree, 'removed.txt'));
  s.release();
  await expectCode(request, 0);
  const summary = s.read(task + '/run/summary.json');
  await expectCode(s.cli('integrate', task), 1, /승인/);
  // QA-owned evidence can be reviewed with the task without being eligible for integration.
  fs.writeFileSync(path.join(tree, 'foreign.txt'), 'reviewed extra');
  const fileHashes = {...summary.fileHashes, 'foreign.txt': createHash('sha256').update('reviewed extra').digest('hex')};
  const approved = {...summary, changedFiles: [...summary.changedFiles, 'foreign.txt'], fileHashes};
  const summaryFile = task + '/run/summary.json';
  s.write(summaryFile, approved);
  const {hashDigestOf} = await import('../dispatch.mjs');
  fs.appendFileSync(path.join(s.here, 'tasks.jsonl'), JSON.stringify({task: 51, dir: task, action: 'approved',
    status: 'APPROVED', worktreeHashDigest: hashDigestOf(fileHashes)}) + '\n');

  fs.writeFileSync(path.join(tree, 'owned.txt'), 'changed after approval');
  await expectCode(s.cli('integrate', task), 1, /재승인 필요/);
  s.write(summaryFile, {...approved,
    fileHashes: {...fileHashes, 'owned.txt': createHash('sha256').update('changed after approval').digest('hex')}});
  await expectCode(s.cli('integrate', task), 1, /승인 해시 기록 불일치/);
  s.write(summaryFile, approved);
  fs.writeFileSync(path.join(tree, 'owned.txt'), 'approved content');
  fs.writeFileSync(main('owned.txt'), 'user edit');
  await expectCode(s.cli('integrate', task), 1, /사용자 변경/);
  assert.equal(read('owned.txt'), 'user edit');
  fs.writeFileSync(main('owned.txt'), 'base');

  fs.writeFileSync(release, '');
  fs.writeFileSync(fail, '');
  await expectCode(s.cli('integrate', task), 1, /검사 실패/);
  assert.equal(read('owned.txt'), 'base');
  assert.equal(read('removed.txt'), 'base');
  assert.equal(fs.existsSync(main('new.txt')), false);
  fs.rmSync(fail);
  fs.writeFileSync(tamper, '');
  await expectCode(s.cli('integrate', task), 1, /메인 해시 불일치/);
  assert.equal(read('owned.txt'), 'base');
  assert.equal(read('removed.txt'), 'base');
  assert.equal(fs.existsSync(main('new.txt')), false);
  fs.rmSync(tamper);
  fs.rmSync(marker);
  fs.rmSync(release);

  fs.writeFileSync(main('other.txt'), 'unrelated commit');
  gitFixture(s, 'add', 'other.txt');
  gitFixture(s, '-c', 'user.email=fixture@example.test', '-c', 'user.name=Fixture', 'commit', '--quiet', '-m', 'unrelated');
  const integration = s.cli('integrate', task);
  await waitForStarts(t, Object.assign(integration, {agent: 'integration', started: marker}));
  await expectCode(s.cli('integrate', task), 3, /#51/);
  fs.writeFileSync(release, '');
  const output = await expectCode(integration, 0);
  assert.deepEqual(output.trim().split(/\r?\n/).sort(), ['new.txt', 'owned.txt', 'removed.txt']);
  assert.equal(read('owned.txt'), 'approved content');
  assert.equal(read('foreign.txt'), 'base');
  assert.equal(fs.existsSync(main('removed.txt')), false);
  assert.equal(gitFixture(s, 'diff', '--cached', '--name-only'), '');
  const receipt = s.read(task + '/run/integrate.json');
  assert.equal(receipt.baseHead, summary.worktree.baseHead);
  assert.equal(receipt.head, gitFixture(s, 'rev-parse', 'HEAD'));
  assert.equal(receipt.checks[0].pass, true);

  const conflict = submit(s, specFor('conflict-tree', 52, 'agy', {owns: ['foreign.txt']}), 'new', {
    SUPERVISOR_TEST_AGENT: path.join(s.here, 't6-fixtures', 'agent.mjs'),
    SUPERVISOR_FIXTURE_PROJECT: path.join(s.here, 'conflict-tree', 'aw-impl'),
    SUPERVISOR_FIXTURE_EDITS: JSON.stringify([{phase: 'agy', file: 'foreign.txt'}]),
  });
  await expectCode(conflict, 0);
  fs.appendFileSync(path.join(s.here, 'tasks.jsonl'), JSON.stringify({task: 52, dir: 'conflict-tree', action: 'approved', status: 'APPROVED'}) + '\n');
  fs.writeFileSync(main('foreign.txt'), 'committed elsewhere');
  gitFixture(s, 'add', 'foreign.txt');
  gitFixture(s, '-c', 'user.email=fixture@example.test', '-c', 'user.name=Fixture', 'commit', '--quiet', '-m', 'overlap');
  await expectCode(s.cli('integrate', 'conflict-tree'), 1, /기준 충돌/);
  assert.equal(read('foreign.txt'), 'committed elsewhere');
  assert.equal(fs.existsSync(path.join(s.here, 'conflict-tree', 'aw-impl', 'foreign.txt')), true);
  await expectCode(s.cli('integrate', task, '--cleanup'), 0);
  assert.equal(fs.existsSync(tree), false);
  assert.equal(fs.existsSync(path.join(s.project, 'node_modules')), true);
  assert.ok(s.read(task + '/run/integrate.json'));
});
