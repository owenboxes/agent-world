import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import * as dispatch from '../dispatch.mjs';
import {appServer, runCli, launch, nonce} from './approval-fixture.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(fileURLToPath(new URL('../approval-fixture-', import.meta.url)));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}));
  const write = (file, value) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const here = path.join(root, 'supervisor-poc/next');
  fs.mkdirSync(here, {recursive: true});
  fs.copyFileSync(fileURLToPath(new URL('../dispatch.mjs', import.meta.url)), path.join(here, 'dispatch.mjs'));
  fs.copyFileSync(fileURLToPath(new URL('../queue.mjs', import.meta.url)), path.join(here, 'queue.mjs'));
  write('owned.txt', 'verified');
  const task = {id: 7, project: '../../..', allowSupervisorEdit: true};
  const summary = {task: 7, status: 'REVIEW_PENDING', changedFiles: ['owned.txt'], fileHashes: {
    'owned.txt': createHash('sha256').update('verified').digest('hex'), 'gone.txt': null}};
  const save = () => {
    write('supervisor-poc/next/job/task.json', task);
    write('supervisor-poc/next/job/run/summary.json', summary);
  };
  save();
  const index = path.join(here, 'tasks.jsonl');
  const contents = () => fs.existsSync(index) ? fs.readFileSync(index, 'utf8') : '';
  const cli = (...args) => runCli(here, args);
  return {root, here, write, task, summary, save, index, contents, cli};
}

test('digest uses the app canonical JSON with unordered keys and null values', () => {
  const expected = createHash('sha256').update('{"a.txt":null,"z.txt":"' + 'c'.repeat(64) + '"}').digest('hex');
  assert.equal(dispatch.hashDigestOf({'z.txt': 'c'.repeat(64), 'a.txt': null}), expected);
  for (const hashes of [undefined, null, [], 'bad', {x: 1}, {x: 'bad'}, {x: 'c'.repeat(64) + '\n'}]) assert.equal(dispatch.hashDigestOf(hashes), null);
});

test('endpoint and nonce validation reject malformed values including trailing newlines', t => {
  const f = fixture(t);
  for (const port of [1, 65535]) {
    f.write('data/app-endpoint.json', {port, launch});
    assert.deepEqual(dispatch.readAppEndpoint(f.root), {port, launch});
  }
  for (const value of [null, [], {port: 0, launch}, {port: 1.5, launch}, {port: '4310', launch},
    {port: 4310, launch: launch + '\n'}, {port: 4310, launch: 123}]) {
    f.write('data/app-endpoint.json', value);
    assert.equal(dispatch.readAppEndpoint(f.root), null);
  }
  assert.deepEqual(dispatch.userApprovalErrors({ok: true, nonce: nonce + '\n'}, [], 7), ['승인 기록 재사용']);
  for (const response of [null, [], {ok: 1}, {ok: false}]) assert.deepEqual(dispatch.userApprovalErrors(response, [], 7), ['앱 확인 실패']);
});

test('review writes exactly the review fields, without status or exception', async t => {
  const f = fixture(t);
  for (const status of ['VERIFY_PENDING', 'REVIEW_PENDING']) {
    f.summary.status = status; f.save();
    const r = await f.cli('review', 'job', '--important', '2', '--critical', '0');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim().split('\n').length, 1);
    const row = JSON.parse(f.contents().trim().split('\n').at(-1));
    assert.ok(Number.isFinite(Date.parse(row.at)));
    assert.deepEqual({...row, at: undefined}, {at: undefined, task: 7, dir: 'job', action: 'review', critical: 0, important: 2});
  }
  const original = f.contents();
  for (const args of [[], ['--critical', '0'], ['--important', '0'],
    ...['-1', '1.5', 'NaN', '9007199254740993', '0\n', '0\r'].map(n => ['--critical', n, '--important', '0']),
    ['--critical', '0', '--critical', '0', '--important', '0'], ['--critical', '0', '--important', '0', '--extra']]) {
    assert.equal((await f.cli('review', 'job', ...args)).status, 2, JSON.stringify(args));
    assert.equal(f.contents(), original);
  }
  for (const status of ['APPROVED', 'FAIL', 'RUNNING', undefined]) {
    f.summary.status = status; f.save();
    assert.equal((await f.cli('review', 'job', '--critical', '0', '--important', '0')).status, 2);
    assert.equal(f.contents(), original);
  }
});

test('manual approval sends only the task binding and records app evidence, including backfill', async t => {
  const f = fixture(t);
  const requests = [];
  let serial = 0;
  await appServer(t, f.root, async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({method: req.method, url: req.url, type: req.headers['content-type'], body: JSON.parse(body)});
    res.end(JSON.stringify({ok: true, nonce: String(++serial).padStart(32, '0')}));
  });
  for (const flags of [[], ['--backfill']]) {
    const r = await f.cli('approve', 'job', ...flags);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /커밋 대상\(변경 기록\): owned.txt/);
    const row = JSON.parse(f.contents().trim().split('\n').at(-1));
    assert.deepEqual(row.userApproval, {launch, nonce: String(serial).padStart(32, '0'), verified: true});
    assert.equal(row.exception, 'supervisor-edit');
    assert.equal(row.backfill, flags.length ? true : undefined);
    assert.equal(Object.hasOwn(row, 'hashMismatch'), false);
  }
  for (const req of requests) assert.deepEqual(req, {method: 'POST', url: '/api/supervisor/user-approval/verify', type: 'application/json',
    body: {task: 7, dir: 'job', hashDigest: dispatch.hashDigestOf(f.summary.fileHashes)}});
});

for (const mode of ['denied', 'backfill', 'down', 'missing', 'bad-json', 'bad-port', 'bad-launch', 'large-endpoint',
  'reused', 'invalid-nonce', 'edited', 'missing-hashes', 'invalid-hashes', 'incomplete-hashes', 'nonpending', 'needs-qa',
  'non200', 'invalid-json', 'large-body', 'timeout', 'edited-during-request']) {
  test('manual approval refuses without changing task or index: ' + mode, async t => {
    const f = fixture(t);
    let calls = 0;
    const {server, endpoint} = await appServer(t, f.root, (_req, res) => {
      calls++;
      if (mode === 'edited-during-request') f.write('owned.txt', 'edited');
      if (mode === 'timeout') return;
      if (mode === 'non200') res.statusCode = 403;
      res.end(mode === 'invalid-json' ? '{bad' : mode === 'large-body' ? ' '.repeat(4097) :
        JSON.stringify(['denied', 'backfill'].includes(mode) ? {ok: false, reason: 'NOT_FOUND'} : {ok: true, nonce: mode === 'invalid-nonce' ? 'bad' : nonce}));
    });
    if (mode === 'down') await new Promise(resolve => server.close(resolve));
    if (mode === 'missing') fs.unlinkSync(path.join(f.root, 'data/app-endpoint.json'));
    if (mode === 'bad-json') f.write('data/app-endpoint.json', '{bad');
    if (mode === 'bad-port') f.write('data/app-endpoint.json', {...endpoint, port: 65536});
    if (mode === 'bad-launch') f.write('data/app-endpoint.json', {...endpoint, launch: 'bad'});
    if (mode === 'large-endpoint') f.write('data/app-endpoint.json', ' '.repeat(1025));
    if (mode === 'edited') f.write('owned.txt', 'edited');
    if (mode === 'missing-hashes') delete f.summary.fileHashes;
    if (mode === 'invalid-hashes') f.summary.fileHashes = {x: 1};
    if (mode === 'incomplete-hashes') f.summary.fileHashes = {};
    if (mode === 'nonpending') f.summary.status = 'APPROVED';
    if (mode === 'needs-qa') { f.summary.status = 'VERIFY_PENDING'; f.task.verify = {}; }
    f.save();
    f.write('supervisor-poc/next/tasks.jsonl', JSON.stringify({task: 8, dir: 'other', action: 'approved', userApproval: {nonce: mode === 'reused' ? nonce : 'd'.repeat(32)}}) + '\n');
    const original = f.contents(), taskBefore = fs.readFileSync(path.join(f.here, 'job/task.json'), 'utf8');
    const summaryBefore = fs.readFileSync(path.join(f.here, 'job/run/summary.json'), 'utf8');
    const r = await f.cli('approve', 'job', ...(mode === 'backfill' ? ['--backfill'] : []));
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(f.contents(), original);
    assert.equal(fs.readFileSync(path.join(f.here, 'job/task.json'), 'utf8'), taskBefore);
    assert.equal(fs.readFileSync(path.join(f.here, 'job/run/summary.json'), 'utf8'), summaryBefore);
    if (['edited', 'missing-hashes', 'invalid-hashes', 'incomplete-hashes', 'nonpending', 'needs-qa'].includes(mode)) assert.equal(calls, 0);
    if (mode.startsWith('edited')) assert.match(r.stderr, /검증 후 파일 변경: owned.txt/);
    if (mode.endsWith('hashes')) assert.match(r.stderr, /검증본 해시 없음/);
    if (['denied', 'backfill'].includes(mode)) assert.match(r.stderr, /앱 서명 승인 없음\(NOT_FOUND\).*#7/s);
    if (['reused', 'invalid-nonce'].includes(mode)) assert.match(r.stderr, /승인 기록 재사용/);
    if (['down', 'non200', 'invalid-json', 'large-body', 'timeout'].includes(mode)) assert.match(r.stderr, /앱 확인 실패/);
    if (['missing', 'bad-json', 'bad-port', 'bad-launch', 'large-endpoint'].includes(mode)) assert.match(r.stderr, /앱이 실행 중이 아님/);
  });
}
