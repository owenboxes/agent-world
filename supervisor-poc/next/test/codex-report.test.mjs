import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

test('both Codex exec paths use the report prompt as the last argument', () => {
  const lines = readFileSync(new URL('../supervisor.mjs', import.meta.url), 'utf8').split(/\r?\n/);
  for (const branch of ["? ['exec', 'resume',", ": ['exec', ...common,"]) {
    const line = lines.find(line => line.trimStart().startsWith(branch)) ?? '';
    assert.match(line, /, withReportRequest\(prompt \+ scope\)\];?$/);
  }
});

test('the report request follows the original prompt on a new line', async () => {
  const {REPORT_REQUEST, withReportRequest} = await import('../codex-report.mjs');
  assert.equal(REPORT_REQUEST, "마지막 메시지에 ① 하지 못한 것 ② 막힌 것과 이유 ③ 스스로 세운 가정을 각각 따로 적으세요. 없으면 '없음'이라고 적으세요.");
  assert.equal(withReportRequest('X'), `X\n${REPORT_REQUEST}`);
});

test('extracts the last report block', async () => {
  const {extractReport} = await import('../codex-report.mjs');
  const message = '완료했습니다.\n① 없음\n② 샌드박스에서 tsx 실행 불가 — ENOMEM\n③ 기존 테스트 개수 유지가 목표라고 가정';
  const expected = {notDone: '없음', blocked: '샌드박스에서 tsx 실행 불가 — ENOMEM', assumptions: '기존 테스트 개수 유지가 목표라고 가정'};
  assert.deepEqual(extractReport(message), expected);
  assert.deepEqual(extractReport(`앞쪽 참고 ① 예시\n${message}`), expected);
});

test('uses the fallback for missing or empty report items', async () => {
  const {extractReport} = await import('../codex-report.mjs');
  const noReport = {notDone: '보고 없음', blocked: '보고 없음', assumptions: '보고 없음'};
  for (const message of ['완료했습니다.', '', undefined]) {
    assert.deepEqual(extractReport(message), noReport);
  }
  assert.deepEqual(extractReport('① 없음\n② 이유'), {...noReport, notDone: '없음', blocked: '이유'});
  assert.deepEqual(extractReport('① : - \n③ 가정'), {...noReport, assumptions: '가정'});
});

test('trims report item edges and truncates a 600-character item', async () => {
  const {extractReport} = await import('../codex-report.mjs');
  assert.deepEqual(extractReport(`① : - ${'가'.repeat(600)} - : \n② - 이유: 설명 - \n③ : 가정 :`), {
    notDone: `${'가'.repeat(500)}…`, blocked: '이유: 설명', assumptions: '가정',
  });
});
