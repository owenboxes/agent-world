import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';

const next = fileURLToPath(new URL('../', import.meta.url));
const modules = ['dispatch.mjs', 'supervisor.mjs', 'queue.mjs', 'qa-report.mjs',
  'qa-static-check.mjs', 'check-output.mjs', 'codex-report.mjs', 'review-brief.mjs'];
const spec = {id: 731, name: 'same-task', title: 'Project isolation', agent: 'agy',
  prompt: 'RISK: mid — Verify isolated project fixtures only.', owns: ['src/example.txt'], checks: []};
const stopped = 'MP_FIXTURE_STOP_BEFORE_SUPERVISOR';

function fixture(t, staged = false) {
  const temporary = fs.realpathSync(os.tmpdir());
  const base = fs.mkdtempSync(path.join(temporary, 'aw-mp-project-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(base)), temporary);
    fs.rmSync(base, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  });
  // Stop new after validation/createTask, before any Supervisor or agent can start.
  const preload = path.join(base, 'no-children.mjs');
  fs.writeFileSync(preload, `import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  cp[method] = () => { throw Error('${stopped}'); };
}
syncBuiltinESMExports();
`);
  const project = name => {
    const root = path.join(base, name);
    const here = path.join(root, 'supervisor-poc', ...(staged ? ['next'] : []));
    fs.mkdirSync(here, {recursive: true});
    fs.mkdirSync(path.join(root, 'shared'));
    for (const file of modules) fs.copyFileSync(path.join(next, file), path.join(here, file));
    fs.copyFileSync(path.resolve(next, '../../shared/model-settings.mjs'), path.join(root, 'shared/model-settings.mjs'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
    const specFile = path.join(root, 'spec.json');
    const writeSpec = value => fs.writeFileSync(specFile, JSON.stringify(value));
    writeSpec(spec);
    const run = (...args) => {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href,
        path.join(here, 'dispatch.mjs'), ...args], {
        cwd: root, encoding: 'utf8', timeout: 10000, windowsHide: true,
      });
      assert.ifError(result.error);
      return result;
    };
    return {root, here, specFile, writeSpec, run, index: path.join(here, 'tasks.jsonl'),
      taskDir: path.join(here, spec.name), queue: path.join(here, 'queue.json')};
  };
  return {base, a: project('project-a'), b: project('project-b')};
}

function snapshot(dir) {
  return Object.fromEntries(fs.readdirSync(dir, {recursive: true, withFileTypes: true})
    .map(entry => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(dir, file), entry.isDirectory() ? null : fs.readFileSync(file).toString('base64')];
    }).sort(([a], [b]) => a.localeCompare(b)));
}

function create(project) {
  const check = project.run('check', project.specFile);
  assert.equal(check.status, 0, check.stderr);
  const result = project.run('new', project.specFile);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr.trim(), stopped);
  const task = JSON.parse(fs.readFileSync(path.join(project.taskDir, 'task.json'), 'utf8'));
  assert.equal(path.resolve(project.taskDir, task.project), project.root);
  const entries = fs.readFileSync(project.index, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(entries.map(({task, dir, action}) => ({task, dir, action})),
    [{task: spec.id, dir: spec.name, action: 'created'}]);
  return task;
}

for (const staged of [false, true]) {
  test(`MP projects isolate same task ID/name and index (${staged ? 'next' : 'operational'} layout)`, t => {
    const {a, b} = fixture(t, staged);
    const beforeB = snapshot(b.root);
    create(a);
    assert.deepEqual(snapshot(b.root), beforeB);
    const beforeA = snapshot(a.root);
    create(b);
    assert.deepEqual(snapshot(a.root), beforeA);
    for (const project of [a, b]) {
      const indexes = Object.keys(snapshot(project.root)).filter(file => path.basename(file) === 'tasks.jsonl');
      assert.deepEqual(indexes, [path.relative(project.root, project.index)]);
    }
  });
}

test('MP queue reservations conflict locally and leave the other project unchanged', async t => {
  const {a, b} = fixture(t);
  const qa = await import(pathToFileURL(path.join(a.here, 'queue.mjs')).href);
  const qb = await import(pathToFileURL(path.join(b.here, 'queue.mjs')).href);
  const req = {id: spec.id, dir: spec.name, agent: spec.agent, owns: spec.owns};
  for (const existing of [false, true]) {
    if (existing) qb.withQueue(b.here, () => {});
    const before = snapshot(b.root);
    qa.withQueue(a.here, state => { state.running = [{...req, pid: process.pid}]; });
    assert.deepEqual(snapshot(b.root), before);
    assert.equal(qb.startConflict(qb.readQueue(b.here), req, 2), null);
    assert.equal(qa.startConflict(qa.readQueue(a.here), req, 2).reason, 'duplicate');
    assert.equal(qa.startConflict(qa.readQueue(a.here), {...req, id: 732, dir: 'other-task', agent: 'codex'}, 2).reason, 'owns-overlap');
    assert.equal(fs.existsSync(path.join(a.here, 'queue.lock')), false);
    assert.equal(fs.existsSync(path.join(b.here, 'queue.lock')), false);
  }
});

test('MP lane hashes and tidy lock reads stay within each project', t => {
  const {a, b} = fixture(t);
  const tasks = [create(a), create(b)];
  const source = fs.readFileSync(path.join(next, 'supervisor.mjs'), 'utf8');
  assert.ok(source.includes("const proj = typeof task.project === 'string' ? path.resolve(base, task.project) : null;"));
  assert.ok(source.includes("const lockDir = path.join(here, 'locks');"));
  assert.ok(source.includes("const lockHash = createHash('sha1').update(proj.toLowerCase()).digest('hex').slice(0, 16);"));
  assert.ok(source.includes("const lockPath = path.join(lockDir, lockHash + '-' + req.agent + '.json');"));
  const locks = [a, b].map((project, i) => {
    const proj = path.resolve(project.taskDir, tasks[i].project);
    const hash = createHash('sha1').update(proj.toLowerCase()).digest('hex').slice(0, 16);
    return path.join(project.here, 'locks', hash + '-' + spec.agent + '.json');
  });
  assert.notEqual(path.basename(locks[0]), path.basename(locks[1]));
  for (const [i, project] of [a, b].entries()) {
    assert.equal(path.dirname(locks[i]), path.join(project.root, 'supervisor-poc', 'locks'));
  }
  fs.mkdirSync(path.dirname(locks[0]));
  fs.writeFileSync(locks[0], JSON.stringify({task: spec.id, dir: a.taskDir, pid: process.pid}));
  const lockBytes = fs.readFileSync(locks[0]);
  const tidyA = a.run('tidy');
  assert.equal(tidyA.status, 0, tidyA.stderr);
  assert.ok(tidyA.stdout.includes(path.basename(locks[0])));
  const beforeA = snapshot(a.root);
  const tidyB = b.run('tidy');
  assert.equal(tidyB.status, 0, tidyB.stderr);
  assert.doesNotMatch(tidyB.stdout, /실행 중 잠금/);
  assert.ok(!fs.readFileSync(path.join(b.here, 'run/tidy-last.md'), 'utf8').includes(path.basename(locks[0])));
  assert.deepEqual(snapshot(a.root), beforeA);
  assert.deepEqual(fs.readFileSync(locks[0]), lockBytes);
  assert.equal(fs.existsSync(path.dirname(locks[1])), false);
});

test('MP uninstalled project rejects new with one line and creates no task or index', t => {
  const {a, b} = fixture(t);
  fs.unlinkSync(path.join(a.root, 'shared/model-settings.mjs'));
  const beforeA = snapshot(a.root), beforeB = snapshot(b.root);
  const result = a.run('new', a.specFile);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr.trim(), /shared\/model-settings\.mjs/);
  assert.doesNotMatch(result.stderr.trim(), /[\r\n]/);
  assert.equal(fs.existsSync(a.taskDir), false);
  assert.equal(fs.existsSync(a.index), false);
  assert.deepEqual(snapshot(a.root), beforeA);
  assert.deepEqual(snapshot(b.root), beforeB);
});

test('MP new rejects traversal, absolute paths and both name separators without escaping', t => {
  const {base, a, b} = fixture(t);
  for (const name of ['../x', path.join(base, 'absolute-escape'),
    path.join(base, 'absolute-escape').replaceAll('\\', '/'), 'nested/x', 'nested\\x']) {
    a.writeSpec({...spec, name});
    const before = snapshot(base);
    const result = a.run('new', a.specFile);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /name:/);
    assert.ok(!result.stderr.includes(stopped));
    const after = snapshot(base);
    delete before[path.relative(base, a.queue)];
    delete after[path.relative(base, a.queue)];
    assert.deepEqual(after, before);
    assert.equal(fs.existsSync(a.index), false);
    assert.equal(fs.existsSync(b.index), false);
    assert.equal(fs.existsSync(path.join(base, 'absolute-escape')), false);
    assert.equal(fs.existsSync(path.join(a.root, 'x')), false);
    assert.equal(fs.existsSync(path.join(a.here, 'nested')), false);
  }
});
