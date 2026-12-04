import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {appServer, runCli, launch, nonce} from './approval-fixture.mjs';

function fixture(t, next = false) {
  const root = fs.mkdtempSync(fileURLToPath(new URL('../ask-fixture-', import.meta.url)));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}));
  const here = path.join(root, 'supervisor-poc', ...(next ? ['next'] : []));
  fs.mkdirSync(here, {recursive: true});
  fs.copyFileSync(fileURLToPath(new URL('../dispatch.mjs', import.meta.url)), path.join(here, 'dispatch.mjs'));
  fs.copyFileSync(fileURLToPath(new URL('../queue.mjs', import.meta.url)), path.join(here, 'queue.mjs'));
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(path.join(root, 'docs/rules.md'), Buffer.from([0, 255, 13, 10, 65]));
  const index = path.join(here, 'tasks.jsonl');
  const contents = () => fs.existsSync(index) ? fs.readFileSync(index, 'utf8') : '';
  const cli = (...args) => runCli(here, args);
  const ask = (...args) => cli('ask', ...args);
  const read = file => JSON.parse(fs.readFileSync(path.join(here, file), 'utf8'));
  return {root, here, index, contents, cli, ask, read};
}

for (const next of [false, true]) test('ask writes hashes, max+1 ID and app candidate index lines' + (next ? ' in next' : ''), async t => {
  const f = fixture(t, next);
  const original = [{task: 12, dir: 'old', action: 'run'}, {task: '99'}, {task: 3}].map(JSON.stringify).join('\n') + '\n';
  fs.writeFileSync(f.index, original);
  const r = await f.ask('rules', '--title', '규칙 수정', '--files', 'docs\\rules.md');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '과제 #13 직접 작업 승인 요청 기록 — 앱 팝업에서 승인 후 dispatch approve rules');
  assert.deepEqual(f.read('rules/task.json'), {id: 13, title: '규칙 수정', kind: 'direct', agent: 'claude', project: next ? '../../..' : '../..', files: ['docs/rules.md']});
  assert.deepEqual(f.read('rules/run/summary.json'), {task: 13, status: 'REVIEW_PENDING', kind: 'direct', changedFiles: ['docs/rules.md'], fileHashes: {
    'docs/rules.md': createHash('sha256').update(fs.readFileSync(path.join(f.root, 'docs/rules.md'))).digest('hex')}, checks: [], qa: null});
  assert.ok(f.contents().startsWith(original));
  const rows = f.contents().slice(original.length).trim().split('\n').map(JSON.parse);
  for (const row of rows) assert.ok(Number.isFinite(Date.parse(row.at)));
  assert.deepEqual(rows.map(({at, ...row}) => row), [
    {task: 13, dir: 'rules', action: 'run', status: 'REVIEW_PENDING', kind: 'direct'},
    {task: 13, dir: 'rules', action: 'review', critical: 0, important: 0}]);
  // SupervisorFeed candidates require a run, a pending latest status, and review counts.
  assert.ok(rows.some(row => row.action === 'run'));
  assert.equal(rows.filter(row => row.status).at(-1).status, 'REVIEW_PENDING');
  assert.equal(rows.at(-1).critical, 0);
  assert.equal(rows.at(-1).important, 0);
});

test('ask rejects invalid input without writing any files or index lines', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.here, 'existing'));
  fs.writeFileSync(f.index, '{"task":4}\n');
  const snapshot = () => fs.readdirSync(f.root, {recursive: true}).sort();
  const before = snapshot(), original = f.contents();
  for (const [slug, flags] of [
    ...['', '../escape', 'Bad', 'a'.repeat(65), 'job\n', 'existing'].map(s => [s, []]),
    ['job', ['--files', 'missing.txt']], ['job', ['--files', '../outside']],
    ['job', ['--files', '/absolute']], ['job', ['--files', 'C:\\absolute']],
    ['job', ['--files', 'docs']], ['job', ['--files', 'docs/rules.md,missing']],
    ['job', ['--files', '']], ['job', ['--files', Array(51).fill('docs/rules.md').join(',')]],
    ['job', ['--title', '']], ['job', ['--title', '   ']], ['job', ['--title', 'x'.repeat(201)]],
    ['job', ['--extra']], ['job', ['--title']],
  ]) {
    const r = await f.ask(slug, ...(!flags.includes('--title') ? ['--title', '작업'] : []),
      ...(!flags.includes('--files') ? ['--files', 'docs/rules.md'] : []), ...flags);
    assert.equal(r.status, 2, JSON.stringify([slug, flags]) + r.stderr);
    assert.equal(f.contents(), original);
    assert.deepEqual(snapshot(), before);
  }
  for (const flags of [[], ['--title', '작업'], ['--files', 'docs/rules.md'],
    ['--title', '작업', '--files', 'docs/rules.md', '--title', '중복']]) {
    assert.equal((await f.ask('job', ...flags)).status, 2);
    assert.equal(f.contents(), original);
    assert.deepEqual(snapshot(), before);
  }
});

test('direct records use manual hash verification and refuse automatic approval without writes', async t => {
  const f = fixture(t);
  assert.equal((await f.ask('job', '--files', 'docs/rules.md', '--title', '작업')).status, 0);
  assert.equal(f.read('job/task.json').id, 1);
  const original = f.contents();
  let r = await f.cli('approve', 'job', '--auto', '--review', 'critical=0,important=0');
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /직접 작업은 사용자 승인만/);
  assert.equal(f.contents(), original);
  fs.writeFileSync(path.join(f.root, 'docs/rules.md'), 'edited');
  r = await f.cli('approve', 'job');
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /검증 후 파일 변경: docs\/rules.md/);
  assert.equal(f.contents(), original);
});

test('direct manual approval retains the existing app verification path', async t => {
  const f = fixture(t);
  assert.equal((await f.ask('job', '--title', '작업', '--files', 'docs/rules.md')).status, 0);
  await appServer(t, f.root);
  const r = await f.cli('approve', 'job');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(f.contents().trim().split('\n').at(-1)).userApproval, {launch, nonce, verified: true});
});
