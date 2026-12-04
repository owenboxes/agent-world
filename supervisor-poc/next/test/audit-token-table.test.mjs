import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import * as audit from '../audit.mjs';

const claude = {hasUsage: true, tokens: {input: 10, cache: 90, output: 2}};
const summary = (codex, agy) => ({tokens: {codex, agy}});
const usage = (input, cached, output) => ({input, cached, output});
const auditRow = (dir, agyTokens) => ({facts: `supervisor-poc/audit/${dir}/facts.md`, agyTokens});

test('sums the four model rows and calculates new-input shares', () => {
  const summaries = new Map([
    [path.join('supervisor-poc', 'audit', 'first', 'run', 'summary.json'), summary(undefined, usage(4, 12, 2))],
    [path.join('supervisor-poc', 'audit', 'second', 'run', 'summary.json'), summary(undefined, usage(3, 10, 1))],
  ]);
  assert.deepEqual(audit.modelTokenTable({
    claude,
    taskSummaries: [summary(usage(11, 20, 3), usage(5, 7, 2)), summary(usage(9, 15, 4), usage(8, 9, 1))],
    auditRows: [auditRow('first', 99), auditRow('second', 99)],
    readSummary: file => summaries.get(file),
  }), [
    '| 모델 | 새 입력 | 캐시 읽기 | 출력 | 새 입력 비중 |',
    '| --- | --- | --- | --- | --- |',
    '| Claude | 10 | 90 | 2 | 20.00% |',
    '| Codex(과제) | 20 | 35 | 7 | 40.00% |',
    '| AGY(과제) | 13 | 16 | 3 | 26.00% |',
    '| AGY(감사) | 7 | 22 | 3 | 14.00% |',
  ]);
});

test('marks unavailable Claude usage and falls back to legacy audit input', () => {
  const rows = audit.modelTokenTable({
    claude: {...claude, hasUsage: false},
    taskSummaries: [null, summary(usage(1, 0, 0))],
    auditRows: [auditRow('missing', 2), auditRow('legacy', 3), auditRow('no-agy', 2)],
    readSummary: file => file.includes('legacy') ? {} : file.includes('no-agy') ? summary(usage(5, 0, 0)) : null,
  });
  assert.equal(rows[2], '| Claude | 정보 없음 | 정보 없음 | 정보 없음 | 정보 없음 |');
  assert.equal(rows[3], '| Codex(과제) | 1 | 0 | 0 | 12.50% |');
  assert.equal(rows[5], '| AGY(감사) | 7 | 0 | 0 | 87.50% |');
});

test('shows dashes for all shares when no new input was recorded', () => {
  const rows = audit.modelTokenTable({
    claude: {...claude, tokens: {input: 0, cache: 90, output: 2}},
    taskSummaries: [], auditRows: [],
  });
  for (const row of rows.slice(2)) assert.ok(row.endsWith('| - |'), row);
});

test('copies the model token section into the AI-skipped report', () => {
  const section = [
    '### 모델별 토큰',
    '| 모델 | 새 입력 | 캐시 읽기 | 출력 | 새 입력 비중 |',
    '| --- | --- | --- | --- | --- |',
    '| Claude | 10 | 90 | 2 | 100.00% |',
    '| Codex(과제) | 0 | 0 | 0 | 0.00% |',
    '| AGY(과제) | 0 | 0 | 0 | 0.00% |',
    '| AGY(감사) | 0 | 0 | 0 | 0.00% |',
  ].join('\n');
  assert.ok(audit.skipReport(`### Claude 사용량\n- Claude 토큰\n\n${section}\n`, 'facts.md').includes(section));
});

test('asks AGY to copy the model token table verbatim', () => {
  const instruction = "## 토큰 사용: '### 모델별 토큰' 표를 그대로 옮기고, 과다 지점이 있으면 한두 줄(예: 큰 출력 읽기).";
  assert.ok(audit.auditPrompt('facts.md', 'report.md', []).split('\n').includes(instruction));
});
