import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const next = fileURLToPath(new URL('../', import.meta.url));
const slug = 'close-task';
const summary = {task: 165, status: 'NEEDS_USER'};
const spec = {id: summary.task};

function fixture(t) {
  const fixtures = path.join(next, 't6-fixtures');
  const project = fs.mkdtempSync(path.join(fixtures, 'tmp-close-'));
  assert.equal(path.dirname(path.resolve(project)), path.resolve(fixtures));
  t.after(() => fs.rmSync(project, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const here = path.join(project, 'supervisor-poc', 'next'), dir = path.join(here, slug);
  const summaryFile = path.join(dir, 'run', 'summary.json'), taskFile = path.join(dir, 'task.json');
  const checkpoint = path.join(dir, 'run', 'checkpoint.json'), index = path.join(here, 'tasks.jsonl');
  fs.mkdirSync(path.dirname(summaryFile), {recursive: true});
  for (const file of ['queue.mjs', 'dispatch.mjs', 'supervisor.mjs', 'qa-report.mjs', 'qa-static-check.mjs', 'check-output.mjs']) {
    fs.copyFileSync(path.join(next, file), path.join(here, file));
  }
  fs.writeFileSync(taskFile, JSON.stringify(spec));
  fs.writeFileSync(summaryFile, JSON.stringify(summary));
  const record = (action, target = slug) => fs.appendFileSync(index, JSON.stringify({dir: target, action}) + '\n');
  record('new');
  const run = (...args) => {
    const result = spawnSync(process.execPath, [path.join(here, 'dispatch.mjs'), 'close', ...args], {
      cwd: project, encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    assert.ifError(result.error);
    return result;
  };
  return {dir, run, record, index, taskFile, summaryFile, checkpoint};
}

test('close appends one record and leaves the task and run files alone', t => {
  const f = fixture(t);
  f.record('approved', 'different-task');
  f.record('closed');
  f.record('rework');
  const before = fs.readFileSync(f.index, 'utf8');
  const reason = 'x'.repeat(200);
  const result = f.run(f.dir, '--reason', reason);
  assert.equal(result.status, 0, result.stderr);
  const after = fs.readFileSync(f.index, 'utf8');
  assert.ok(after.startsWith(before));
  const lines = after.slice(before.length).split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[1], '');
  const {at, ...entry} = JSON.parse(lines[0]);
  assert.ok(Number.isFinite(Date.parse(at)));
  assert.deepEqual(entry, {task: summary.task, dir: slug, action: 'closed', status: summary.status, reason});
  assert.equal(fs.readFileSync(f.taskFile, 'utf8'), JSON.stringify(spec));
  assert.equal(fs.readFileSync(f.summaryFile, 'utf8'), JSON.stringify(summary));
  assert.deepEqual(fs.readdirSync(path.dirname(f.summaryFile)), ['summary.json']);
});

test('live close releases only the QA question block created by next finish', t => {
  const project = fs.mkdtempSync(path.join(next, 't6-fixtures', 'tmp-close-'));
  t.after(() => fs.rmSync(project, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const live = path.join(project, 'supervisor-poc'), staged = path.join(live, 'next');
  const dir = path.join(live, slug), choice = slug + '-qa';
  fs.mkdirSync(path.join(dir, 'run'), {recursive: true});
  fs.mkdirSync(staged);
  for (const file of ['dispatch.mjs', 'queue.mjs']) {
    fs.copyFileSync(path.join(next, '..', file), path.join(live, file));
    fs.copyFileSync(path.join(next, file), path.join(staged, file));
  }
  const read = file => JSON.parse(fs.readFileSync(path.join(live, file), 'utf8'));
  const write = (file, value) => fs.writeFileSync(path.join(live, file), JSON.stringify(value) + '\n');
  const original = {...summary, qaFailure: true};
  const originBlock = {task: 165, reason: 'NEEDS_USER', owns: ['src'], evidence: 'QA failed'};
  write(slug + '/task.json', {...spec, owns: ['src']});
  write(slug + '/run/summary.json', original);
  write('tasks.jsonl', {task: 165, dir: slug, action: 'run', status: 'NEEDS_USER'});
  write('queue.json', {blocked: [originBlock], failed: [165], items: [], running: [], interrupted: [], done: []});
  const run = (base, ...args) => {
    const result = spawnSync(process.execPath, [path.join(base, 'dispatch.mjs'), ...args], {
      cwd: project, encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  };
  run(staged, 'finish', slug);
  assert.deepEqual(read('queue.json').blocked.map(entry => entry.task), [165, 166]);
  run(live, 'close', choice, '--reason', '대화 결정');
  assert.deepEqual(read('queue.json').blocked, [originBlock]);
  assert.deepEqual(read('queue.json').failed, [165]);
  assert.deepEqual(read(slug + '/run/summary.json'), original);
  const entries = () => fs.readFileSync(path.join(live, 'tasks.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const {at, ...closed} = entries().at(-1);
  assert.deepEqual(closed, {task: 166, dir: choice, action: 'closed', status: 'CHOICE_PENDING', reason: '대화 결정'});
  run(staged, 'finish', slug);
  assert.deepEqual(read('queue.json').blocked, [originBlock]);
  assert.equal(entries().filter(entry => entry.action === 'choice-asked').length, 1);
});

const valid = ['--reason', 'Superseded by another task'];
for (const [name, prepare, flags, error] of [
  ['missing task', f => fs.unlinkSync(f.taskFile), [valid], /task\.json/],
  ['missing summary', f => fs.unlinkSync(f.summaryFile), [valid], /summary\.json/],
  ['invalid reason', () => {}, [[], ['--reason'], ['--reason', '   '], ['--reason', 'x'.repeat(201)],
    ['--reason', 'two\nlines'], ['--reason', 'two\rlines'], ['--reason', 'two\u2028lines']], /--reason/],
  ['checkpoint present', f => fs.writeFileSync(f.checkpoint, '{}'), [valid], /RUNNING/],
  ['already approved', f => { f.record('approved'); f.record('run'); }, [valid], /승인/],
  ['already closed', f => { f.record('closed'); f.record('review'); }, [valid], /닫힘/],
]) {
  test('close rejects ' + name, t => {
    const f = fixture(t);
    prepare(f);
    const before = fs.readFileSync(f.index, 'utf8');
    for (const args of flags) {
      const result = f.run(slug, ...args);
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout, '');
      const message = result.stderr.trimEnd();
      assert.doesNotMatch(message, /[\r\n]/);
      assert.match(message, error);
      assert.equal(fs.readFileSync(f.index, 'utf8'), before);
    }
  });
}
