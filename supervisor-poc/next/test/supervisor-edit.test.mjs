import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import * as dispatch from '../dispatch.mjs';
import {appServer, runCli} from './approval-fixture.mjs';
const {validate} = dispatch;

const next = fileURLToPath(new URL('../', import.meta.url));
const fixtures = path.join(next, 't6-fixtures');
const norm = file => file.split(path.sep).join('/');
const spec = extra => ({name: 'r1-fixture-validation', id: 991231, title: 'fixture', agent: 'agy',
  prompt: 'RISK: low — test fixture\nFixture prompt long enough for validation.', owns: ['supervisor-poc/next/x'], checks: [], ...extra});

test('validation requires a first-line RISK and reason; taskRisk reads only that line', () => {
  for (const prompt of ['Fixture prompt long enough for validation.', '\nRISK: low — reason', 'RISK: low', 'RISK: low — ']) {
    assert.ok(validate(spec({owns: ['safe.txt'], prompt})).includes('prompt: 첫 줄에 RISK: low|mid|high — 이유 필수'));
  }
  for (const risk of ['low', 'mid', 'high']) {
    const prompt = `RISK: ${risk} — fixture reason\nbody`;
    assert.deepEqual(validate(spec({owns: ['safe.txt'], prompt})), []);
    assert.equal(dispatch.taskRisk({prompt}), risk);
  }
  for (const prompt of [undefined, 'body\nRISK: high — reason', 'RISK: lower — reason', ' RISK: low — reason']) assert.equal(dispatch.taskRisk({prompt}), null);
});

test('validate requires a boolean opt-in and confines the exception to next/', () => {
  assert.ok(validate(spec()).some(e => e.startsWith('owns:')));
  assert.ok(validate(spec({allowSupervisorEdit: false})).some(e => e.startsWith('owns:')));
  assert.deepEqual(validate(spec({allowSupervisorEdit: true})), []);
  for (const value of ['true', 1, null, {}, []]) {
    assert.ok(validate(spec({owns: ['safe.txt'], allowSupervisorEdit: value})).some(e => e.startsWith('allowSupervisorEdit:')), JSON.stringify(value));
  }
  for (const file of ['supervisor-poc/dispatch.mjs', 'supervisor-poc/live1/x', 'supervisor-poc',
    'supervisor-poc/nextdoor/x', 'supervisor-poc/next/../dispatch.mjs',
    'research/x', 'data/x', 'node_modules/x', 'release/x', 'dist/x', '.git/x']) {
    assert.ok(validate(spec({allowSupervisorEdit: true, owns: [file]})).some(e => e.startsWith('owns:')), file);
  }
});

function sandbox(t) {
  const project = fs.mkdtempSync(path.join(fixtures, 'tmp-'));
  t.after(() => fs.rmSync(project, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const here = path.join(project, 'supervisor-poc', 'next');
  fs.mkdirSync(here, {recursive: true});
  fs.mkdirSync(path.join(project, 'shared'));
  fs.copyFileSync(path.join(next, '../../shared/model-settings.mjs'), path.join(project, 'shared/model-settings.mjs'));
  for (const file of ['queue.mjs', 'dispatch.mjs', 'supervisor.mjs', 'qa-report.mjs', 'qa-static-check.mjs', 'check-output.mjs', 'codex-report.mjs', 'review-brief.mjs']) fs.copyFileSync(path.join(next, file), path.join(here, file));
  fs.mkdirSync(path.join(here, 't6-fixtures'));
  fs.copyFileSync(path.join(fixtures, 'agent.mjs'), path.join(here, 't6-fixtures', 'agent.mjs'));
  const write = (file, value) => {
    const target = path.join(project, file);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const run = (file, args, env = {}) => {
    if (file === 'supervisor.mjs' && args[1]?.startsWith('--')) {
      // Exercise manual resume flags without a queued fixture delegation reserving the task.
      const queueFile = path.join(here, 'queue.json');
      if (fs.existsSync(queueFile)) {
        const queue = JSON.parse(fs.readFileSync(queueFile));
        const task = JSON.parse(fs.readFileSync(args[0]));
        queue.items = queue.items.filter(item => !(item.id === task.id && item.status === 'queued'));
        fs.writeFileSync(queueFile, JSON.stringify(queue));
      }
    }
    const result = spawnSync(process.execPath, [path.join(here, file), ...args], {
      cwd: project, encoding: 'utf8', timeout: 20000,
      env: {...process.env, APPDATA: path.join(project, 'appdata'), SUPERVISOR_TEST_AGENT: path.join(here, 't6-fixtures', 'agent.mjs'),
        SUPERVISOR_FIXTURE_PROJECT: project, SUPERVISOR_FIXTURE_EDITS: '[]', ...env}, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result;
  };
  return {project, here, write, run};
}

for (const flagged of [true, false]) test(`index marks every action only for a flagged task (${flagged})`, async t => {
  const s = sandbox(t);
  // Isolate dispatch indexing from agent execution; all dispatch commands execute the next copy.
  fs.writeFileSync(path.join(s.here, 'supervisor.mjs'), `
    import fs from 'node:fs'; import path from 'node:path';
    import {recordRun} from './dispatch.mjs';
    const file = process.argv[2], task = JSON.parse(fs.readFileSync(file));
    const run = path.join(path.dirname(file), 'run'); fs.mkdirSync(run, {recursive: true});
    const summary = {task: task.id, status: 'REVIEW_PENDING', fileHashes: {},
      project: path.resolve(path.dirname(file), task.project)};
    fs.writeFileSync(path.join(run, 'summary.json'), JSON.stringify(summary));
    recordRun(path.dirname(file), process.argv[5], summary);
  `);
  s.write('spec.json', spec({name: 'index-task', ...(flagged ? {allowSupervisorEdit: true} : {owns: ['safe.txt']})}));
  s.write('feedback.md', 'fixture feedback');
  s.run('dispatch.mjs', ['new', path.join(s.project, 'spec.json')]);
  const summary = JSON.parse(fs.readFileSync(path.join(s.here, 'index-task/run/summary.json')));
  assert.equal(summary.project, s.project, 'new tasks resolve the project root from next/');
  for (const action of ['rework', 'verify', 'recheck', 'recover']) {
    s.run('dispatch.mjs', [action, 'index-task', ...(action === 'rework' ? [path.join(s.project, 'feedback.md')] : [])]);
  }
  let approvals = 0;
  await appServer(t, s.project, (_req, res) => res.end(JSON.stringify({ok: true, nonce: String(++approvals).padStart(32, '0')})));
  const approval = await runCli(s.here, ['approve', 'index-task']);
  assert.equal(approval.status, 0, approval.stderr);
  const entries = fs.readFileSync(path.join(s.here, 'tasks.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(entries.map(e => e.action), ['created', 'new', 'rework', 'verify', 'recheck', 'recover', 'approved']);
  for (const entry of entries) {
    assert.equal(entry.exception, flagged ? 'supervisor-edit' : undefined, entry.action);
    assert.equal(Object.hasOwn(entry, 'exception'), flagged);
  }
  // Non-new commands must consult task.json on each invocation.
  const taskFile = path.join(s.here, 'index-task/task.json');
  const task = JSON.parse(fs.readFileSync(taskFile));
  task.allowSupervisorEdit = !flagged;
  fs.writeFileSync(taskFile, JSON.stringify(task));
  const nextApproval = await runCli(s.here, ['approve', 'index-task']);
  assert.equal(nextApproval.status, 0, nextApproval.stderr);
  const last = JSON.parse(fs.readFileSync(path.join(s.here, 'tasks.jsonl'), 'utf8').trim().split('\n').at(-1));
  assert.equal(last.exception, flagged ? undefined : 'supervisor-edit');
});

function agentRun(t, {flagged = false, agent = 'codex', verify = false, edits = [], initial = {}, qa = {report: {items: [{id: 'fixture-check', expected: 1, measured: 1, pass: true, evidence: ['artifacts/qa-991232-proof.txt']}]}}} = {}) {
  const s = sandbox(t);
  for (const [file, value] of Object.entries(initial)) s.write(file, value);
  const task = {id: 991232, title: 'fixture', project: '../../..', prompt: 'RISK: low — test fixture\nFixture agent does no real model calls.',
    agent, owns: ['owned.txt', 'supervisor-poc/next/owned.mjs'], checks: [],
    ...(flagged ? {allowSupervisorEdit: true} : {}),
    ...(verify ? {verify: {script: 'scripts/verify-fixture.mjs', report: 'artifacts/qa-991232-fixture.json',
      brief: 'Fixture verification without model calls.', run: ['scripts/verify-fixture.mjs']}} : {})};
  if (verify) s.write('scripts/verify-fixture.mjs', '// fixture QA\n');
  s.write('supervisor-poc/next/task-fixture/task.json', task);
  const taskFile = path.join(s.here, 'task-fixture/task.json');
  const env = {SUPERVISOR_FIXTURE_EDITS: JSON.stringify(edits), ...(verify ? {SUPERVISOR_FIXTURE_QA_REPORT: JSON.stringify(qa)} : {})};
  s.run('supervisor.mjs', [taskFile], env);
  const runDir = path.join(s.here, 'task-fixture/run');
  if (agent === 'codex' && verify) {
    const first = JSON.parse(fs.readFileSync(path.join(runDir, 'summary.json')));
    assert.equal(first.status, 'QA_DELEGATED', first.why);
    s.run('supervisor.mjs', [taskFile, '--verify'], env);
  }
  return {...s, runDir, summary: JSON.parse(fs.readFileSync(path.join(runDir, 'summary.json')))};
}

for (const change of ['owned', 'deletion', 'none', 'HANDOFF.md', 'TEST_RESULTS.md', 'docs/DEV_REQUEST-rework.md']) {
  test(`rework uses snapshot changes without file_change events: ${change}`, t => {
    const s = sandbox(t);
    fs.copyFileSync(path.join(fixtures, 'check.mjs'), path.join(s.here, 't6-fixtures/check.mjs'));
    const ownedFile = 'src/nested/owned.txt';
    s.write(ownedFile, 'before');
    const docs = ['HANDOFF.md', 'TEST_RESULTS.md', 'docs/DEV_REQUEST-rework.md'];
    const taskDir = path.join(s.here, 'rework-fixture');
    s.write('supervisor-poc/next/rework-fixture/task.json', {
      id: 991233, title: 'snapshot rework', agent: 'codex', project: '../../..',
      prompt: 'RISK: low — test fixture\nNo real model calls.', owns: ['src/', ...docs],
      checks: [{name: 'file state', node: ['supervisor-poc/next/t6-fixtures/check.mjs',
        change === 'deletion' ? 'missing' : 'contains', ownedFile, 'fixed'], timeoutSec: 5}],
    });
    const runDir = path.join(taskDir, 'run');
    const summary = () => JSON.parse(fs.readFileSync(path.join(runDir, 'summary.json')));
    const events = () => fs.readFileSync(path.join(runDir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    s.run('supervisor.mjs', [path.join(taskDir, 'task.json')]);
    assert.equal(summary().checks[0].pass, false);
    assert.equal(summary().why, '재작업에서 파일 수정 없음(권한 확인 필요)');
    const previousEvents = events().length;
    s.write('feedback.md', 'spec-gap — detect shell edits from the snapshot');
    const edits = change === 'none' ? [] : [{phase: 'codex',
      file: ['owned', 'deletion'].includes(change) ? ownedFile : change,
      ...(change === 'deletion' ? {remove: true} : {content: 'fixed contents'})}];
    s.run('dispatch.mjs', ['rework', 'rework-fixture', path.join(s.project, 'feedback.md')], {
      SUPERVISOR_FIXTURE_EDITS: JSON.stringify(edits),
    });
    const result = summary();
    const newChecks = events().slice(previousEvents).filter(e => e.event === 'check_started');
    assert.deepEqual(result.codexReportedFiles, [], 'fixture never reports file_change');
    if (change === 'owned' || change === 'deletion') {
      assert.equal(result.status, 'VERIFY_PENDING', result.why);
      assert.equal(result.checks[0].pass, true, 'replace the previous FAIL check');
      assert.equal(newChecks.length, 1, 'checks run again for the rework turn');
      assert.equal(newChecks[0].baseline, false);
      assert.ok(result.changedFiles.map(norm).includes(ownedFile + (change === 'deletion' ? ' (삭제)' : '')));
    } else {
      assert.equal(result.status, 'FAIL');
      assert.equal(result.why, '재작업에서 파일 수정 없음(권한 확인 필요)');
      assert.equal(newChecks.length, 0);
      assert.equal(result.checks[0].pass, false);
    }
  });
}

test('fake agent summary records sha256 and null for deletions on every completion path', t => {
  const s = agentRun(t, {flagged: true, verify: true, initial: {'owned.txt': 'before', 'supervisor-poc/next/owned.mjs': 'remove'}, edits: [
    {phase: 'codex', file: 'owned.txt', content: 'verified'}, {phase: 'codex', file: 'supervisor-poc/next/owned.mjs', remove: true}]});
  const expected = {'scripts/verify-fixture.mjs': createHash('sha256').update(fs.readFileSync(path.join(s.project, 'scripts/verify-fixture.mjs'))).digest('hex'), 'owned.txt': createHash('sha256').update('verified').digest('hex'), 'supervisor-poc/next/owned.mjs': null};
  assert.deepEqual(s.summary.fileHashes, expected);
  assert.ok(s.summary.changedFiles.map(norm).includes('supervisor-poc/next/owned.mjs (삭제)'));
  const taskFile = path.join(s.here, 'task-fixture/task.json');
  for (const flag of ['--recheck', '--verify']) {
    s.run('supervisor.mjs', [taskFile, flag]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.runDir, 'summary.json'))).fileHashes, expected);
  }
  fs.writeFileSync(path.join(s.runDir, 'feedback.md'), 'fixture rework');
  s.run('supervisor.mjs', [taskFile, '--rework', path.join(s.runDir, 'feedback.md')]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.runDir, 'summary.json'))).fileHashes, expected);
  fs.copyFileSync(path.join(s.runDir, 'state.json'), path.join(s.runDir, 'checkpoint.json'));
  s.run('supervisor.mjs', [taskFile, '--recover']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.runDir, 'summary.json'))).fileHashes, expected);
});

for (const flagged of [true, false]) test(`snapshot covers next/ and skips other supervisor paths (flag=${flagged})`, t => {
  const s = agentRun(t, {flagged, initial: {'supervisor-poc/next/owned.mjs': '// before\n'}, edits: [
    {phase: 'codex', file: 'supervisor-poc/next/owned.mjs', content: '// after, changed\n'},
    {phase: 'codex', file: 'supervisor-poc/live1/ignored.mjs'},
    {phase: 'codex', file: 'supervisor-poc/dispatch.mjs'},
  ]});
  assert.equal(s.summary.status, 'VERIFY_PENDING', s.summary.why);
  assert.deepEqual(s.summary.changedFiles.map(norm), flagged ? ['supervisor-poc/next/owned.mjs'] : []);
  const baseline = path.join(s.runDir, 'baseline/supervisor-poc/next/owned.mjs');
  assert.equal(fs.existsSync(baseline), flagged);
  const review = fs.readFileSync(path.join(s.runDir, 'review.diff'), 'utf8');
  if (flagged) {
    assert.equal(fs.readFileSync(baseline, 'utf8'), '// before\n');
    assert.match(review, /owned\.mjs/);
    assert.match(review, /after, changed/);
  } else assert.equal(review, '');
});

test('flagged snapshot detects a foreign edit within next/', t => {
  const s = agentRun(t, {flagged: true, edits: [{phase: 'codex', file: 'supervisor-poc/next/foreign.mjs'}]});
  assert.equal(s.summary.status, 'NEEDS_COORDINATION', s.summary.why);
});

test('a newly created task.json cannot hide foreign source edits in next/', t => {
  const s = agentRun(t, {flagged: true, edits: [
    {phase: 'codex', file: 'supervisor-poc/next/foreign/task.json', content: '{}'},
    {phase: 'codex', file: 'supervisor-poc/next/foreign/source.mjs'},
  ]});
  assert.equal(s.summary.status, 'NEEDS_COORDINATION', s.summary.why);
});

for (const phase of ['codex', 'agy', 'prep', 'judge']) {
  for (const file of ['docs/DEV_REQUEST.md', 'docs/DEV_REQUEST-42.md', 'docs/DEV_REQUEST-old.md',
    'docs/other.md', 'docs/DEV_REQUEST.txt', 'docs/nested/DEV_REQUEST.md', 'docs/DEV_REQUEST/sub.md']) {
    test(`${phase} exempts only docs/DEV_REQUEST*.md: ${file}`, t => {
      const s = agentRun(t, {agent: phase === 'agy' ? 'agy' : 'codex', verify: ['prep', 'judge'].includes(phase),
        edits: [{phase, file}], initial: {[file]: 'before\n'}});
      const exempt = /^docs\/DEV_REQUEST[^/]*\.md$/.test(file);
      assert.equal(s.summary.status, exempt ? (['agy', 'prep', 'judge'].includes(phase) ? 'REVIEW_PENDING' : 'VERIFY_PENDING') : 'NEEDS_COORDINATION', s.summary.why);
    });
  }
  test(`${phase} also exempts deletion of a DEV_REQUEST document`, t => {
    const s = agentRun(t, {agent: phase === 'agy' ? 'agy' : 'codex', verify: ['prep', 'judge'].includes(phase),
      initial: {'docs/DEV_REQUEST-delete.md': 'before\n'}, edits: [{phase, file: 'docs/DEV_REQUEST-delete.md', remove: true}]});
    assert.notEqual(s.summary.status, 'NEEDS_COORDINATION', s.summary.why);
  });
}

for (const mode of ['good', 'failed', 'missing', 'repair']) test('QA report gate: ' + mode, t => {
  const report = {items: [{id: 'measured-contrast', expected: 4.5, measured: mode === 'failed' ? 2 : 7,
    pass: mode !== 'failed', evidence: ['artifacts/qa-991232-proof.txt']}]};
  const qa = {report: ['missing', 'repair'].includes(mode) ? null : report,
    ...(mode === 'repair' ? {repairReport: report} : {})};
  const s = agentRun(t, {verify: true, qa});
  assert.equal(s.summary.status, ['good', 'repair'].includes(mode) ? 'REVIEW_PENDING' : 'NEEDS_USER', s.summary.why);
  const events = fs.readFileSync(path.join(s.runDir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    .filter(e => e.agent === 'antigravity' && /^verification_/.test(e.event));
  const turns = fs.readFileSync(path.join(s.project, 'artifacts/qa-fixture-turns.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  if (mode === 'missing' || mode === 'repair') {
    const fixes = turns.filter(x => x.prompt.includes('Supervisor 검사'));
    assert.equal(fixes.length, mode === 'missing' ? 2 : 1);
    for (const fix of fixes) {
      assert.equal(fix.conv, 'fixture-agy');
      assert.ok(fix.prompt.includes('QA 리포트 없음'));
      assert.ok(fix.prompt.includes('scripts/verify-fixture.mjs'));
    }
  }
  if (mode === 'missing') {
    assert.ok(s.summary.why.startsWith('QA 리포트 형식 문제: QA 리포트 없음'));
    assert.deepEqual(s.summary.qa.reportErrors, ['QA 리포트 없음']);
    assert.equal(events.length, 3);
  } else {
    assert.equal(s.summary.qa.reportItems, 1);
    assert.deepEqual(s.summary.qa.reportErrors, []);
    assert.deepEqual(s.summary.qa.reportFailed, mode === 'failed' ? ['measured-contrast'] : []);
  }
  if (mode === 'failed') assert.ok(s.summary.why.includes('AGY는 PASS라 했지만 QA 리포트 실패 항목: measured-contrast'));
  assert.equal(events.at(-1).event, ['good', 'repair'].includes(mode) ? 'verification_passed' : 'verification_failed');
  if (['missing', 'failed'].includes(mode)) assert.ok(events.every(e => e.event === 'verification_failed'));
});

test('QA report gate preserves the PASS with nonzero exit guard', t => {
  const s = agentRun(t, {verify: true, qa: {report: null, exitCode: 1}});
  assert.equal(s.summary.status, 'NEEDS_USER');
  assert.match(s.summary.why, /AGY는 PASS라 했지만 QA 스크립트 exit 1/);
  assert.equal(s.summary.qa.reportItems, undefined);
});
