import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const next = fileURLToPath(new URL('../', import.meta.url));

function fixture(t, entries = []) {
  const project = fs.mkdtempSync(path.join(next, 't6-fixtures', 'tmp-tidy-'));
  t.after(() => fs.rmSync(project, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const supervisor = path.join(project, 'supervisor-poc');
  const here = path.join(supervisor, 'next');
  const locks = path.join(supervisor, 'locks'), index = path.join(here, 'tasks.jsonl');
  fs.mkdirSync(here, {recursive: true});
  fs.mkdirSync(locks);
  fs.copyFileSync(path.join(next, 'dispatch.mjs'), path.join(here, 'dispatch.mjs'));
  fs.copyFileSync(path.join(next, 'queue.mjs'), path.join(here, 'queue.mjs'));
  const history = entries.map(entry => JSON.stringify(entry)).join('\n');
  fs.writeFileSync(index, history);
  const run = () => {
    const result = spawnSync(process.execPath, [path.join(here, 'dispatch.mjs'), 'tidy'], {
      cwd: project, encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.trimEnd().split(/\r?\n/).length <= 10, result.stdout);
    assert.equal(fs.readFileSync(index, 'utf8'), history);
    return result.stdout.trimEnd();
  };
  return {project, locks, run, report: () => fs.readFileSync(path.join(supervisor, 'run', 'tidy-last.md'), 'utf8')};
}

test('tidy reports answered choices only as missing records, plus popup candidates and locks', t => {
  const entries = [
    {task: 380, dir: 'closed-choice', action: 'choice-answered', status: 'CHOICE_ANSWERED', choice: 1},
    {task: 380, dir: 'closed-choice', action: 'closed', status: 'CHOICE_ANSWERED'},
    {task: 381, dir: 'approved-in-range', action: 'approved', status: 'APPROVED'},
    {task: 382, dir: 'recorded-choice', action: 'choice-answered', status: 'CHOICE_ANSWERED', choice: 1},
    {task: 384, dir: 'open-choice', action: 'choice-answered', status: 'CHOICE_ANSWERED', choice: 2},
    {task: 385, dir: 'waiting-choice', action: 'choice-asked', status: 'CHOICE_PENDING'},
    {task: 386, dir: 'waiting-approval', action: 'new', status: 'VERIFY_PENDING'},
    {task: 386, dir: 'waiting-approval', action: 'review', critical: 0, important: 0},
    {task: 387, dir: 'recorded', action: 'approved', status: 'APPROVED'},
    {task: 388, dir: 'waiting-review', action: 'new', status: 'REVIEW_PENDING'},
  ];
  const f = fixture(t, entries);
  fs.writeFileSync(path.join(f.project, 'HANDOFF.md'), '#387 #3840\n');
  fs.writeFileSync(path.join(f.project, 'HANDOFF_ARCHIVE.md'), '#380~#383\n');
  fs.writeFileSync(path.join(f.locks, 'note.txt'), 'note');
  fs.writeFileSync(path.join(f.locks, 'current.json'), JSON.stringify({pid: process.pid, task: 389, dir: 'current'}));
  const output = f.run();
  assert.match(output, /CHOICE_PENDING 1개.*#385/);
  assert.match(output, /승인 대기 1개.*#386/);
  assert.match(output, /^기록 누락.*#384.*$/m);
  assert.match(output, /승인 팝업 가림 — run\/으로 옮기기.*note\.txt/);
  assert.match(output, /실행 중.*current\.json/);
  assert.doesNotMatch(output, /#380\b|#381\b|#382\b|#387\b|#388\b|답 받은 선택 미정리|dispatch choice/);
  assert.equal(output.match(/#384\b/g)?.length, 1);
  const report = f.report();
  assert.match(report, /## 기록 누락\r?\n- #384 open-choice/);
  assert.match(report, /waiting-approval/);
  assert.doesNotMatch(report, /recorded-choice|답 받은 선택 미정리|dispatch choice/);
  assert.equal(fs.readFileSync(path.join(f.project, 'HANDOFF.md'), 'utf8'), '#387 #3840\n');
  assert.deepEqual(fs.readdirSync(f.locks).sort(), ['current.json', 'note.txt']);
});

test('tidy shows at most five per line and keeps each full list in the report', t => {
  const f = fixture(t, Array.from({length: 7}, (_, i) => ({
    task: i + 1, dir: `waiting-${i + 1}`, action: 'choice-asked', status: 'CHOICE_PENDING',
  })));
  for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(f.locks, `note-${i}.txt`), 'note');
  const output = f.run();
  assert.match(output, /^CHOICE_PENDING 7개: #1, #2, #3, #4, #5 외 2건$/m);
  assert.doesNotMatch(output, /#6\b|#7\b/);
  const lockLine = output.split('\n').find(line => line.includes('승인 팝업 가림'));
  assert.equal(lockLine.match(/note-\d\.txt/g)?.length, 5);
  assert.match(lockLine, /외 1건$/);
  const report = f.report();
  assert.match(report, /#7 waiting-7/);
  assert.equal(report.match(/note-\d\.txt/g)?.length, 6);
  assert.doesNotMatch(report, /외 \d+건/);
});

test('tidy looks at the last 40 distinct tasks and writes an empty report when all are resolved', t => {
  const entries = [{task: 1, dir: 'old-choice', action: 'choice-answered', status: 'CHOICE_ANSWERED', choice: 1}];
  for (let task = 2; task <= 41; task++) entries.push({task, dir: 'task-' + task, action: 'closed', status: 'NEEDS_USER'});
  entries.push(
    {task: 41, dir: 'task-41', action: 'review', critical: 0, important: 0},
    {task: 41, dir: 'task-41', action: 'rework', status: 'VERIFY_PENDING'},
  );
  const f = fixture(t, entries);
  fs.writeFileSync(path.join(f.project, 'HANDOFF.md'), '#2~#41\n');
  assert.equal(f.run(), '정리할 것 없음');
  assert.match(f.report(), /정리할 것 없음/);
});
