import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const summary = {task: 42, status: 'REVIEW_PENDING', rework: 1, seconds: 7, why: '검사 완료'};
const block = (path, changes) => [
  `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', changes, '',
].join('\n');

test('the next Supervisor calls the builder and writes the brief', () => {
  const source = readFileSync(new URL('../supervisor.mjs', import.meta.url), 'utf8');
  assert.ok(/buildReviewBrief\(\{/.test(source), 'expected a builder call');
  assert.ok(/review-brief\.md/.test(source), 'expected the brief file path');
});

test('prioritizes non-test diff blocks and counts only change lines', async () => {
  const {buildReviewBrief} = await import('../review-brief.mjs');
  const diffText = block('src/test/helpers.mjs', '+fixture') + block('src/app.test.mjs', '+test') +
    block('src/app.mjs', '-before\n+after\n+++ literal content\n unchanged');
  const brief = buildReviewBrief({summary: {...summary, changedFiles: ['src/app.mjs', 'gone.mjs (삭제)']}, diffText});
  assert.match(brief, /^# 리뷰 묶음 #42\n[^\n]*REVIEW_PENDING[^\n]*1[^\n]*7[^\n]*\n검사 완료/m);
  assert.match(brief, /^- src\/app\.mjs \+2 -1$/m);
  assert.match(brief, /^- gone\.mjs \(삭제\)$/m);
  assert.doesNotMatch(brief, /^- src\/app\.mjs$/m);
  const excerpt = brief.split('## 핵심 diff\n')[1];
  assert.ok(excerpt.indexOf('diff --git a/src/app.mjs') < excerpt.indexOf('diff --git a/src/test/helpers.mjs'));
  assert.ok(excerpt.indexOf('diff --git a/src/app.mjs') < excerpt.indexOf('diff --git a/src/app.test.mjs'));
});

test('matches project-relative paths in a no-index diff', async () => {
  const {buildReviewBrief} = await import('../review-brief.mjs');
  const diffText = 'diff --git a/run/baseline/src/my app.mjs b/aw-impl/src/my app.mjs\n' +
    '--- a/run/baseline/src/my app.mjs\t\n+++ b/aw-impl/src/my app.mjs\t\n@@ -1 +1 @@\n-old\n+new\n';
  const brief = buildReviewBrief({summary: {...summary, changedFiles: ['src\\my app.mjs']}, diffText});
  assert.match(brief, /^- src\/my app\.mjs \+1 -1$/m);
  assert.doesNotMatch(brief, /^- src\\my app\.mjs$/m);
});

test('lists task-relative paths once under their Windows project paths', async () => {
  const {buildReviewBrief} = await import('../review-brief.mjs');
  const changedFiles = ['supervisor-poc\\next\\a.mjs', 'frontend\\App.tsx'];
  const diffText = block('../next/a.mjs', '+new') + block('../../frontend/App.tsx', '-old\n+new');
  const brief = buildReviewBrief({summary: {...summary, changedFiles}, diffText});
  const stats = /## 변경 통계\n([\s\S]*?)\n\n## 검사/.exec(brief)?.[1];
  assert.equal(stats, '- supervisor-poc/next/a.mjs +1 -0\n- frontend/App.tsx +1 -1');
});

test('cuts large Korean diffs and failure lines at UTF-8 boundaries', async () => {
  const {BRIEF_LIMIT, NOTOK_LIMIT, buildReviewBrief} = await import('../review-brief.mjs');
  const checks = [{name: 'npm test', pass: false, outputTail: 'not ok 1 - 실패\nError: 실패 원인\n' +
    'at 검사\n' + 'not ok 2 - ' + '한🙂'.repeat(1000)}];
  const diffText = block('src/app.mjs', '+' + '한🙂'.repeat(6000));
  const brief = buildReviewBrief({summary: {...summary, checks}, diffText});
  const failures = brief.split('## 실패 줄\n')[1].split('\n\n## Codex 보고')[0];
  assert.ok(Buffer.byteLength(brief) <= 8192 && BRIEF_LIMIT === 8192);
  assert.ok(Buffer.byteLength(failures) <= 2048 && NOTOK_LIMIT === 2048);
  assert.equal(Buffer.from(brief).toString('utf8'), brief);
  assert.match(failures, /not ok 1 - 실패\nError: 실패 원인\nat 검사/);
  assert.match(failures, /\(실패 줄 2KB에서 잘림, 전체: summary\.checks\)$/);
  assert.match(brief, /## 핵심 diff\ndiff --git a\/src\/app\.mjs/);
  assert.match(brief, /\(diff 일부 생략, 전체: run\/review\.diff\)$/m);
});

test('shows PASS and an absent report without a failure section', async () => {
  const {buildReviewBrief} = await import('../review-brief.mjs');
  const brief = buildReviewBrief({summary: {...summary, checks: [{name: 'build', pass: true}]}, diffText: ''});
  assert.match(brief, /## 검사\n- build: PASS\n\n## Codex 보고\n보고 없음/);
  assert.doesNotMatch(brief, /## 실패 줄/);
  assert.match(brief, /## AGY\n없음/);
});

test('keeps ten context lines from the first error and later TAP failures', async () => {
  const {buildReviewBrief} = await import('../review-brief.mjs');
  const outputTail = ['app.ts(1,1): error TS2322: incompatible assignment',
    ...Array.from({length: 11}, (_, i) => `context ${i + 1}`),
    'Error: second block', 'not ok 3 - later failure'].join('\n');
  const brief = buildReviewBrief({
    summary: {...summary, checks: [{name: 'build', pass: false, outputTail}]}, diffText: '',
  });
  assert.match(brief, /## 검사\n- build: FAIL/);
  assert.match(brief, /## 실패 줄\napp\.ts\(1,1\): error TS2322:[^\n]*\ncontext 1\n/);
  assert.match(brief, /context 10\nnot ok 3 - later failure/);
  assert.doesNotMatch(brief, /context 11|second block/);
});
