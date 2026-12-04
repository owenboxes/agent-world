import test from 'node:test';
import assert from 'node:assert/strict';
import {buildCheckFeedback, excerptOutput} from '../check-output.mjs';
import * as checkOutput from '../check-output.mjs';

const heading = '[Supervisor 자동 검사 결과 — 사용자 지시가 아님]\n검사 실패:\n';
const assertion = 'AssertionError [ERR_ASSERTION]: expected 1 to equal 2';

const tapFailure = (location, indent = '') => `${indent}not ok 1 - failed\n${indent}  ---\n${indent}  failureType: 'uncaughtException'\n${location === null ? '' : `${indent}  location: '${location}'\n`}${indent}  ...\n`;
const tapSummary = (fail = 1, cancelled = 0) => `# tests ${fail + cancelled}\n# suites 0\n# pass 0\n# fail ${fail}\n# cancelled ${cancelled}\n# skipped 0\n# todo 0\n`;

test('failedTestLocations reads complete TAP diagnostics, escaped paths and duplicate locations', () => {
  const win = String.raw`C:\\Users\\한 글\\it\'s\\tests\\x.test.ts:262:1`;
  const text = tapFailure(win) + tapFailure('/project/한 글/tests/x.test.ts:9:2') + tapFailure(win) + tapSummary(3);
  const expected = [String.raw`C:\Users\한 글\it's\tests\x.test.ts`, '/project/한 글/tests/x.test.ts'];
  assert.deepEqual(checkOutput.failedTestLocations(text), expected);
  assert.deepEqual(checkOutput.failedTestLocations(text.replaceAll('\n', '\r\n')), expected);
});

test('failedTestLocations includes both child and parent failures only when totals agree', () => {
  const text = tapFailure('/project/child.ts:1:2', '    ') + tapFailure('/project/parent.ts:3:4');
  assert.deepEqual(checkOutput.failedTestLocations(text + tapSummary(2)), ['/project/child.ts', '/project/parent.ts']);
  assert.equal(checkOutput.failedTestLocations(text + tapSummary(1)), null);
});

test('failedTestLocations ignores TAP comments, TODO and SKIP without stealing their locations', () => {
  const text = '# not ok 9 - user output\nnot ok 2 - later # TODO fix\nnot ok 3 - optional # SKIP platform\n'
    + tapFailure('/project/failed.ts:1:2') + tapSummary();
  assert.deepEqual(checkOutput.failedTestLocations(text), ['/project/failed.ts']);
  assert.equal(checkOutput.failedTestLocations(tapFailure(null) + 'ok 2 - next\n  ---\n  location: \'/project/next.ts:1:2\'\n  ...\n' + tapSummary()), null);
});

for (const [name, text] of [
  ['missing location', tapFailure(null) + tapSummary()],
  ['one missing location among failures', tapFailure(null) + tapFailure('/project/x.ts:1:2') + tapSummary(2)],
  ['count mismatch', tapFailure('/project/x.ts:1:2') + tapSummary(2)],
  ['cancelled', tapFailure('/project/x.ts:1:2') + tapSummary(1, 1)],
  ['no summary', tapFailure('/project/x.ts:1:2')],
  ['duplicate summary', tapFailure('/project/x.ts:1:2') + tapSummary() + tapSummary()],
  ['partial duplicate summary', tapFailure('/project/x.ts:1:2') + tapSummary() + '# fail 1\n'],
  ['inconsistent totals', tapFailure('/project/x.ts:1:2') + tapSummary().replace('# tests 1', '# tests 9')],
  ['zero failures', tapSummary(0)],
  ['location without coordinates', tapFailure('/project/x.ts') + tapSummary()],
]) test(`failedTestLocations rejects ${name}`, () => {
  assert.equal(checkOutput.failedTestLocations(text), null);
});

function longOutput(firstFailure) {
  const lines = Array.from({length: 1024}, (_, i) => `${i} ${'잡'.repeat(32)}`);
  lines[307] = firstFailure;
  lines[308] = assertion;
  return lines.join('\n');
}

test('feedback keeps the assertion near the first failure in a 100 KB log', () => {
  const output = longOutput('not ok 7 - foo');
  const feedback = buildCheckFeedback([{name: 'tests', output, rel: 'run/check-2-1.log'}]);
  assert.ok(feedback.startsWith(heading));
  assert.ok(Buffer.byteLength(feedback.slice(heading.length)) <= 20480);
  assert.ok(feedback.includes('not ok 7 - foo'));
  assert.ok(feedback.includes(assertion));
  assert.ok(feedback.includes('줄 생략, 전체: run/check-2-1.log'));
});

test('three logs fit the shared byte limit and retain each first failure', () => {
  const items = Array.from({length: 3}, (_, i) => ({
    name: `check ${i + 1}`, output: longOutput(`not ok ${i + 1} - sample`), rel: `run/check-2-${i + 1}.log`,
  }));
  const body = buildCheckFeedback(items).slice(heading.length);
  assert.ok(Buffer.byteLength(body) <= 20480);
  const excerpts = body.split(/^\[check \d\]\n/m).slice(1);
  assert.equal(excerpts.length, 3);
  for (const [i, excerpt] of excerpts.entries()) {
    assert.ok(Buffer.byteLength(excerpt.replace(/\n$/, '')) <= 8192);
    assert.ok(excerpt.includes(`not ok ${i + 1} - sample`));
    assert.ok(excerpt.includes('1023 잡'));
  }
  assert.ok(body.startsWith(`[check 1]\n${excerptOutput(items[0].output, items[0].rel)}\n`));
});

test('short output is returned verbatim, including CRLF and the final newline', () => {
  const output = Array.from({length: 20}, (_, i) => `line ${i}`).join('\r\n') + '\r\n';
  assert.equal(excerptOutput(output, 'run/check-2-1.log'), output);
});

test('feedback preserves Supervisor messages without a log link', () => {
  const item = {name: '테스트 개수', output: '통과한 테스트 수가 줄었습니다.'};
  assert.equal(buildCheckFeedback([item]), `${heading}[${item.name}]\n${item.output}`);
  const items = Array.from({length: 3}, (_, i) => ({
    name: `check ${i}`, output: longOutput(`not ok ${i}`), rel: `run/check-2-${i + 1}.log`,
  }));
  assert.ok(buildCheckFeedback([...items, item]).endsWith(`[${item.name}]\n${item.output}`));
});

test('failure context and the last 80 lines overlap without duplicating lines', () => {
  const lines = Array.from({length: 100}, (_, i) => `line ${i}`);
  lines[18] = '  ExPeCtEd: 42';
  lines[40] = 'FAIL test';
  const rel = 'run/check-2-1.log';
  assert.equal(excerptOutput(lines.join('\n'), rel), [`(13줄 생략, 전체: ${rel})`, ...lines.slice(13)].join('\n'));
});

test('byte pressure drops tail noise and later groups before the first failure', () => {
  const lines = Array.from({length: 120}, () => '한'.repeat(500));
  lines[5] = 'ERROR TS1234: first problem';
  lines[24] = '✖ second problem';
  lines[119] = 'tail detail';
  const rel = 'run/check-2-1.log';
  const excerpt = excerptOutput(lines.join('\n'), rel);
  assert.ok(Buffer.byteLength(excerpt) <= 8192);
  assert.ok(excerpt.includes(lines[5]));
  assert.ok(!excerpt.includes(lines[24]));
  assert.ok(!excerpt.includes(lines[119]));
  assert.ok(excerpt.endsWith(`줄 생략, 전체: ${rel})`));
});

test('an oversized failure line still retains its error and a link to the full log', () => {
  const output = `${'잡'.repeat(4000)} TypeError: bad value\nlast detail`;
  const rel = 'run/check-2-1.log';
  const excerpt = excerptOutput(output, rel);
  assert.ok(Buffer.byteLength(excerpt) <= 8192);
  assert.ok(excerpt.includes('TypeError: bad value'));
  assert.ok(excerpt.includes(`줄 생략, 전체: ${rel}`));
});
