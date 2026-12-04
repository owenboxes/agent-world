import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const source = fileURLToPath(new URL('../', import.meta.url));
const slug = 'task-462';
const original = {id: 462, dir: slug, agent: 'codex', owns: ['src'], status: 'done'};
const rework = {...original, delegate: true, kind: 'rework', status: 'queued'};
const verify = {...original, agent: 'agy', delegate: true, kind: 'verify', status: 'delegated', owns: ['src', 'qa.mjs']};
const other = {...rework, id: 463, dir: 'other'};
const block = {task: 462, dir: slug, owns: ['src'], reason: 'QA_DELEGATED', kind: 'rework'};
const otherBlock = {...block, task: 463, dir: 'other'};

function fixture(t) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'cancel-delegation-'));
  t.after(() => fs.rmSync(project, {recursive: true, force: true, maxRetries: 5}));
  const live = path.join(project, 'supervisor-poc'), next = path.join(live, 'next');
  const dir = path.join(next, slug);
  fs.mkdirSync(path.join(dir, 'run'), {recursive: true});
  fs.mkdirSync(next, {recursive: true});
  fs.mkdirSync(path.join(live, 'locks'));
  for (const file of ['dispatch.mjs', 'queue.mjs']) fs.copyFileSync(path.join(source, file), path.join(next, file));
  const queue = path.join(next, 'queue.json');
  const state = {items: [rework, original, verify, other], running: [], blocked: [block, otherBlock],
    done: [461], failed: [], interrupted: [], extra: {preserve: true}};
  const write = () => fs.writeFileSync(queue, JSON.stringify(state) + '\n');
  write();
  const run = (...args) => {
    const result = spawnSync(process.execPath, [path.join(next, 'dispatch.mjs'), 'cancel-delegation', slug, ...args], {
      cwd: project, encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    assert.ifError(result.error);
    return result;
  };
  return {live, next, dir, queue, state, write, run, read: () => JSON.parse(fs.readFileSync(queue, 'utf8'))};
}

test('cancel-delegation switches rework to verify and preserves other fields and tasks', t => {
  const f = fixture(t), before = fs.readFileSync(f.queue);
  const result = f.run('--to', 'verify');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.read(), {...f.state, items: [original, {...verify, status: 'queued'}, other],
    blocked: [{...block, kind: 'verify'}, otherBlock]});
  assert.deepEqual(fs.readFileSync(path.join(f.dir, 'run/queue-before-cancel.json')), before);
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /#462 위임 취소\(verify로 전환\).*제거 1.*변경 1.*백업 .*task-462\/run\/queue-before-cancel.json/);
  assert.match(lines[1], /dispatch run-next agy/);
});

test('cancel-delegation fully cancels only queued and delegated items and the target QA block', t => {
  const f = fixture(t);
  const finished = {...rework, status: 'done'};
  const unrelatedBlock = {...block, reason: 'NEEDS_USER'};
  f.state.items.push(finished);
  f.state.blocked.push(unrelatedBlock);
  f.write();
  const before = fs.readFileSync(f.queue);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.read(), {...f.state, items: [original, other, finished], blocked: [otherBlock, unrelatedBlock]});
  assert.deepEqual(fs.readFileSync(path.join(f.dir, 'run/queue-before-cancel.json')), before);
  assert.equal(result.stdout.trim().split(/\r?\n/).length, 1);
  assert.match(result.stdout, /#462 위임 취소\(완전\).*제거 2.*변경 0/);
});

test('cancel-delegation numbers subsequent backups without overwriting', t => {
  const f = fixture(t), first = fs.readFileSync(f.queue);
  assert.equal(f.run('--to', 'verify').status, 0);
  const second = fs.readFileSync(f.queue);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(path.join(f.dir, 'run/queue-before-cancel.json')), first);
  assert.deepEqual(fs.readFileSync(path.join(f.dir, 'run/queue-before-cancel-2.json')), second);
  assert.match(result.stdout, /queue-before-cancel-2.json/);
});

for (const [name, prepare, args, reason] of [
  ['no QA block', f => { f.state.blocked = [otherBlock]; }, [], /QA_DELEGATED/],
  ['task lock', f => fs.writeFileSync(path.join(f.live, 'locks/lane.json'), JSON.stringify({task: 462})), [], /잠금/],
  ['running delegation', f => { f.state.items[0] = {...rework, status: 'running'}; }, [], /running/],
  ['running lane delegation', f => { f.state.running.push({...rework, status: 'running'}); }, ['--to', 'verify'], /running/],
  ['verify block', f => { f.state.blocked[0] = {...block, kind: 'verify'}; }, ['--to', 'verify'], /rework/],
  ['missing verify item', f => { f.state.items = [rework, original, other]; }, ['--to', 'verify'], /verify/],
  ['backup failure', f => { fs.rmSync(path.join(f.dir, 'run'), {recursive: true}); fs.writeFileSync(path.join(f.dir, 'run'), 'file'); }, [], /파일|백업/],
]) {
  test('cancel-delegation rejects ' + name + ' without changing queue bytes', t => {
    const f = fixture(t);
    prepare(f);
    f.write();
    const before = fs.readFileSync(f.queue);
    const result = f.run(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr.trimEnd(), /[\r\n]/);
    assert.match(result.stderr, reason);
    assert.deepEqual(fs.readFileSync(f.queue), before);
    if (fs.statSync(path.join(f.dir, 'run')).isDirectory()) assert.deepEqual(fs.readdirSync(path.join(f.dir, 'run')), []);
  });
}

test('cancel-delegation rejects invalid options without changing queue bytes', t => {
  const f = fixture(t), before = fs.readFileSync(f.queue);
  for (const args of [['--to'], ['--to', 'rework'], ['--unknown'], ['--to', 'verify', 'extra']]) {
    const result = f.run(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(fs.readFileSync(f.queue), before);
  }
});
