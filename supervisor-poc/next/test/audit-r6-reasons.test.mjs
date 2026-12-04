import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import * as audit from '../audit.mjs';

const now = new Date('2026-11-18T12:00:00Z');
const since = new Date('2026-11-18T00:00:00Z');
const git = async () => '';
const reasonLine = '- 구현자 수정 사유(R6): ';
const windowsLink = String.raw`- [수정 파일](<C:\Agent World\backend\outside.ts>) — 호출부를 함께 수정`;

function fixture(t, {agent = 'codex', changed = ['backend/outside.ts'], reports = {}} = {}) {
  const next = fileURLToPath(new URL('../', import.meta.url));
  const root = fs.mkdtempSync(path.join(next, 't6-audit-r6-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const here = path.join(root, 'supervisor-poc');
  const taskDir = path.join(here, 'fixture');
  const run = path.join(taskDir, 'run');
  fs.mkdirSync(run, {recursive: true});
  fs.writeFileSync(path.join(here, 'tasks.jsonl'), JSON.stringify({dir: 'fixture', at: now.toISOString(), action: 'run', status: 'REVIEW_PENDING'}));
  fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({id: 123, title: 'R6', agent, owns: ['frontend/']}));
  fs.writeFileSync(path.join(run, 'summary.json'), JSON.stringify({changedFiles: changed}));
  for (const [n, report] of Object.entries(reports)) fs.writeFileSync(path.join(run, `codex-${n}-last.txt`), report);
  return {root, here, home: root, now, git};
}

async function collectedReasons(options) {
  const {text} = await audit.collect(since, options);
  const facts = text.split('\n');
  const index = facts.findIndex(line => line.startsWith(reasonLine));
  assert.notEqual(index, -1, 'R6 facts line is missing');
  assert.match(facts[index - 1], /^- (담당 밖 변경 검사|\(!\) owns·검증 스크립트 밖 변경):/);
  return facts[index];
}

test('R6 uses the first non-empty reason and the existing owns and QA scope', () => {
  const reason = '수'.repeat(123);
  assert.deepEqual(audit.implementerReasons({
    changed: ['frontend\\main.ts', 'qa/check.mjs', 'backend/outside.ts'],
    owns: ['frontend/'],
    qaFiles: ['qa/check.mjs'],
    report: `- [frontend/main.ts](frontend/main.ts):\r\n- \`frontend/main.ts\`: ${reason}\r\n- frontend/main.ts: 나중 사유`,
  }), [
    {file: 'frontend\\main.ts', inOwns: true, reason: reason.slice(0, 120)},
    {file: 'qa/check.mjs', inOwns: true, reason: null},
    {file: 'backend/outside.ts', inOwns: false, reason: null},
  ]);
});

test('R6 marks only unreasoned out-of-scope changes', async t => {
  const options = fixture(t, {changed: ['frontend/main.ts', 'backend/outside.ts'], reports: {1: ''}});
  assert.equal(await collectedReasons(options), `${reasonLine}frontend/main.ts [owns 안] 사유 없음; backend/outside.ts [owns 밖] 사유 없음(!)`);
  const ownedReport = fixture(t, {changed: ['frontend/main.ts'], reports: {1: '- frontend/main.ts: 확인 표시(!)를 설명'}});
  assert.doesNotMatch(await collectedReasons(ownedReport), /\(!\)/);
});

test('R6 reads the highest-numbered report and recognizes an absolute Windows link', async t => {
  const options = fixture(t, {reports: {2: '- backend/outside.ts: 이전 사유', 10: windowsLink}});
  assert.equal(await collectedReasons(options), `${reasonLine}backend/outside.ts [owns 밖] 호출부를 함께 수정`);
});

test('R6 skips AGY reports and missing Codex reports', async t => {
  const expected = `${reasonLine}보고 수집 대상 아님(AGY 단독 또는 보고 파일 없음)`;
  assert.equal(await collectedReasons(fixture(t, {agent: 'agy', reports: {1: windowsLink}})), expected);
  assert.equal(await collectedReasons(fixture(t)), expected);
});

test('R6 reports when the task has no changes', async t => {
  assert.equal(await collectedReasons(fixture(t, {changed: []})), `${reasonLine}변경 없음`);
});

test('the AGY audit prompt requests a judgment and verbatim evidence for R6', async t => {
  const {here, home} = fixture(t);
  let prompt;
  await audit.runAudit({scriptDir: path.join(here, 'next'), home, git, argv: ['--force', '--ai'], clock: () => now,
    execute: async (_exe, [, task]) => {
      ({prompt} = JSON.parse(fs.readFileSync(task, 'utf8')));
      return {code: 1, err: 'fixture only'};
    }});
  assert.ok(prompt.split('\n').some(line => line.trim() === "- R6: 사실 파일의 '구현자 수정 사유(R6)'를 보고 owns 밖 수정별 합당/부적절/확인 불가와 사유 원문을 표에 기록. 사유 없음(!)은 부적절(사유 미기재)."));
});
