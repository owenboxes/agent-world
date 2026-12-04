import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import * as dispatch from '../dispatch.mjs';
import * as audit from '../audit.mjs';

const good = () => ({task: {agent: 'codex', prompt: 'RISK: low — fixture'}, risk: 'low', summary: {fileHashes: {}, status: 'REVIEW_PENDING', checks: [{pass: true}]}, setting: {enabled: true}, review: {critical: 0, important: 0}, indexEntries: []});
test('auto approval excludes QA skipped by a user choice', () => {
  const input = good();
  input.summary.qaSkipped = {choiceTask: 8};
  assert.deepEqual(dispatch.autoApproveErrors(input), ['QA 생략(사용자 확인 필요)']);
});

test('auto approval rejects every gate independently and collects reasons', () => {
  assert.deepEqual(dispatch.autoApproveErrors(good()), []);
  const cases = [
    {setting: null}, {setting: '{bad'}, {setting: {enabled: 1}},
    {summary: {fileHashes: {}, status: 'APPROVED', checks: [{pass: true}]}},
    {summary: {fileHashes: {}, status: 'VERIFY_PENDING', checks: [{pass: true}]}, task: {verify: {}}},
    {summary: {fileHashes: {}, status: 'REVIEW_PENDING', checks: [{pass: 1}]}},
    {summary: {fileHashes: {}, status: 'REVIEW_PENDING', checks: [null]}},
    {summary: {fileHashes: {}, status: 'REVIEW_PENDING', checks: []}},
    {summary: {fileHashes: {}, status: 'REVIEW_PENDING'}},
    {task: {verify: {}}}, {review: null}, {review: {critical: 1, important: 0}},
    {review: {critical: 0, important: 1}}, {indexEntries: [{exception: 'other'}]},
    {indexEntries: [{exception: null}]}, {indexEntries: [{bootstrap: true}]},
  ];
  for (const patch of cases) assert.ok(dispatch.autoApproveErrors({...good(), ...patch}).length, JSON.stringify(patch));
  assert.deepEqual(dispatch.autoApproveErrors({...good(), summary: {fileHashes: {}, status: 'VERIFY_PENDING', checks: [{pass: true}]}}), []);
  assert.deepEqual(dispatch.autoApproveErrors({...good(), task: {agent: 'agy'}, summary: {fileHashes: {}, status: 'REVIEW_PENDING', checks: []}}), []);
  assert.deepEqual(dispatch.autoApproveErrors({...good(), task: {verify: {}}, summary: {...good().summary, qa: {verdict: 'PASS'}}}), []);
  assert.ok(dispatch.autoApproveErrors({...good(), setting: null, review: null, indexEntries: [{exception: 'other'}]}).length >= 3);
});

function fixture(t) {
  const root = fs.mkdtempSync(fileURLToPath(new URL('../auto-fixture-', import.meta.url)));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}));
  const write = (name, value) => {
    const p = path.join(root, name);
    fs.mkdirSync(path.dirname(p), {recursive: true});
    fs.writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const scripts = path.join(root, 'supervisor-poc/next');
  fs.mkdirSync(scripts, {recursive: true});
  fs.copyFileSync(fileURLToPath(new URL('../dispatch.mjs', import.meta.url)), path.join(scripts, 'dispatch.mjs'));
  fs.copyFileSync(fileURLToPath(new URL('../queue.mjs', import.meta.url)), path.join(scripts, 'queue.mjs'));
  write('supervisor-poc/next/job/task.json', {id: 7, agent: 'codex', project: '../../..', prompt: 'RISK: low — fixture'});
  write('supervisor-poc/next/job/run/summary.json', {task: 7, ...good().summary});
  const index = path.join(scripts, 'tasks.jsonl');
  const cli = (...flags) => spawnSync(process.execPath, [path.join(scripts, 'dispatch.mjs'), 'approve', 'job', ...flags], {encoding: 'utf8', windowsHide: true});
  return {root, write, index, cli};
}

test('hashMismatches compares bytes and missing files and rejects outside paths', t => {
  const f = fixture(t);
  f.write('owned.txt', 'verified');
  const hash = createHash('sha256').update('verified').digest('hex');
  assert.deepEqual(dispatch.hashMismatches({'owned.txt': hash, 'missing.txt': null}, f.root), []);
  f.write('owned.txt', 'edited');
  assert.deepEqual(dispatch.hashMismatches({'owned.txt': hash}, f.root), ['owned.txt']);
  fs.unlinkSync(path.join(f.root, 'owned.txt'));
  assert.deepEqual(dispatch.hashMismatches({'owned.txt': hash}, f.root), ['owned.txt']);
  const outside = ['../x', 'a/../x', '..\\x', '/absolute', 'C:\\absolute', path.join(f.root, 'missing.txt')];
  assert.deepEqual(dispatch.hashMismatches(Object.fromEntries(outside.map(p => [p, null])), f.root), outside);
});

test('new automatic gates each report their reason; clean low/mid tasks pass', () => {
  assert.deepEqual(dispatch.autoApproveErrors({...good(), task: {...good().task, kind: 'direct'}}), ['직접 작업은 사용자 승인만']);
  for (const fileHashes of [undefined, null, [], 'bad']) {
    assert.deepEqual(dispatch.autoApproveErrors({...good(), summary: {...good().summary, fileHashes}}), ['검증본 해시 없음']);
  }
  assert.deepEqual(dispatch.autoApproveErrors({...good(), hashErrors: ['owned.txt']}), ['검증 후 파일 변경: owned.txt']);
  for (const file of [...dispatch.SECURITY_FILES.filter(p => p !== 'hooks/'), 'hooks/x.ts', 'Backend\\Server.ts', 'backend/server.ts (삭제)']) {
    assert.deepEqual(dispatch.autoApproveErrors({...good(), summary: {...good().summary, changedFiles: [file]}}), [`보안 핵심 파일 변경: ${file.replaceAll('\\', '/')}`]);
  }
  assert.deepEqual(dispatch.autoApproveErrors({...good(), risk: 'high'}), ['위험도 high']);
  assert.deepEqual(dispatch.autoApproveErrors({...good(), risk: null}), ['위험도 표시 없음']);
  for (const risk of ['low', 'mid']) assert.deepEqual(dispatch.autoApproveErrors({...good(), risk}), []);
  assert.deepEqual(dispatch.autoApproveErrors({...good(), setting: null, risk: 'high', hashErrors: ['x']}),
    ['자동 승인 꺼짐', '검증 후 파일 변경: x', '위험도 high']);
});

test('next-only Supervisor edits can be auto-approved unless high risk or bootstrap', () => {
  const input = {...good(), task: {allowSupervisorEdit: true}, indexEntries: [{exception: 'supervisor-edit'}],
    summary: {...good().summary, changedFiles: ['supervisor-poc\\next\\dispatch.mjs']}};
  assert.deepEqual(dispatch.autoApproveErrors(input), []);
  assert.deepEqual(dispatch.autoApproveErrors({...input, indexEntries: []}), []);
  assert.deepEqual(dispatch.autoApproveErrors({...input, risk: 'high'}), ['위험도 high']);
  assert.deepEqual(dispatch.autoApproveErrors({...input, indexEntries: [{exception: 'supervisor-edit', bootstrap: true}]}), ['제외 대상 과제']);
});

test('live Supervisor paths block auto approval of Supervisor edits', () => {
  const input = {...good(), task: {allowSupervisorEdit: true}, indexEntries: [{exception: 'supervisor-edit'}],
    summary: {...good().summary, changedFiles: ['supervisor-poc\\next\\dispatch.mjs', 'supervisor-poc/dispatch.mjs', 'Supervisor-POC\\audit.mjs']}};
  assert.deepEqual(dispatch.autoApproveErrors(input), ['운영 Supervisor 파일 변경: supervisor-poc/dispatch.mjs, Supervisor-POC/audit.mjs']);
});

test('CLI binds approvals to verified files and prints the recorded commit list', t => {
  const f = fixture(t);
  f.write('data/auto-approve.json', {enabled: true});
  f.write('owned.txt', 'verified');
  const changedFiles = ['owned.txt', 'old\\gone.txt (삭제)'];
  const summary = {task: 7, ...good().summary, changedFiles, fileHashes: {
    'owned.txt': createHash('sha256').update('verified').digest('hex'), 'old/gone.txt': null}};
  const save = () => f.write('supervisor-poc/next/job/run/summary.json', summary);
  save();
  const auto = ['--auto', '--review', 'critical=0,important=0'];
  let result = f.cli(...auto);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /커밋 대상\(변경 기록\): owned.txt, old\/gone.txt \(삭제\)/);
  const original = fs.readFileSync(f.index, 'utf8');
  f.write('owned.txt', 'edited');
  result = f.cli(...auto);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /검증 후 파일 변경: owned.txt/);
  assert.equal(fs.readFileSync(f.index, 'utf8'), original);
  result = f.cli();
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /검증 후 파일 변경: owned.txt/);
  assert.equal(fs.readFileSync(f.index, 'utf8'), original);
  delete summary.fileHashes; save();
  result = f.cli();
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /검증본 해시 없음/);
  assert.equal(fs.readFileSync(f.index, 'utf8'), original);
  const beforeFiles = fs.readFileSync(f.index, 'utf8');
  result = spawnSync(process.execPath, [path.join(f.root, 'supervisor-poc/next/dispatch.mjs'), 'files', 'job'], {encoding: 'utf8', windowsHide: true});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'owned.txt\nold/gone.txt (삭제)');
  assert.equal(fs.readFileSync(f.index, 'utf8'), beforeFiles);
});

test('CLI validates flags, setting size and gates without changing index', t => {
  const f = fixture(t);
  const valid = ['--auto', '--review', 'critical=0,important=0'];
  f.write('supervisor-poc/next/tasks.jsonl', '{"dir":"other","exception":"x"}\n');
  const original = fs.readFileSync(f.index, 'utf8');
  for (const setting of [undefined, '{bad', {enabled: false}, ' '.repeat(4096) + '{"enabled":true}']) {
    if (setting !== undefined) f.write('data/auto-approve.json', setting);
    const r = f.cli(...valid);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /자동 승인 거부:.*자동 승인 꺼짐/s);
    assert.equal(fs.readFileSync(f.index, 'utf8'), original);
  }
  f.write('data/auto-approve.json', {enabled: true});
  for (const flags of [
    ['--auto'], [...valid, '--backfill'], ['--auto', '--review'],
    ...['critical=-1,important=0', 'important=0,critical=0', 'critical=0.0,important=0', 'critical=0,important=0\n', 'critical=0,important=0,x=0', 'critical=1,important=0', 'critical=0,important=1', 'critical=9007199254740993,important=0'].map(v => ['--auto', '--review', v]),
    [...valid, '--unknown'], [...valid, 'extra'], ['--review', 'critical=0,important=0'],
  ]) {
    const r = f.cli(...flags);
    assert.equal(r.status, 2, JSON.stringify(flags));
    assert.equal(fs.readFileSync(f.index, 'utf8'), original);
  }
  const r = f.cli('--review', 'critical=0,important=0', '--auto');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /과제 #7 자동 승인 기록 \(리뷰 C0\/I0\)/);
  const row = JSON.parse(fs.readFileSync(f.index, 'utf8').trim().split('\n').at(-1));
  assert.deepEqual({...row, at: undefined}, {at: undefined, task: 7, dir: 'job', action: 'approved', status: 'APPROVED', auto: true, review: {critical: 0, important: 0}});
  f.write('supervisor-poc/next/tasks.jsonl', original + '{"dir":"job","exception":false}\n');
  assert.equal(f.cli(...valid).status, 2);
});

test('auto CLI rejects unreadable summaries with exit 2 and no index write', t => {
  const f = fixture(t);
  f.write('data/auto-approve.json', {enabled: true});
  f.write('supervisor-poc/next/job/run/summary.json', '{bad');
  const r = f.cli('--auto', '--review', 'critical=0,important=0');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /자동 승인 거부:/);
  assert.equal(fs.existsSync(f.index), false);
});

test('plain and backfill approvals require the app even with toggle off', t => {
  const f = fixture(t);
  for (const flags of [[], ['--backfill']]) {
    const r = f.cli(...flags);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /앱이 실행 중이 아님/);
  }
  assert.equal(fs.existsSync(f.index), false);
});

const at = '2026-11-16T01:00:00Z';
test('pure audit helpers distinguish approvals and validate historical toggle, review and exclusions', () => {
  const approval = {at, dir: 'job', action: 'approved', auto: true, review: {critical: 0, important: 2}};
  const on = {at: '2026-11-16T00:00:00Z', enabled: true};
  assert.deepEqual(audit.autoApprovalWarnings({approval, task: {}, indexEntries: [], logEntries: [on]}), []);
  assert.match(audit.approvalLine(approval), /\(자동 승인, 리뷰 C0\/I2\)/);
  assert.equal(audit.approvalLine({at, backfill: true}), `- 사용자 완료 승인 기록: ${at} (사후 기록)`);
  assert.equal(audit.approvalLine(null), '- 사용자 완료 승인 기록: 없음');
  for (const logEntries of [[], [{...on, enabled: false}], [{...on, at: '2026-11-17T00:00:00Z'}], [on, {at, enabled: false}]]) {
    assert.ok(audit.autoApprovalWarnings({approval, task: {}, indexEntries: [], logEntries}).includes('자동 승인 시각에 토글 꺼짐 기록'));
  }
  for (const review of [undefined, {}, {critical: -1, important: 0}, {critical: 0, important: '0'}]) {
    assert.ok(audit.autoApprovalWarnings({approval: {...approval, review}, task: {}, indexEntries: [], logEntries: [on]}).includes('리뷰 기록 없음'));
  }
  for (const patch of [{indexEntries: [{exception: 'other'}]}, {indexEntries: [{bootstrap: true}]}, {indexEntries: [{exception: ''}]}]) {
    assert.ok(audit.autoApprovalWarnings({approval, task: {}, indexEntries: [], logEntries: [on], ...patch}).includes('제외 대상 과제 자동 승인'));
  }
  assert.deepEqual(audit.autoApprovalWarnings({approval: {...approval, auto: false}}), []);
  assert.deepEqual(audit.approvalCounts([approval, {action: 'approved'}, {action: 'approved', backfill: true}, {action: 'new'}]), {user: 2, auto: 1});
});

test('audit fixtures read log defensively and show every auto approval even with no changes', async t => {
  const f = fixture(t);
  const rows = [
    {at: '2026-11-15T00:00:00Z', dir: 'job', action: 'approved'},
    {at, dir: 'job', action: 'approved', auto: true, review: {critical: 0, important: 0}},
    {at, dir: 'job', action: 'approved', auto: true},
    {at, dir: 'job', action: 'approved', backfill: true},
    {at, dir: 'job', action: 'created', exception: null},
    {at: '2026-11-18T00:00:00Z', dir: 'job', action: 'approved'},
  ];
  f.write('supervisor-poc/job/task.json', {id: 7, agent: 'agy', owns: []});
  f.write('supervisor-poc/tasks.jsonl', rows.map(JSON.stringify).join('\n'));
  const collect = () => audit.collect(new Date('2026-11-16T00:00:00Z'), {root: f.root, here: path.join(f.root, 'supervisor-poc'), home: f.root, now: new Date('2026-11-17T00:00:00Z'), git: async () => ''});
  let result = await collect();
  assert.match(result.text, /- 승인: 사용자 1건 · 자동 2건/);
  assert.equal((result.text.match(/\(!\) 자동 승인 시각에 토글 꺼짐 기록/g) || []).length, 2);
  f.write('data/auto-approve-log.jsonl', [
    '{bad', 'null', JSON.stringify({at, enabled: 'true'}),
    JSON.stringify({at: '2026-11-17T00:00:00Z', enabled: false}),
    JSON.stringify({at, enabled: true}), JSON.stringify({at: 'invalid', enabled: false}),
  ].join('\n'));
  result = await collect();
  assert.doesNotMatch(result.text, /\(!\) 자동 승인 시각에 토글 꺼짐 기록/);
  assert.match(result.text, /\(자동 승인, 리뷰 C0\/I0\)/);
  assert.match(result.text, /\(!\) 리뷰 기록 없음/);
  assert.equal((result.text.match(/\(!\) 제외 대상 과제 자동 승인/g) || []).length, 2);
  assert.match(result.text, /사용자 완료 승인 기록: .* \(사후 기록\)/);
});
