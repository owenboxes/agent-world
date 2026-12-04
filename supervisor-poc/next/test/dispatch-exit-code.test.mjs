import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const next = fileURLToPath(new URL('../', import.meta.url));

function sandbox(t) {
  const project = fs.mkdtempSync(path.join(next, 't6-fixtures', 'tmp-dispatch-exit-'));
  t.after(() => fs.rmSync(project, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const here = path.join(project, 'supervisor-poc', 'next');
  const runDir = path.join(here, 'fixture', 'run');
  const agent = path.join(here, 't6-fixtures', 'agent.mjs');
  const home = path.join(project, 'home');
  const appdata = path.join(home, 'appdata');
  const modelSettings = path.join('shared', 'model-settings.mjs');
  const index = path.join(here, 'tasks.jsonl');
  for (const dir of [runDir, path.dirname(agent), path.join(project, 'shared'), appdata]) {
    fs.mkdirSync(dir, {recursive: true});
  }
  fs.copyFileSync(path.join(next, '../..', modelSettings), path.join(project, modelSettings));
  for (const file of ['queue.mjs', 'dispatch.mjs', 'supervisor.mjs', 'qa-report.mjs', 'qa-static-check.mjs', 'check-output.mjs',
    'codex-report.mjs', 'review-brief.mjs', 't6-fixtures/agent.mjs']) {
    fs.copyFileSync(path.join(next, file), path.join(here, file));
  }
  const id = 991233;
  fs.writeFileSync(path.join(here, 'fixture', 'task.json'), JSON.stringify({
    id, title: 'dispatch exit fixture', project: '../../..', agent: 'codex', owns: [], checks: [],
  }));
  const {size, mtimeMs} = fs.statSync(path.join(project, modelSettings));
  const state = {before: [[modelSettings, size + ':' + mtimeMs]], cfgBefore: [null, null, null, null],
    baseCount: 0, tid: null, rework: 0};
  fs.writeFileSync(path.join(runDir, 'state.json'), JSON.stringify(state));
  fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify({task: id, status: 'INTERRUPTED'}));
  fs.writeFileSync(index, JSON.stringify({task: id, action: 'new', status: 'INTERRUPTED'}) + '\n');
  return {
    writeCheckpoint() {
      fs.writeFileSync(path.join(runDir, 'checkpoint.json'), JSON.stringify({
        ...state, stage: 'Codex 실행', pid: 0, at: '2026-11-23T00:00:00Z',
      }));
    },
    lockProject() {
      const lockDir = path.join(here, 'locks');
      const hash = createHash('sha1').update(project.toLowerCase()).digest('hex').slice(0, 16);
      fs.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, hash + '.json'), JSON.stringify({pid: process.pid, task: id + 1}));
    },
    entries: () => fs.readFileSync(index, 'utf8').trim().split('\n').map(JSON.parse),
    queue: () => JSON.parse(fs.readFileSync(path.join(here, 'queue.json'), 'utf8')),
    run(action) {
      const result = spawnSync(process.execPath, [path.join(here, 'dispatch.mjs'), action, 'fixture'], {
        cwd: project, encoding: 'utf8', timeout: 20000, windowsHide: true,
        env: {...process.env, APPDATA: appdata, USERPROFILE: home, HOME: home,
          SUPERVISOR_TEST_AGENT: agent, SUPERVISOR_FIXTURE_PROJECT: project, SUPERVISOR_FIXTURE_EDITS: '[]'},
      });
      assert.ifError(result.error);
      return result;
    },
  };
}

for (const [action, code, reason] of [
  ['verify', 2, /task\.verify가 없습니다/],
  ['recheck', 3, /PROJECT_BUSY/],
  ['recover', 2, /checkpoint 없음/],
]) {
  test('dispatch ' + action + ' propagates Supervisor exit ' + code + ' without indexing', t => {
    const s = sandbox(t);
    if (action === 'recheck') s.lockProject();
    const before = s.entries();
    const result = s.run(action);
    assert.match(result.stderr, reason);
    assert.equal(result.status, code, result.stdout + result.stderr);
    assert.ok(result.stderr.includes('종료 코드 ' + code));
    assert.deepEqual(s.entries(), before);
    if (action === 'recover') assert.equal(s.queue().items.some(item => item.status === 'start_rejected'), false);
  });
}

test('dispatch recover indexes one result when Supervisor exits 0', t => {
  const s = sandbox(t);
  s.writeCheckpoint();
  const before = s.entries();
  const result = s.run('recover');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const after = s.entries();
  assert.equal(after.length, before.length + 1);
  assert.deepEqual(after.slice(0, -1), before);
  assert.equal(after.at(-1).action, 'recover');
  assert.equal(after.at(-1).status, 'INTERRUPTED');
});
