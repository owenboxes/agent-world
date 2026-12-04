import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readSupervisorDashboard } from '../backend/supervisor-dashboard.js';
import { readClaudeTokenDays, readDashboardAudit, readDashboardQueue } from '../backend/supervisor-dashboard-records.js';
import { SupervisorFeed } from '../backend/supervisor-feed.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(process.cwd(), '.dashboard-records-'));
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 3}));
  return root;
}

const jsonl = (...rows: object[]) => rows.map(row => JSON.stringify(row) + '\n').join('');
const midnight = +new Date(2026, 10, 24);
const before = new Date(midnight - 1).toISOString();
const after = new Date(midnight + 1).toISOString();
const asOf = midnight + 1000;
const dates = ['2026-11-23', '2026-11-24'];

test('Supervisor tokens follow the finished call across midnight and count each event once', async t => {
  const projectRoot = await fixture(t);
  const supervisorDir = join(projectRoot, 'supervisor-poc');
  const run = join(supervisorDir, 'task', 'run');
  await mkdir(run, {recursive: true});
  await writeFile(join(supervisorDir, 'tasks.jsonl'), jsonl(
    {dir: 'task', task: 1, action: 'new', at: before},
    {dir: 'task', task: 1, action: 'rework', at: after},
  ));
  const finished = (agent: string, timestamp: string, token_delta: number) =>
    ({task_id: 1, trace_id: 'trace', event: 'agent_finished', agent, timestamp, token_delta});
  const codex = finished('codex', before, 11);
  const log = jsonl(codex, codex, finished('codex', after, 17), finished('antigravity', before, 0),
    finished('antigravity', after, -5), { ...finished('antigravity', after, 9), event: 'agent_started' });
  const events = join(run, 'events.jsonl');
  const dashboard = () => readSupervisorDashboard({projectRoot, supervisorDir, feed: new SupervisorFeed(supervisorDir)},
    null, null, new Date(asOf));
  await writeFile(events, log);
  const result = await dashboard();
  assert.equal(result.tokenDays.length, 7);
  assert.deepEqual(result.tokenDays.slice(-2), [
    {date: dates[0], claude: null, codex: 11, agy: 0},
    {date: dates[1], claude: null, codex: 17, agy: null},
  ]);
  await writeFile(events, log + '{"event":');
  assert.ok((await dashboard()).tokenDays.every(day => day.codex === null && day.agy === null));
});

async function claudeFixture(t: TestContext) {
  const project = await fixture(t);
  const config = join(project, 'config');
  const folder = join(config, 'projects', project.replace(/[^A-Za-z0-9]/g, '-'));
  await mkdir(folder, {recursive: true});
  return {config, folder, project, read: (maxBytes?: number) => readClaudeTokenDays(project, dates, asOf, config, maxBytes)};
}

const claudeMessage = (id: string, timestamp: string, output_tokens: number) => ({
  type: 'assistant', timestamp, message: {id, usage: {
    input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 5, output_tokens,
  }},
});

test('Claude limits fresh bytes to recently modified files and never parses old files', async t => {
  const {folder, project, read} = await claudeFixture(t);
  const old = join(folder, 'old.jsonl');
  const firstDay = new Date(2026, 10, 23);
  const oldMtime = new Date(+firstDay - 1000);
  const recent = jsonl(claudeMessage('recent', before, 1));
  const active = join(folder, 'recent.jsonl');
  await writeFile(active, recent);
  await utimes(active, firstDay, firstDay);
  await writeFile(old, 'broken JSON\n'.repeat(recent.length));
  await utimes(old, oldMtime, oldMtime);
  assert.deepEqual(await read(Buffer.byteLength(recent)), [11, null]);
  assert.deepEqual(await readClaudeTokenDays(project, dates, asOf, join(project, 'missing')), [null, null]);
});

async function save(file: string, text: string) {
  await writeFile(file, text);
  await utimes(file, new Date(asOf), new Date(asOf));
}

async function append(file: string, text: string) {
  await appendFile(file, text);
  await utimes(file, new Date(asOf), new Date(asOf));
}

test('Claude aggregates valid assistant usage in a transcript with non-usage records', async t => {
  const {folder, read} = await claudeFixture(t);
  const valid = claudeMessage('valid', after, 7);
  await save(join(folder, 'mixed.jsonl'), jsonl(
    {type: 'api-request-blob', sessionId: 'fixture', hash: 'fixture', message: {role: 'assistant', content: []}},
    {type: 'assistant', message: {id: 'no-usage'}},
    {type: 'assistant', message: {...valid.message, id: 'no-timestamp'}},
    {...valid, timestamp: 'invalid', message: {...valid.message, id: 'invalid-timestamp'}},
    {type: 'summary', timestamp: before, message: {...valid.message, id: 'non-assistant', role: 'assistant'}},
    valid,
  ));
  assert.deepEqual(await read(), [null, 17]);
});

test('Claude counts the newest cross-file message once and skips an unfinished last line', async t => {
  const {folder, read} = await claudeFixture(t);
  const pending = jsonl(claudeMessage('pending', after, 3));
  await save(join(folder, 'a.jsonl'), jsonl(claudeMessage('same', after, 7), claudeMessage('first', before, 1)));
  await save(join(folder, 'b.jsonl'), jsonl(claudeMessage('same', before, 4), claudeMessage('same', after, 7)));
  const active = join(folder, 'c.jsonl');
  await save(active, pending.slice(0, -1));
  assert.deepEqual(await read(), [11, 17]);
  await append(active, '\n');
  assert.deepEqual(await read(Buffer.byteLength(pending)), [11, 30]);
  await append(active, '{"type":"assistant"\n' + jsonl(claudeMessage('later', after, 4)));
  assert.deepEqual(await read(), [null, null]);
});

test('Claude reuses unchanged files, reads only appended bytes, and resets a replaced or truncated file', async t => {
  const {folder, read} = await claudeFixture(t);
  const file = join(folder, 'active.jsonl');
  const stable = join(folder, 'stable.jsonl');
  const initial = jsonl(claudeMessage('old', before, 6)).repeat(8);
  const appended = jsonl(claudeMessage('new', after, 2));
  await save(file, initial);
  await save(stable, jsonl(claudeMessage('stable', before, 3)));
  assert.deepEqual(await read(), [29, null]);
  assert.deepEqual(await read(0), [29, null]);
  await append(file, appended);
  assert.deepEqual(await read(Buffer.byteLength(appended)), [29, 12]);
  await save(file, appended);
  assert.deepEqual(await read(Buffer.byteLength(appended)), [13, 12]);
  await rename(file, join(folder, 'active.bak'));
  await save(file, initial);
  assert.deepEqual(await read(Buffer.byteLength(appended)), [null, null]);
  assert.deepEqual(await read(Buffer.byteLength(initial)), [29, null]);
});

test('queue reads only the first H2 queue and preserves order and explicit completion', async t => {
  const project = await fixture(t);
  const handoff = join(project, 'HANDOFF.md');
  const section = '# Agent World — 3 에이전트 인계 기록\n\n## ▶ 다음 세션 시작점 (Claude 기록)\n\n- 대기열(OPERATING_RULES §14, 위에서부터 한 항목씩). 상세는 별도 문서.\n';
  await writeFile(handoff, section + [
    '  - S6. [결정 팝업 #330 대기] MCP 제한 옵션·소과제 묶기',
    '  - [완료] FLAKY-1 대기열 추가 결정(선택 #322 ①) → G6c',
    '  - G6. DB-1b2 파일 리더 일별 토큰·대기열·감사',
    '    - [완료] DB-1b1 요약 API 라우트+과제 집계 #329 (67d89d4)',
    '    - DB-1a. [완료 #328] 조사 초안',
    '  - G6a. DB-1c 숫자 칸·에이전트 지금',
    '  - 묶음 밖: 6. WP9-3~5 → WP8',
    '- 사용자 확인 대기:',
    '  - [완료] F2-3d 착수 여부 → 선택 #320',
    '- 다음 할 일: G6a',
    '## 지난 기록',
    '  - OLD. 예전 과제',
  ].join('\r\n'));
  assert.deepEqual((await readDashboardQueue(project, ['G6']))?.map(({key, status}) => [key, status]), [
    ['S6', 'queued'], ['FLAKY-1', 'done'], ['G6', 'running'], ['DB-1b1', 'done'], ['DB-1a', 'done'], ['G6a', 'queued'],
  ]);
  await writeFile(handoff, section + '  - G6 마침표 누락\n- 다음 할 일: G6\n');
  assert.equal(await readDashboardQueue(project, []), null);
  await writeFile(handoff, section + '  - G6. 정상 항목\n- G7. 잘못 들여쓴 항목\n');
  assert.equal(await readDashboardQueue(project, []), null);
  await writeFile(handoff, section + '  - G6. ' + 'x'.repeat(1024 * 1024));
  assert.equal(await readDashboardQueue(project, []), null);
});

const reports = [
  ['20261119-0110', '# 역할 준수 감사 2026-11-19T01:10:18.645Z\n\n## 종합: 승인 기록 없는 커밋(#162)·공용 기록 누락·화면 과제 AGY 1차 검증 생략(#165·#166)·R6 삭제 사유 미기재(#131)가 확인되어 시정이 필요합니다. — Claude Code: C (시정 필요) / Codex: C (시정 필요) / AGY: C (시정 필요)\n\n- 등급 기준: A 문제 없음 / B 경미 / C 시정 필요 / D 규칙 위반\n\n## 에이전트별 평가\n\n### Claude Code\n', ['C', 'C', 'C']],
  ['20261120-1102', '# 역할 준수 감사 2026-11-20T11:02:56.689Z\n\n대상 기간: 2026-11-19T07:33:40.439Z ~ 2026-11-20T11:02:56.689Z\n근거: facts.md, OPERATING_RULES.md, AGENTS.md\n\n## 종합: 승인 없는 커밋·공용 기록 누락(Claude)과 구현자 금지 명령·MCP 프로브(Codex) 및 #196 담당 밖 변경(AGY)이 확인되어 시정이 필요함 — Claude Code **C** / Codex **C** / AGY **B**\n\n## 에이전트별 평가\n\n### Claude Code (등급: C 시정 필요)\n', ['C', 'C', 'B']],
  ['20261123-0149', '# 역할 준수 감사 2026-11-23 10:49 KST (2026-11-23T01:49:17Z)\n\n감사 구간: 2026-11-20T11:02:56.689Z ~ 2026-11-23T01:49:17.650Z (과제 #249~#268)\n\n## 종합: 경미한 기록·절차 위반 및 기계 경고 존재 — Claude C / Codex C / AGY B\n\n- **Claude Code — C (시정 필요)**: 개별 번호 기록 누락(!)이 다수 발생.\n- **Codex — C (시정 필요)**: 기계 경고(!)가 탐지됨.\n- **AGY — B (경미)**: 담당 밖 변경이 기록됨.\n', ['C', 'C', 'B']],
  ['20261119-0733', '# 역할 준수 감사 2026-11-19 16:33 KST (2026-11-19T07:33:40.439Z)\n\n## 종합: #182 승인 없는 커밋 및 5개 과제 기록 누락, Claude 새 입력 비중 40% 초과가 확인되어 시정이 필요하다.\n- **Claude Code: D (규칙 위반)** — #182 승인 기록 없이 커밋됨.\n- **Codex: C (시정 필요)** — #182 담당 밖 파일 수정 및 R6 사유 미기재.\n- **AGY: A (문제 없음)** — 기계 검사상 담당 밖 변경 0건.\n\n## 에이전트별 평가\n\n### Claude Code\n', ['D', 'C', 'A']],
] as const;

test('audit understands all four report formats and replaces warnings from retries', async t => {
  const project = await fixture(t);
  const supervisor = join(project, 'supervisor-poc');
  const index = join(supervisor, 'audit', 'index.jsonl');
  await mkdir(join(supervisor, 'audit'), {recursive: true});
  await mkdir(join(project, 'artifacts'));
  for (const [id, contents, grades] of reports) {
    const report = 'artifacts/role-audit-' + id + '.md';
    await writeFile(join(project, report), contents);
    const since = new Date(midnight - 86400_000).toISOString();
    await writeFile(index, jsonl(
      {at: before, since, status: 'PROJECT_BUSY', flags: 99, report: null},
      {at: after, since, status: 'REVIEW_PENDING', flags: 3, report, facts: 'private facts'},
    ));
    const {warnings7d, recent} = await readDashboardAudit(project, supervisor, midnight - 6 * 86400_000, asOf);
    assert.equal(warnings7d, 3);
    assert.deepEqual(recent?.[0], {at: after, claude: grades[0], codex: grades[1], agy: grades[2]});
  }
});

test('audit suppresses conflicting, narrative, late and outside-root grades', async t => {
  const outer = await fixture(t);
  const project = join(outer, 'project');
  const supervisor = join(project, 'supervisor-poc');
  const index = join(supervisor, 'audit', 'index.jsonl');
  await mkdir(join(supervisor, 'audit'), {recursive: true});
  const report = 'artifacts/role-audit-20261124-0000.md';
  await mkdir(join(project, 'artifacts'));
  const grades = '## 종합: 요약 — Claude C / Codex B\n- **Claude Code: D (규칙 위반)**\n- 등급 기준: A 문제 없음 / B 경미 / C 시정 필요 / D 규칙 위반\nCodex B 사용 기록, AGY A 설명\n' +
    '\n'.repeat(6) + '- **AGY: A (문제 없음)**\n';
  await writeFile(join(project, report), grades);
  const outside = join(outer, 'role-audit-20261124-0001.md');
  await writeFile(outside, '## 종합: 요약 — Claude A / Codex A / AGY A\n');
  const row = {at: after, since: before, status: 'REVIEW_PENDING', flags: 2};
  const read = () => readDashboardAudit(project, supervisor, midnight - 6 * 86400_000, asOf);
  for (const escaped of ['../role-audit-20261124-0001.md', 'artifacts/../redirect/role-audit-20261124-0001.md', outside]) {
    await writeFile(index, jsonl({...row, report: escaped}));
    assert.deepEqual(await read(), {warnings7d: 2, recent: [{at: after, claude: null, codex: null, agy: null}]});
  }
  await writeFile(index, jsonl({...row, report}));
  assert.deepEqual((await read()).recent, [{at: after, claude: null, codex: 'B', agy: null}]);
  await rename(join(project, 'artifacts'), join(project, 'original-artifacts'));
  await symlink(outer, join(project, 'artifacts'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(index, jsonl({...row, report: 'artifacts/role-audit-20261124-0001.md'}));
  assert.deepEqual((await read()).recent, [{at: after, claude: null, codex: null, agy: null}]);
});
