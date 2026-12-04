import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const source = fileURLToPath(new URL('../', import.meta.url));

function fixture(t) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-stats-'));
  t.after(() => fs.rmSync(project, {recursive: true, force: true, maxRetries: 5}));
  const live = path.join(project, 'supervisor-poc'), next = path.join(live, 'next');
  fs.mkdirSync(next, {recursive: true});
  for (const file of ['dispatch.mjs', 'queue.mjs']) fs.copyFileSync(path.join(source, file), path.join(next, file));
  const add = (slug, summary, {base = next, at} = {}) => {
    const dir = path.join(base, slug, 'run');
    fs.mkdirSync(dir, {recursive: true});
    const file = path.join(dir, 'summary.json');
    fs.writeFileSync(file, typeof summary === 'string' ? summary : JSON.stringify(summary));
    if (at) fs.utimesSync(file, new Date(at), new Date(at));
    return file;
  };
  const run = (...args) => {
    const result = spawnSync(process.execPath, [path.join(next, 'dispatch.mjs'), 'parallel-stats', ...args], {
      cwd: project, encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    assert.ifError(result.error);
    return result;
  };
  const json = (...args) => {
    const result = run('--json', ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().split(/\r?\n/).length, 1);
    return JSON.parse(result.stdout);
  };
  return {live, next, add, run, json};
}

const tokens = {codex: {input: 100, cached: 9999, output: 20}, agy: {input: 50, cached: 8888, output: 30}};
const retry = (retryPass, reason = 'retry', seconds = 2) => ({
  other: [99], check: ['npm test'], firstFail: true, retryPass, reason, seconds, codexTokens: 30, agyTokens: 10,
});

test('parallel-stats counts tasks without parallel activity and excludes cached tokens', t => {
  const f = fixture(t);
  f.add('plain', {task: 1, tokens});
  f.add('empty', {task: 2, parallelCheckRetry: [], parallelExcluded: [], parallelWarnings: []});
  assert.deepEqual(f.json(), {
    tasks: 2, parallelTasks: 0, retryAttempts: 0, parallelFailures: 0,
    failureRatioAll: 0, failureRatioParallel: 0, reasons: {retry: 0, timeout: 0, mutual: 0},
    waitSeconds: 0, retryTokens: 0, totalTokens: 200, tokenRatio: 0, tokenEstimate: '상한 추정', skipped: 0,
  });
});

test('parallel-stats aggregates true/false retries, timeout, mutual, exclusions and warnings', t => {
  const f = fixture(t);
  f.add('retries', {task: 1, tokens, parallelCheckRetry: [retry(true), retry(false), retry(true)]});
  f.add('timeout', {task: 2, tokens, parallelCheckRetry: [retry(null, 'timeout', 3.5)]});
  f.add('mutual', {task: 3, tokens, parallelCheckRetry: [retry(null, 'mutual', 4)]});
  f.add('excluded', {task: 4, parallelExcluded: ['npm test']});
  f.add('warnings', {task: 5, parallelWarnings: ['warning']});
  f.add('plain', {task: 6, tokens});
  const s = f.json();
  assert.equal(s.tasks, 6);
  assert.equal(s.parallelTasks, 5);
  assert.equal(s.retryAttempts, 5);
  assert.equal(s.parallelFailures, 2);
  assert.equal(s.failureRatioAll, 2 / 6);
  assert.equal(s.failureRatioParallel, 2 / 5);
  assert.deepEqual(s.reasons, {retry: 3, timeout: 1, mutual: 1});
  assert.equal(s.waitSeconds, 13.5);
  assert.equal(s.retryTokens, 80);
  assert.equal(s.totalTokens, 800);
  assert.equal(s.tokenRatio, 0.1);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 5);
  assert.match(lines[0], /대상 과제 6.*병렬 과제 5/);
  assert.match(lines[1], /재검사 시도 5.*병렬 원인 실패 2.*33\.33%.*40\.00%/);
  assert.match(lines[2], /retry 3.*timeout 1.*mutual 1/);
  assert.match(lines[3], /13\.5초/);
  assert.match(lines[4], /80.*800.*10\.00%.*상한 추정/);
});

test('parallel-stats deduplicates task numbers with next preferred even under different slugs', t => {
  const f = fixture(t);
  f.add('old-name', {task: 1, parallelCheckRetry: [retry(true)]}, {base: f.live});
  f.add('new-name', {task: 1});
  f.add('live-only', {task: 2, tokens}, {base: f.live});
  const s = f.json();
  assert.equal(s.tasks, 2);
  assert.equal(s.parallelTasks, 0);
  assert.equal(s.totalTokens, 200);
});

test('parallel-stats filters by inclusive mtime after next precedence, ignoring summary timestamps', t => {
  const f = fixture(t);
  f.add('old', {task: 1, at: '2030-01-01T00:00:00Z'}, {at: '2020-01-01T00:00:00Z'});
  f.add('boundary', {task: 2, at: '2000-01-01T00:00:00Z'}, {at: '2025-01-01T00:00:00Z'});
  f.add('duplicate', {task: 1}, {base: f.live, at: '2030-01-01T00:00:00Z'});
  assert.equal(f.json('--since', '2025-01-01').tasks, 1);
});

test('parallel-stats skips broken JSON and invalid summaries and falls back to a valid live copy', t => {
  const f = fixture(t);
  f.add('broken', '{');
  f.add('invalid', null);
  f.add('valid', {task: 1}, {base: f.live});
  assert.equal(f.json().tasks, 1);
  assert.equal(f.json().skipped, 2);
  assert.match(f.run().stdout, /건너뜀 2/);
});

test('parallel-stats reports zero tasks in one line and finite zero ratios in JSON', t => {
  const f = fixture(t);
  f.add('broken', '{');
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim().split(/\r?\n/).length, 1);
  assert.match(result.stdout, /대상 과제 없음.*건너뜀 1/);
  const s = f.json();
  assert.equal(s.tasks, 0);
  assert.equal(s.failureRatioAll, 0);
  assert.equal(s.failureRatioParallel, 0);
  assert.equal(s.tokenRatio, 0);
});

test('parallel-stats tolerates missing token fields without producing NaN', t => {
  const f = fixture(t);
  f.add('partial', {task: 1, tokens: {codex: {input: 12}}, parallelCheckRetry: [{retryPass: true, reason: 'retry'}]});
  assert.equal(f.json().totalTokens, 12);
  assert.equal(f.json().retryTokens, 0);
});

test('parallel-stats does not read indexes or queues and leaves fixture files unchanged', t => {
  const f = fixture(t);
  const summary = f.add('read-only', {task: 1, tokens});
  const files = [summary];
  for (const base of [f.live, f.next]) {
    for (const name of ['tasks.jsonl', 'queue.json']) {
      const file = path.join(base, name);
      fs.writeFileSync(file, 'invalid: must not be parsed');
      files.push(file);
    }
  }
  const before = files.map(file => [fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs]);
  assert.equal(f.json().tasks, 1);
  assert.deepEqual(files.map(file => [fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs]), before);
  assert.deepEqual(fs.readdirSync(f.next).sort(), ['dispatch.mjs', 'queue.json', 'queue.mjs', 'read-only', 'tasks.jsonl']);
});

test('parallel-stats rejects unknown, repeated and invalid date options', t => {
  const f = fixture(t);
  for (const args of [['--since'], ['--since', 'yesterday'], ['--since', '2025-02-30'], ['--wat'], ['--json', '--json'],
    ['--since', '2025-01-01', '--since', '2026-01-01']]) {
    assert.equal(f.run(...args).status, 2, args.join(' '));
  }
});
