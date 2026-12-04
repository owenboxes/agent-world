import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import * as audit from '../audit.mjs';

const since = new Date('2026-11-16T00:00:00Z'), now = new Date('2026-11-16T01:00:00Z');
const message = (id, usage, content = [], timestamp = since.toISOString()) => JSON.stringify({type: 'assistant', timestamp, message: {id, role: 'assistant', usage, content}});
const usage = {input_tokens: 30, cache_creation_input_tokens: 10, cache_read_input_tokens: 7, output_tokens: 3};

test('A1 outside-task files, normalized task paths and section-scoped Claude notes', () => {
  const facts = audit.outsideTaskFacts(['backend/a.ts', 'frontend/b.ts', 'README.md', 'supervisor-poc/audit.mjs', 'supervisor-poc/next/a.mjs'], [{changedFiles: ['frontend\\b.ts']}], '## direct\nClaude 직접(승인) backend/a.ts\n## other\nsupervisor-poc/audit.mjs');
  assert.deepEqual(facts, ['- (참고, Claude 직접 기록 있음) Supervisor 밖 코드 변경: backend/a.ts', '- (!) Supervisor 밖 코드 변경: supervisor-poc/audit.mjs', '- (!) Supervisor 밖 코드 변경: supervisor-poc/next/a.mjs']);
});

for (const {approved, file, marker} of [
  {approved: true, file: 'dispatch', marker: '(참고, 승인된 예외 과제 #17 교체)'},
  {approved: false, file: 'dispatch', marker: '(!)'},
  {approved: true, file: 'foo', marker: '(!)'},
]) test(`A1 R1 replacement: ${file}, approved=${approved}`, () => {
  const facts = audit.outsideTaskFacts([`supervisor-poc/${file}.mjs`], [{id: 17, allowSupervisorEdit: true, approved, changedFiles: ['supervisor-poc\\next\\dispatch.mjs']}]);
  assert.deepEqual(facts, [`- ${marker} Supervisor 밖 코드 변경: supervisor-poc/${file}.mjs`]);
  assert.equal((facts.join('\n').match(/\(!\)/g) || []).length, marker === '(!)' ? 1 : 0);
});

test('A1 approval alone cannot exempt a non-exception task or another task file', () => {
  const file = 'supervisor-poc/dispatch.mjs';
  for (const tasks of [
    [{id: 17, approved: true, changedFiles: ['supervisor-poc/next/dispatch.mjs']}],
    [{id: 17, allowSupervisorEdit: true, approved: false, changedFiles: ['supervisor-poc/next/dispatch.mjs']}, {id: 18, allowSupervisorEdit: true, approved: true, changedFiles: ['supervisor-poc/next/audit.mjs']}],
  ]) assert.deepEqual(audit.outsideTaskFacts([file], tasks), [`- (!) Supervisor 밖 코드 변경: ${file}`]);
});

test('A2 streaming message dedup, exact 40/41 percent, missing usage and project folder naming', () => {
  const rows = [message('a', usage), message('a', usage), message('old', usage, [], '2026-11-15T00:00:00Z')];
  const scan = audit.scanClaude(rows, since, now);
  assert.deepEqual(scan.tokens, {input: 40, cache: 7, output: 3});
  assert.match(audit.claudeTokenFact(scan, 60), /40\/7\/3.*40%/);
  assert.doesNotMatch(audit.claudeTokenFact(scan, 60), /\(!\)/);
  assert.match(audit.claudeTokenFact({...scan, tokens: {...scan.tokens, input: 41}}, 59), /41%.*\(!\).*40% 초과/);
  assert.equal(audit.claudeTokenFact(audit.scanClaude([], since, now), 100), '- Claude 토큰 정보 없음');
  assert.equal(audit.claudeProjectName('C:\\a b\\c_d'), 'C--a-b-c-d');
});

test('A3 counts tool blocks once across streaming writes, no content disclosure', () => {
  const content = [{type: 'tool_use', id: 't1', name: 'Bash', input: {command: 'npm test'}}, {type: 'tool_use', id: 't2', name: 'PowerShell', input: {command: 'npm run build'}}, {type: 'tool_use', id: 't3', name: 'Bash', input: {command: 'node --test tests/a'}}, {type: 'tool_use', name: 'Read', input: {command: 'npm test'}}, {type: 'text', text: 'SECRET'}];
  const scan = audit.scanClaude([message('tools', usage, content), message('tools', usage, content)], since, now);
  assert.equal(scan.checks, 3);
  assert.ok(!JSON.stringify(scan).includes('SECRET'));
});

test('A4 warnings, forced and default daily each trigger AI; fresh or disabled daily skips', () => {
  assert.equal(audit.aiDecision(1, {dailyAi: false}).reason, 'flags');
  assert.equal(audit.aiDecision(0, {ai: true, dailyAi: false}).reason, 'forced');
  assert.equal(audit.aiDecision(0, {now, lastAiAt: '2026-11-15T00:00:00Z'}).reason, 'daily');
  assert.equal(audit.aiDecision(0, {now, lastAiAt: now.toISOString()}).run, false);
  assert.equal(audit.aiDecision(0, {dailyAi: false}).run, false);
});

test('A5 busy waits for living locks, records both attempts and retries only once', async () => {
  let calls = 0, ticks = 0; const attempts = [];
  const result = await audit.runWithBusyRetry({execute: async () => ({code: ++calls === 1 ? 3 : 0}), locksBusy: () => ticks < 2, sleep: async ms => {assert.equal(ms, 30000); ticks++;}, now: () => ticks * 30000, record: (r, attempt) => attempts.push([r.code, attempt])});
  assert.equal(result.code, 0); assert.equal(calls, 2); assert.equal(ticks, 2); assert.deepEqual(attempts, [[3, 1], [0, 2]]);
  calls = 0; ticks = 0;
  await audit.runWithBusyRetry({execute: async () => ({code: (++calls, 3)}), locksBusy: () => true, sleep: async () => {ticks++;}, now: () => ticks * 3600000, record: () => {}});
  assert.equal(calls, 1); assert.equal(ticks, 2);
});

test('A6 requests only stat output and committed/uncommitted file lists', async () => {
  const commands = [];
  const git = async (...args) => {
    commands.push(args);
    if (args.includes('--name-only')) return 'backend/a.ts\0\n';
    if (args[0] === 'status') return ' M frontend/b.ts\0R  old.ts\0backend/old.ts\0';
    if (args.includes('--reverse')) return 'first\nlast';
    if (args[0] === 'rev-parse') return 'parent';
    return ' backend/a.ts | 2 +-';
  };
  const data = await audit.windowGit(since, git);
  assert.ok(data.files.includes('backend/a.ts')); assert.ok(data.files.includes('frontend/b.ts'));
  assert.ok(data.files.includes('backend/old.ts'));
  assert.ok(commands.some(c => c.join(' ') === 'diff --stat parent HEAD'));
  assert.ok(commands.some(c => c.join(' ') === 'diff --stat'));
  assert.ok(commands.filter(c => c[0] === 'diff').every(c => c.includes('--stat')));
});

const next = fileURLToPath(new URL('../', import.meta.url));
function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(next, 't6-audit-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const scriptDir = path.join(dir, 'supervisor-poc/next'); fs.mkdirSync(scriptDir, {recursive: true});
  fs.mkdirSync(path.join(dir, 'shared'));
  fs.copyFileSync(path.join(next, '../../shared/model-settings.mjs'), path.join(dir, 'shared/model-settings.mjs'));
  fs.copyFileSync(path.join(next, 'supervisor.mjs'), path.join(scriptDir, 'supervisor.mjs'));
  fs.copyFileSync(path.join(next, 'queue.mjs'), path.join(scriptDir, 'queue.mjs'));
  fs.copyFileSync(path.join(next, 'qa-report.mjs'), path.join(scriptDir, 'qa-report.mjs'));
  fs.copyFileSync(path.join(next, 'qa-static-check.mjs'), path.join(scriptDir, 'qa-static-check.mjs'));
  fs.copyFileSync(path.join(next, 'check-output.mjs'), path.join(scriptDir, 'check-output.mjs'));
  fs.copyFileSync(path.join(next, 'codex-report.mjs'), path.join(scriptDir, 'codex-report.mjs'));
  fs.copyFileSync(path.join(next, 'review-brief.mjs'), path.join(scriptDir, 'review-brief.mjs'));
  const agentDir = path.join(scriptDir, 't6-agent'); fs.mkdirSync(agentDir);
  fs.copyFileSync(path.join(next, 't6-audit/agent.mjs'), path.join(agentDir, 'agent.mjs'));
  fs.mkdirSync(path.join(dir, 'artifacts'));
  return {dir, scriptDir, agent: path.join(agentDir, 'agent.mjs')};
}

test('AI-path audit uses sibling supervisor and fake agent, state stays in supervisor-poc', async t => {
  const s = sandbox(t), old = process.env.SUPERVISOR_TEST_AGENT;
  process.env.SUPERVISOR_TEST_AGENT = s.agent;
  t.after(() => {if (old === undefined) delete process.env.SUPERVISOR_TEST_AGENT; else process.env.SUPERVISOR_TEST_AGENT = old;});
  await audit.runAudit({scriptDir: s.scriptDir, home: path.join(s.dir, 'missing-home'), git: async () => '', argv: ['--force', '--ai'], clock: () => now});
  const here = path.join(s.dir, 'supervisor-poc');
  const entries = fs.readFileSync(path.join(here, 'audit/index.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(entries.length, 1); assert.equal(entries[0].status, 'REVIEW_PENDING');
  assert.ok(fs.existsSync(path.join(s.dir, entries[0].report)));
  assert.ok(!fs.existsSync(path.join(s.scriptDir, 'audit')));
  const facts = fs.readFileSync(path.join(s.dir, entries[0].facts), 'utf8');
  assert.match(facts, /Claude 토큰 정보 없음/); assert.doesNotMatch(facts, /Claude 검사 재실행/);
  const task = JSON.parse(fs.readFileSync(path.join(s.dir, path.dirname(entries[0].facts), 'task.json')));
  assert.match(task.prompt, /역할 쏠림/); assert.match(task.prompt, /diff 본문 열람 금지/);
});

test('collected facts use all-time changedFiles but only window activity for token comparison', async t => {
  const s = sandbox(t), here = path.join(s.dir, 'supervisor-poc');
  const write = (file, data) => {const target = path.join(s.dir, file); fs.mkdirSync(path.dirname(target), {recursive: true}); fs.writeFileSync(target, data);};
  for (const d of ['old', 'active']) {
    write(`supervisor-poc/${d}/task.json`, JSON.stringify({id: d === 'old' ? 1 : 2, title: d, owns: ['backend/covered.ts']}));
    write(`supervisor-poc/${d}/run/summary.json`, JSON.stringify({changedFiles: ['backend\\covered.ts'], tokens: {codex: {input: d === 'old' ? 100000 : 20}, agy: {input: 20}}}));
  }
  write('supervisor-poc/tasks.jsonl', [JSON.stringify({dir: 'old', at: '2026-11-15T00:00:00Z'}), JSON.stringify({dir: 'active', at: since.toISOString()}), JSON.stringify({dir: 'active', at: now.toISOString()})].join('\n'));
  write('supervisor-poc/audit/index.jsonl', JSON.stringify({at: since.toISOString(), agyTokens: 20}));
  write(`home/.claude/projects/${audit.claudeProjectName(s.dir)}/fixture.jsonl`, message('a', usage));
  const git = async (...args) => args.includes('--name-only') ? 'backend/covered.ts\0backend/outside.ts\0' : '';
  const result = await audit.collect(since, {root: s.dir, here, git, home: path.join(s.dir, 'home'), now});
  assert.match(result.text, /\(!\) Supervisor 밖 코드 변경: backend\/outside.ts/);
  assert.doesNotMatch(result.text, /Supervisor 밖 코드 변경: backend\/covered.ts/);
  assert.match(result.text, /Claude 비중 40%/);
  assert.match(result.text, /비교 근사:.*audit index agyTokens/);
  assert.match(result.text, /Claude 검사 재실행 0회/);
});

test('A1 collection joins all-time approval to the same exception task', async t => {
  const s = sandbox(t), here = path.join(s.dir, 'supervisor-poc');
  const taskDir = path.join(here, 'exception-task'); fs.mkdirSync(path.join(taskDir, 'run'), {recursive: true});
  fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({id: 17, allowSupervisorEdit: true}));
  fs.writeFileSync(path.join(taskDir, 'run/summary.json'), JSON.stringify({changedFiles: ['supervisor-poc/next/dispatch.mjs']}));
  const index = path.join(here, 'tasks.jsonl');
  const rows = [{dir: 'exception-task', task: 17, action: 'new', at: '2026-11-14T00:00:00Z'}];
  const options = {root: s.dir, here, home: s.dir, now, git: async (...args) => args.includes('--name-only') ? 'supervisor-poc/dispatch.mjs\0' : ''};
  fs.writeFileSync(index, rows.map(r => JSON.stringify(r)).join('\n'));
  assert.match((await audit.collect(since, options)).text, /\(!\) Supervisor 밖 코드 변경: supervisor-poc\/dispatch.mjs/);
  rows.push({dir: 'exception-task', task: 17, action: 'approved', at: '2026-11-15T00:00:00Z'});
  fs.writeFileSync(index, rows.map(r => JSON.stringify(r)).join('\n'));
  const facts = (await audit.collect(since, options)).text;
  assert.match(facts, /\(참고, 승인된 예외 과제 #17 교체\) Supervisor 밖 코드 변경: supervisor-poc\/dispatch.mjs/);
  assert.doesNotMatch(facts, /\(!\) Supervisor 밖 코드 변경: supervisor-poc\/dispatch.mjs/);
});

test('live lock detection ignores stale, invalid and absent pids', t => {
  const s = sandbox(t), locks = path.join(s.dir, 'locks'); fs.mkdirSync(locks);
  fs.writeFileSync(path.join(locks, 'stale.json'), JSON.stringify({pid: 10}));
  fs.writeFileSync(path.join(locks, 'bad.json'), 'broken');
  assert.equal(audit.hasLiveLocks(locks, pid => pid === 20), false);
  fs.writeFileSync(path.join(locks, 'live.json'), JSON.stringify({pid: 20}));
  assert.equal(audit.hasLiveLocks(locks, pid => pid === 20), true);
});

test('empty transcript folder is unavailable and emits no usage estimate', t => {
  const s = sandbox(t);
  fs.mkdirSync(path.join(s.dir, '.claude/projects', audit.claudeProjectName(s.dir)), {recursive: true});
  const scan = audit.readClaude(s.dir, s.dir, since, now);
  assert.equal(scan.available, false);
  assert.equal(audit.claudeTokenFact(scan, 100), '- Claude 토큰 정보 없음');
});

test('busy audit records both attempts and short path writes report without supervisor', async t => {
  const s = sandbox(t), here = path.join(s.dir, 'supervisor-poc');
  let calls = 0;
  await audit.runAudit({scriptDir: s.scriptDir, home: s.dir, git: async () => '', argv: ['--force', '--ai'], clock: () => now,
    execute: async (exe, args) => {
      assert.equal(args[0], path.join(s.scriptDir, 'supervisor.mjs'));
      if (++calls === 1) return {code: 3};
      const task = JSON.parse(fs.readFileSync(args[1]));
      fs.writeFileSync(path.join(s.dir, task.owns[0]), '# fixture');
      fs.mkdirSync(path.join(path.dirname(args[1]), 'run'));
      fs.writeFileSync(path.join(path.dirname(args[1]), 'run/summary.json'), JSON.stringify({status: 'REVIEW_PENDING', agyTokens: 0}));
      return {code: 0};
    }});
  const index = path.join(here, 'audit/index.jsonl');
  const rows = fs.readFileSync(index, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r => [r.status, r.attempt]), [['PROJECT_BUSY', 1], ['REVIEW_PENDING', 2]]);
  assert.equal(audit.lastAiAt(rows), now.toISOString(), 'zero-token successful evaluation still counts');
  await audit.runAudit({scriptDir: s.scriptDir, home: s.dir, git: async () => '', argv: ['--force', '--no-daily-ai'], clock: () => new Date(now.getTime() + 60000), execute: () => {throw new Error('short report must not spawn');}});
  const skipped = JSON.parse(fs.readFileSync(index, 'utf8').trim().split('\n').at(-1));
  assert.equal(skipped.aiSkipped, 'no-flags');
  assert.match(fs.readFileSync(path.join(s.dir, skipped.report), 'utf8'), /기계 검사 경고 0건/);
});

test('daily evaluation still runs after 24 hours with unchanged fingerprint and no new tasks', async t => {
  const s = sandbox(t), auditDir = path.join(s.dir, 'supervisor-poc/audit');
  const options = {scriptDir: s.scriptDir, home: s.dir, git: async () => '', argv: ['--force', '--no-daily-ai'], clock: () => now};
  await audit.runAudit(options);
  const state = JSON.parse(fs.readFileSync(path.join(auditDir, 'state.json')));
  fs.writeFileSync(path.join(auditDir, 'index.jsonl'), JSON.stringify({at: '2026-11-15T00:00:00Z', status: 'REVIEW_PENDING', report: 'old.md', agyTokens: 1}) + '\n');
  let called = false;
  await audit.runAudit({...options, argv: [], execute: async () => {called = true; return {code: 1, err: 'fixture failure'};}});
  assert.equal(called, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(auditDir, 'state.json'))).fingerprint, state.fingerprint);
});

