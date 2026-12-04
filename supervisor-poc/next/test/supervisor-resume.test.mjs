import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';

const next = fileURLToPath(new URL('../', import.meta.url));
const passed = [{name: 'tests', pass: true, count: 10}, {name: 'build', pass: true, count: null}];

function sandbox(t, checks = passed.map(({name}) => ({name}))) {
  const project = fs.mkdtempSync(path.join(next, 't6-fixtures', 'tmp-resume-'));
  t.after(() => fs.rmSync(project, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const here = path.join(project, 'supervisor-poc', 'next');
  const taskFile = path.join(here, 'fixture', 'task.json');
  const runDir = path.join(path.dirname(taskFile), 'run');
  const agent = path.join(here, 't6-fixtures', 'agent.mjs');
  const home = path.join(project, 'home');
  fs.mkdirSync(runDir, {recursive: true});
  fs.mkdirSync(path.dirname(agent));
  fs.mkdirSync(path.join(project, 'shared'));
  fs.mkdirSync(path.join(home, 'appdata'), {recursive: true});
  fs.copyFileSync(path.join(next, '../../shared/model-settings.mjs'), path.join(project, 'shared/model-settings.mjs'));
  for (const file of ['queue.mjs', 'supervisor.mjs', 'qa-report.mjs', 'qa-static-check.mjs', 'check-output.mjs', 'codex-report.mjs', 'review-brief.mjs', 't6-fixtures/agent.mjs']) {
    fs.copyFileSync(path.join(next, file), path.join(here, file));
  }
  fs.writeFileSync(taskFile, JSON.stringify({
    id: 991232, title: 'resume fixture', project: '../../..', prompt: 'Resume fixture.', agent: 'codex', owns: [], checks,
    verify: {script: 'scripts/verify-fixture.mjs', run: ['scripts/verify-fixture.mjs'],
      report: 'artifacts/qa-991232-fixture.json', brief: 'Verify with a fake agent.'},
  }));
  const supervisor = [path.join(here, 'supervisor.mjs'), taskFile];
  const options = {
    cwd: project, encoding: 'utf8', timeout: 20000, windowsHide: true,
    env: {...process.env, APPDATA: path.join(home, 'appdata'), USERPROFILE: home, HOME: home,
      SUPERVISOR_TEST_AGENT: agent, SUPERVISOR_FIXTURE_PROJECT: project, SUPERVISOR_FIXTURE_EDITS: '[]',
      SUPERVISOR_FIXTURE_QA_VERDICT: 'PASS', SUPERVISOR_FIXTURE_QA_REPORT: JSON.stringify({
        report: {items: [{id: 'fixture', expected: 1, measured: 1, pass: true, evidence: ['artifacts/qa-991232-proof.txt']}]},
      })},
  };
  const run = (...args) => {
    const result = spawnSync(process.execPath, [...supervisor, ...args], options);
    assert.ifError(result.error);
    return result;
  };
  return {
    run, runDir, agent,
    start: preload => spawn(process.execPath, ['--import', pathToFileURL(preload).href, ...supervisor], {
      ...options, stdio: 'ignore', killSignal: 'SIGKILL',
    }),
    write: (file, value) => fs.writeFileSync(path.join(runDir, file), JSON.stringify(value)),
    read: file => fs.readFileSync(path.join(runDir, file), 'utf8'),
    agentCalled: () => fs.existsSync(path.join(project, 'artifacts', 'qa-fixture-turns.jsonl')),
  };
}

const state = {before: [], cfgBefore: [null, null, null, null], baseCount: 10, tid: null, rework: 0};

for (const [label, checks, reason] of [
  ['failed check', [passed[0], {...passed[1], pass: false}], '실패·미실행: build'],
  ['missing record', null, '기록 없음'],
  ['incomplete record', [passed[0]], '실패·미실행: build'],
  ['decreased test count', [{...passed[0], count: 9}, passed[1]], '테스트 개수 감소 10→9'],
]) {
  test(`--verify rejects ${label} without changing run records or calling AGY`, t => {
    const s = sandbox(t);
    s.write('state.json', {...state, checks});
    s.write('summary.json', {status: 'INTERRUPTED'});
    s.write('events.jsonl', {event: 'task_interrupted'});
    const files = ['state.json', 'summary.json', 'events.jsonl'];
    const before = files.map(s.read);
    const result = s.run('--verify');
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.equal(result.stderr.trim(), `검사 전체 PASS 기록이 없어 --verify를 거부합니다(${reason}). dispatch recheck <과제 폴더>로 검사부터 다시 실행하세요.`);
    assert.equal(s.agentCalled(), false);
    assert.ok(!fs.readdirSync(s.runDir).some(file => /^agy-.*\.json$/.test(file)));
    assert.deepEqual(files.map(s.read), before);
  });
}

for (const [label, checks, flag] of [
  ['complete checks', passed, '--verify'],
  ['no saved checks', undefined, '--recheck'],
]) {
  test(`--recover with ${label} restores checks and recommends ${flag}`, t => {
    const s = sandbox(t);
    s.write('checkpoint.json', {...state, stage: '검사 실행', pid: 0, at: '2026-11-23T00:00:00Z', checks});
    const result = s.run('--recover');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(JSON.parse(s.read('state.json')).checks, checks ?? null);
    assert.ok(JSON.parse(s.read('summary.json')).why.includes(flag));
  });
}

for (const [label, checks] of [['complete PASS record', passed], ['empty check list', []]]) {
  test(`--verify proceeds to AGY with a ${label}`, t => {
    const s = sandbox(t, checks.map(({name}) => ({name})));
    s.write('state.json', {...state, checks});
    const result = s.run('--verify');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stderr, /검사 전체 PASS 기록이 없어/);
    assert.equal(s.agentCalled(), true);
    assert.equal(JSON.parse(s.read('summary.json')).status, 'REVIEW_PENDING');
  });
}

for (const [label, index, advice, verifyStatus] of [
  ['last check', 2, '--verify', 0],
  ['first check', 1, '--recheck', 2],
]) {
  test(`interruption after the ${label} PASS preserves its checkpoint and recommends ${advice}`, async t => {
    const s = sandbox(t, [
      {name: 'tests', node: ['-e', 'console.log("# pass 10")'], countTests: true},
      {name: 'build', node: ['-e', 'console.log("build ok")']},
    ]);
    const preload = path.join(s.runDir, 'pause.mjs');
    const paused = path.join(s.runDir, 'paused');
    fs.writeFileSync(preload, `import fs from 'node:fs';
const append = fs.appendFileSync;
fs.appendFileSync = (file, data, ...options) => {
  append(file, data, ...options);
  if (file !== ${JSON.stringify(path.join(s.runDir, 'events.jsonl'))}) return;
  const row = JSON.parse(data);
  if (row.event === 'check_finished' && !row.baseline && row.index === ${index} && row.state === 'PASS') {
    fs.writeFileSync(${JSON.stringify(paused)}, '');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
};`);
    const child = s.start(preload);
    const closed = once(child, 'close');
    const events = () => s.read('events.jsonl').trimEnd().split('\n').map(line => JSON.parse(line));
    try {
      while (!fs.existsSync(paused) && child.exitCode === null && child.signalCode === null) await delay(20);
      assert.ok(fs.existsSync(paused), 'Supervisor exited before the expected check_finished PASS');
      assert.equal(events().at(-1).event, 'check_finished');
      assert.equal(s.agentCalled(), false);
      const {stage, checks} = JSON.parse(s.read('checkpoint.json'));
      assert.equal(stage, '검사 실행');
      assert.deepEqual(checks?.map(({name, pass, count}) => ({name, pass, count})), passed.slice(0, index));
    } finally {
      child.kill('SIGKILL');
      await closed;
    }

    const recover = s.run('--recover');
    assert.equal(recover.status, 0, recover.stdout + recover.stderr);
    assert.ok(JSON.parse(s.read('summary.json')).why.includes(advice));
    const beforeVerify = events().length;
    const verify = s.run('--verify');
    assert.equal(verify.status, verifyStatus, verify.stdout + verify.stderr);
    if (verifyStatus === 0) {
      assert.doesNotMatch(verify.stderr, /검사 전체 PASS 기록이 없어/);
      assert.equal(s.agentCalled(), true);
      assert.equal(JSON.parse(s.read('summary.json')).status, 'REVIEW_PENDING');
    } else {
      assert.match(verify.stderr, /--verify를 거부합니다\(실패·미실행: build\)/);
      assert.equal(s.agentCalled(), false);
    }
    assert.ok(!events().slice(beforeVerify).some(({event, agent}) =>
      event === 'check_started' || (event === 'agent_started' && agent === 'codex')));
  });
}

function captureCheckpoint(file) {
  return `{
    const runDir = process.env.SUPERVISOR_FIXTURE_PROJECT + '/supervisor-poc/next/fixture/run/';
    fs.copyFileSync(runDir + 'checkpoint.json', runDir + ${JSON.stringify(file)});
  }`;
}

for (const pass of [false, true]) {
  test(`rework without changes keeps only earlier failed checks as diagnostics (previous pass=${pass})`, t => {
    const s = sandbox(t);
    const checks = [{...passed[0], pass, outputTail: 'previous test output'}, passed[1]];
    s.write('state.json', {...state, tid: 'fixture-thread', checks});
    s.write('codex-1.ndjson', {});
    s.write('feedback.json', 'Rework fixture');
    for (let round = 0; round < 2; round++) {
      const result = s.run('--rework', path.join(s.runDir, 'feedback.json'));
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const summary = JSON.parse(s.read('summary.json'));
      assert.equal(summary.why, '재작업에서 파일 수정 없음(권한 확인 필요)');
      assert.deepEqual(summary.checks, pass ? null : checks);
      assert.equal(JSON.parse(s.read('state.json')).checks, null);
    }
  });
}

for (const flag of ['--rework', '--recheck']) {
  test(`${flag} clears earlier PASS records in in-progress checkpoints`, t => {
    const checkCode = `const fs = require('node:fs'); ${captureCheckpoint('check-probe.json')}`;
    const s = sandbox(t, [{name: 'tests', node: ['-e', checkCode]}]);
    s.write('state.json', {...state, tid: 'fixture-thread', checks: [passed[0]]});
    const args = [flag];
    const expected = [[flag === '--rework' ? '검사 실행' : '재검사', null]];
    const probes = ['check-probe.json'];
    if (flag === '--rework') {
      s.write('feedback.json', 'Rework fixture');
      args.push(path.join(s.runDir, 'feedback.json'));
      fs.appendFileSync(s.agent, `\nif (agent === 'codex') ${captureCheckpoint('codex-probe.json')}\n`);
      probes.unshift('codex-probe.json');
      expected.unshift(['Codex 실행', null]);
    }
    const result = s.run(...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(probes.map(file => {
      const {stage, checks} = JSON.parse(s.read(file));
      return [stage, checks];
    }), expected);
    assert.equal(JSON.parse(s.read('summary.json')).status, 'QA_DELEGATED');
    assert.equal(s.agentCalled(), false);
    // Direct --verify requires dequeuing the automatically scheduled AGY turn.
    const queueFile = path.resolve(s.runDir, '../../queue.json');
    const queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    queue.items = queue.items.filter(item => !(item.id === 991232 && item.kind === 'verify' && item.status === 'queued'));
    fs.writeFileSync(queueFile, JSON.stringify(queue));
    const verify = s.run('--verify');
    assert.equal(verify.status, 0, verify.stdout + verify.stderr);
    assert.equal(s.agentCalled(), true);
    assert.equal(JSON.parse(s.read('summary.json')).status, 'REVIEW_PENDING');
  });
}
