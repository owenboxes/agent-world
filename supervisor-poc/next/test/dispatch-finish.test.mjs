import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const next = fileURLToPath(new URL('../', import.meta.url));

function fixture(t, {
  status = 'PASS', title = '완료 요약', prompt = 'RISK: mid', files = ['src/main.js'], diff = '', live = false,
  summaryFields = {}, taskFields = {}, indexEntries = [],
} = {}) {
  const project = fs.mkdtempSync(path.join(next, 't6-fixtures', 'tmp-finish-'));
  t.after(() => fs.rmSync(project, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const here = path.join(project, 'supervisor-poc', 'next');
  const base = live ? path.dirname(here) : here;
  const dir = path.join(base, 'finish-task');
  fs.mkdirSync(here, {recursive: true});
  fs.mkdirSync(path.join(dir, 'run'), {recursive: true});
  fs.mkdirSync(path.join(project, 'data'));
  fs.copyFileSync(path.join(next, 'dispatch.mjs'), path.join(here, 'dispatch.mjs'));
  fs.copyFileSync(path.join(next, 'queue.mjs'), path.join(here, 'queue.mjs'));
  const inputs = [
    [path.join(project, 'data', 'auto-approve.json'), JSON.stringify({enabled: true})],
    [path.join(dir, 'task.json'), JSON.stringify({id: 389, title, prompt, owns: ['src/'], ...taskFields})],
    [path.join(dir, 'run', 'summary.json'), JSON.stringify({
      task: 389, status, rework: 1, changedFiles: files, fileHashes: Object.fromEntries(files.map(file => [file.replace(/ \(삭제\)$/, ''), null])),
      checks: [{name: 'npm test', pass: true, count: 42}, {name: 'npm run build', pass: true}],
      ...summaryFields,
    })],
    [path.join(dir, 'run', 'review.diff'), diff],
    [path.join(base, 'tasks.jsonl'), [
      {task: 389, dir: 'finish-task', action: 'new', status},
      {task: 389, dir: 'finish-task', action: 'review', critical: 0, important: 0},
      {task: 390, dir: 'other-task', action: 'review', critical: 1, important: 2},
      ...indexEntries,
    ].map(entry => JSON.stringify(entry)).join('\n') + '\n'],
  ];
  for (const [file, content] of inputs) fs.writeFileSync(file, content);
  const copyOrigin = (target, id) => {
    fs.mkdirSync(path.join(target, 'run'), {recursive: true});
    fs.writeFileSync(path.join(target, 'task.json'), JSON.stringify({id}));
    fs.copyFileSync(path.join(dir, 'run/summary.json'), path.join(target, 'run/summary.json'));
  };
  const run = (folder = dir, ...args) => {
    const result = spawnSync(process.execPath, [path.join(here, 'dispatch.mjs'), 'finish', folder, ...args], {
      cwd: project, encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.ok(result.stdout.trimEnd().split(/\r?\n/).length <= 10, result.stdout);
    return result;
  };
  return {dir, here, base, project, inputs, copyOrigin, run, report: name => fs.readFileSync(path.join(dir, 'run', name), 'utf8')};
}

const failedQa = {status: 'NEEDS_USER', summaryFields: {qaFailure: true}};
const qaSlug = 'finish-task-qa';
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const rows = file => fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);

test('finish records a live QA question only in the live copy and reserves existing live IDs', t => {
  const f = fixture(t, {...failedQa, live: true, taskFields: {owns: ['Src\\Main.js']}, files: ['unowned.js']});
  const liveIndex = path.join(f.base, 'tasks.jsonl'), nextIndex = path.join(f.here, 'tasks.jsonl');
  const liveQueue = path.join(f.base, 'queue.json'), nextQueue = path.join(f.here, 'queue.json');
  fs.mkdirSync(path.join(f.base, 'unindexed'));
  fs.writeFileSync(path.join(f.base, 'unindexed/task.json'), '{"id":410}');
  fs.writeFileSync(liveQueue, JSON.stringify({items: [{id: 420}], running: [], interrupted: [], done: [], failed: [],
    blocked: [{task: 430, reason: 'NEEDS_USER', owns: ['other.js']}]}));
  fs.writeFileSync(nextIndex, '{"task":900}\n');
  fs.writeFileSync(nextQueue, '{"done":[901]}\n');
  const result = f.run('finish-task');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /선택 팝업 #431 finish-task-qa/);
  assert.match(result.stdout, /node supervisor-poc\/dispatch\.mjs choice finish-task-qa/);
  assert.match(result.stdout, /node supervisor-poc\/dispatch\.mjs close finish-task-qa --reason /);
  assert.deepEqual(readJson(path.join(f.base, qaSlug, 'run/summary.json')), {task: 431, status: 'CHOICE_PENDING', kind: 'choice'});
  assert.deepEqual(rows(liveIndex).filter(row => row.action === 'choice-asked').map(row => [row.task, row.dir]), [[431, qaSlug]]);
  assert.deepEqual(readJson(liveQueue).blocked, [
    {task: 430, reason: 'NEEDS_USER', owns: ['other.js']},
    {task: 431, reason: 'CHOICE_PENDING', owns: ['src/main.js'], evidence: 'QA 원 과제 #389'},
  ]);
  assert.equal(fs.existsSync(path.join(f.here, qaSlug)), false);
  assert.equal(fs.readFileSync(nextIndex, 'utf8'), '{"task":900}\n');
  assert.equal(fs.readFileSync(nextQueue, 'utf8'), '{"done":[901]}\n');
});

test('finish prefers the next task for a shared slug and records only in next', t => {
  const f = fixture(t, failedQa);
  const live = path.dirname(f.here), liveIndex = path.join(live, 'tasks.jsonl');
  f.copyOrigin(path.join(live, 'finish-task'), 500);
  fs.writeFileSync(liveIndex, '{"task":500}\n');
  const result = f.run('finish-task');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /node supervisor-poc\/next\/dispatch\.mjs choice finish-task-qa/);
  assert.match(result.stdout, /node supervisor-poc\/next\/dispatch\.mjs close finish-task-qa --reason /);
  assert.equal(readJson(path.join(f.here, qaSlug, 'task.json')).qaForTask, 389);
  assert.deepEqual(readJson(path.join(f.here, 'queue.json')).blocked.map(({task, owns}) => [task, owns]), [[391, ['src']]]);
  assert.equal(rows(path.join(f.here, 'tasks.jsonl')).filter(row => row.action === 'choice-asked').length, 1);
  assert.equal(fs.existsSync(path.join(live, qaSlug)), false);
  assert.equal(fs.existsSync(path.join(live, 'queue.json')), false);
  assert.equal(fs.readFileSync(liveIndex, 'utf8'), '{"task":500}\n');
});

test('finish leaves a previously misplaced QA question in next without reissuing it', t => {
  const f = fixture(t, {...failedQa, live: true});
  const misplaced = path.join(f.here, qaSlug);
  fs.mkdirSync(path.join(misplaced, 'run'), {recursive: true});
  const legacy = [
    [path.join(misplaced, 'task.json'), {id: 391, kind: 'choice', agent: 'claude', title: 'QA?', options: ['재검증', '보류'], qaFor: 'finish-task', qaForTask: 389}],
    [path.join(misplaced, 'run/summary.json'), {task: 391, kind: 'choice', status: 'CHOICE_PENDING'}],
    [path.join(f.here, 'tasks.jsonl'), {task: 391, dir: qaSlug, action: 'closed', status: 'CHOICE_PENDING'}],
  ].map(([file, value]) => [file, JSON.stringify(value) + '\n']);
  for (const [file, content] of legacy) fs.writeFileSync(file, content);
  const result = f.run('finish-task');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /선택 팝업/);
  assert.equal(fs.existsSync(path.join(f.base, qaSlug)), false);
  assert.equal(rows(path.join(f.base, 'tasks.jsonl')).some(row => row.action === 'choice-asked'), false);
  assert.deepEqual(readJson(path.join(f.base, 'queue.json')).blocked, []);
  for (const [file, content] of legacy) assert.equal(fs.readFileSync(file, 'utf8'), content);
  assert.equal(fs.existsSync(path.join(f.here, 'queue.json')), false);
});

test('repeat finish repairs a missing QA index row or block without rewriting the question', t => {
  const f = fixture(t, failedQa);
  const index = path.join(f.here, 'tasks.jsonl'), queue = path.join(f.here, 'queue.json');
  const originalIndex = fs.readFileSync(index, 'utf8');
  assert.equal(f.run().status, 0);
  const question = path.join(f.here, qaSlug, 'task.json'), summary = path.join(f.here, qaSlug, 'run/summary.json');
  fs.appendFileSync(question, '\n');
  fs.appendFileSync(summary, '\n');
  const saved = [question, summary].map(file => fs.readFileSync(file, 'utf8'));
  const blocked = readJson(queue).blocked;
  fs.writeFileSync(index, originalIndex);
  assert.equal(f.run().status, 0);
  assert.equal(rows(index).filter(row => row.action === 'choice-asked').length, 1);
  assert.deepEqual(readJson(queue).blocked, blocked);
  const repairedIndex = fs.readFileSync(index, 'utf8');
  fs.writeFileSync(queue, JSON.stringify({...readJson(queue), blocked: []}));
  for (let repeat = 0; repeat < 2; repeat++) assert.equal(f.run().status, 0);
  assert.deepEqual(readJson(queue).blocked, blocked);
  assert.equal(fs.readFileSync(index, 'utf8'), repairedIndex);
  assert.deepEqual([question, summary].map(file => fs.readFileSync(file, 'utf8')), saved);
});

for (const action of ['choice-answered', 'closed']) {
  test(`repeat finish does not restore the block after ${action}`, t => {
    const f = fixture(t, failedQa);
    assert.equal(f.run().status, 0);
    const index = path.join(f.here, 'tasks.jsonl'), queue = path.join(f.here, 'queue.json');
    fs.appendFileSync(index, JSON.stringify({task: 391, dir: qaSlug, action, status: 'CHOICE_PENDING'}) + '\n');
    fs.writeFileSync(queue, JSON.stringify({...readJson(queue), blocked: []}));
    const before = fs.readFileSync(index, 'utf8');
    assert.equal(f.run().status, 0);
    assert.equal(fs.readFileSync(index, 'utf8'), before);
    assert.deepEqual(readJson(queue).blocked, []);
  });
}

test('finish rejects a QA question linked to a different origin', t => {
  const f = fixture(t, failedQa);
  assert.equal(f.run().status, 0);
  const choiceFile = path.join(f.here, qaSlug, 'task.json');
  const original = readJson(choiceFile);
  const index = path.join(f.here, 'tasks.jsonl'), queue = path.join(f.here, 'queue.json');
  const before = [index, queue].map(file => fs.readFileSync(file, 'utf8'));
  for (const fields of [{qaFor: 'other-task'}, {qaForTask: 390}]) {
    fs.writeFileSync(choiceFile, JSON.stringify({...original, ...fields}));
    const result = f.run();
    assert.equal(result.status, 2, result.stdout);
    assert.match(result.stderr, /QA 원 과제 연결 오류/);
    assert.deepEqual([index, queue].map(file => fs.readFileSync(file, 'utf8')), before);
  }
});

test('finish rejects a mismatched origin ID and paths outside the copy roots', t => {
  const f = fixture(t, {...failedQa, taskFields: {id: 390}});
  const outside = path.join(f.project, 'outside'), nested = path.join(f.here, 'archive', 'nested');
  for (const dir of [outside, nested]) f.copyOrigin(dir, 389);
  fs.symlinkSync(outside, path.join(f.here, 'alias'), 'junction');
  for (const dir of [f.dir, outside, nested, 'alias']) {
    const result = f.run(dir);
    assert.equal(result.status, 2, result.stdout);
    assert.ok(!fs.existsSync(path.join(f.here, 'queue.json')));
  }
  for (const dir of [f.dir, outside, nested]) assert.ok(!fs.existsSync(path.join(dir, 'run/finish.md')));
});

test('finish opens one QA failure choice and reuses its task number', t => {
  const why = '검사 사유 '.repeat(40);
  const f = fixture(t, {status: 'NEEDS_USER', summaryFields: {qaFailure: true, why}});
  const slug = 'finish-task-qa', index = path.join(f.here, 'tasks.jsonl');
  for (const folder of [f.dir, 'finish-task']) {
    const result = f.run(folder);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^QA 실패 → 선택 팝업 #391 finish-task-qa \(① 재검증 ② 건너뛰고 사용자 확인 ③ 보류\)$/m);
  }
  const read = file => JSON.parse(fs.readFileSync(path.join(f.here, slug, file), 'utf8'));
  assert.deepEqual(read('task.json'), {
    id: 391, kind: 'choice', agent: 'claude', qaFor: 'finish-task', qaForTask: 389,
    title: `#389 AGY QA가 자동 재실행 한도 안에서 끝나지 않았습니다: ${why.slice(0, 200)}. 어떻게 할까요?`,
    options: ['재검증 — AGY QA 다시 실행(dispatch verify)', '건너뛰고 사용자 확인 — 자동 QA 없이 사용자가 화면 확인 후 승인 팝업', '보류 — 과제를 닫고 대기열에 남김'],
  });
  assert.deepEqual(read('run/summary.json'), {task: 391, status: 'CHOICE_PENDING', kind: 'choice'});
  assert.deepEqual(fs.readdirSync(f.here).filter(name => name.endsWith('-qa')), [slug]);
  const asked = fs.readFileSync(index, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.action === 'choice-asked');
  assert.deepEqual(asked.map(({at, ...row}) => row), [{task: 391, dir: slug, action: 'choice-asked', status: 'CHOICE_PENDING', kind: 'choice'}]);
  assert.equal(f.report('summary.json'), f.inputs.find(([file]) => file.endsWith('summary.json'))[1]);
  assert.doesNotMatch(f.report('finish.md'), /선택 팝업/);
});

test('finish does not open a choice for a non-QA NEEDS_USER result', t => {
  const f = fixture(t, {status: 'NEEDS_USER', summaryFields: {qaFailure: false}});
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /선택 팝업/);
  assert.equal(fs.existsSync(path.join(f.here, 'finish-task-qa')), false);
});

test('finish excludes automatically approvable tasks when QA was skipped', t => {
  const f = fixture(t, {status: 'REVIEW_PENDING', summaryFields: {qaSkipped: {choiceTask: 391}}});
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /자동 승인: 제외: QA 생략\(사용자 확인 필요\)/);
  assert.match(f.report('records-draft.md'), /QA 생략\(선택 #391\)·사용자 화면 확인/);
});

test('finish reports PASS and approval eligibility, writes drafts, and preserves inputs', t => {
  const f = fixture(t, {prompt: 'RISK: mid\r\n판정 규칙에 사용자 승인 표시가 있는지 확인'});
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /#389.*PASS.*재작업 1.*npm test.*PASS.*42.*npm run build.*PASS/);
  assert.match(result.stdout, /리뷰.*C0\/I0/);
  assert.match(result.stdout, /자동 승인: 가능/);
  assert.doesNotMatch(result.stdout, /명세에 사용자 승인 표시/);
  assert.match(result.stdout, /커밋 후보: src\/main\.js/);
  assert.match(result.stdout, /비밀 패턴 0/);
  assert.match(result.stdout, /finish\.md.*records-draft\.md/);
  assert.match(f.report('finish.md'), /src\/main\.js/);
  const draft = f.report('records-draft.md');
  assert.match(draft, /^- #389 완료 요약: .*커밋 <hash>\. 되돌리기: `git revert <hash>`\. 리뷰: diff 확인, C0\/I0\./m);
  assert.match(draft, /npm test.*PASS.*42.*npm run build.*PASS/);
  assert.match(draft, /^## HANDOFF\n## 과제 #389 완료 요약 \(\d{4}-\d{2}-\d{2} \/ Codex, Supervisor 경유\)\n\n/m);
  assert.match(draft, /^- #389 완료 요약: 변경 1개 · owns 밖 없음 · 승인 전 · 재작업 1회\. 커밋 <hash>\./m);
  assert.match(draft, /^## TEST_RESULTS\n## 과제 #389 \(\d{4}-\d{2}-\d{2} \/ Codex, 완료\)\n- #389 완료 요약\(커밋 <hash>\): Supervisor npm test PASS \(42개\) · npm run build PASS\. 승인 전\.$/m);
  for (const [file, content] of f.inputs) assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('finish includes the supplied commit, automatic approval, and a sanitized change report', t => {
  const secret = 'ghp_' + 'p'.repeat(36);
  const changed = `구현 완료\n${secret} `;
  const f = fixture(t, {
    files: ['src/main.js', 'other.js'],
    taskFields: {agent: 'agy'},
    summaryFields: {codexReport: {notDone: '후속 작업', changed: changed + '가'.repeat(200) + '잘림'}},
    indexEntries: [
      {task: 389, dir: 'finish-task', action: 'approved', auto: true},
      {task: 390, dir: 'finish-task', action: 'approved', userApproval: {verified: true}},
    ],
  });
  const baseline = f.run();
  assert.equal(baseline.status, 0, baseline.stderr);
  const finish = f.report('finish.md');
  const result = f.run(f.dir, '--commit', 'Abcdef0');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, baseline.stdout);
  assert.equal(f.report('finish.md'), finish);
  const draft = f.report('records-draft.md');
  assert.match(draft, /\/ AGY, Supervisor 경유/);
  assert.match(draft, /변경 2개 · owns 밖 있음 · 구현 완료 \[가림\] 가+ · 자동 승인 · 재작업 1회/);
  assert.equal(draft.match(/가{2,}/)?.[0].length, 200 - '구현 완료 [가림] '.length);
  assert.match(draft, /커밋 Abcdef0\. 되돌리기: `git revert Abcdef0`/);
  assert.match(draft, /완료 요약\(커밋 Abcdef0\): Supervisor .*\. 자동 승인\./);
  assert.doesNotMatch(draft, /<hash>|후속 작업|잘림/);
  assert.ok(!draft.includes(secret));
});

test('finish describes a direct task with user popup approval and an AGY verdict', t => {
  const f = fixture(t, {
    taskFields: {kind: 'direct', agent: 'claude', owns: undefined, files: ['src/main.js']},
    summaryFields: {
      rework: 0, checks: [{name: '검사', pass: false, count: 0}], qa: {verdict: 'PRODUCT_DEFECT'},
      codexReport: {notDone: '미완료 항목', blocked: '차단 항목', assumptions: '가정 항목'},
    },
    indexEntries: [{task: 389, dir: 'finish-task', action: 'approved', userApproval: {verified: true}}],
  });
  const hash = 'ab12'.repeat(10);
  const result = f.run(f.dir, '--commit', hash);
  assert.equal(result.status, 0, result.stderr);
  const draft = f.report('records-draft.md');
  assert.match(draft, /\/ Claude 직접, Supervisor 경유/);
  assert.match(draft, /사용자 팝업 승인\. 커밋 [a-f0-9]{40}\./);
  assert.match(draft, /\/ Claude 직접, 완료\)\n- #389 완료 요약\(커밋 [a-f0-9]{40}\): Supervisor 검사 FAIL \(0개\)\. 사용자 팝업 승인\. AGY PRODUCT_DEFECT\./);
  assert.doesNotMatch(draft, /재작업|undefined|미완료 항목|차단 항목|가정 항목/);
});

test('finish rejects invalid commit hashes with one error line before writing reports', t => {
  const f = fixture(t);
  for (const args of [[], ['abc123'], ['f'.repeat(41)], ['abcdxyz'], ['abc1234\n'], ['abc1234', 'extra']]) {
    const result = f.run(f.dir, '--commit', ...args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^finish 오류: [^\r\n]+\r?\n$/);
    assert.ok(!fs.existsSync(path.join(f.dir, 'run', 'finish.md')));
    assert.ok(!fs.existsSync(path.join(f.dir, 'run', 'records-draft.md')));
  }
});

for (const [where, options] of [
  ['title', {title: '사용자 승인 필요'}],
  ['first prompt line', {prompt: 'RISK: mid — 사용자 승인 필요\n과제 설명'}],
]) {
  test(`finish excludes tasks marked for user approval in the ${where}`, t => {
    const result = fixture(t, options).run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /자동 승인: 제외: 명세에 사용자 승인 표시/);
  });
}

test('finish gives both high risk and security file reasons', t => {
  const f = fixture(t, {status: 'VERIFY_PENDING', prompt: 'RISK: high\n이유', files: ['backend/server.ts']});
  const result = f.run('finish-task');
  assert.equal(result.status, 0, result.stderr);
  const line = result.stdout.split('\n').find(line => line.includes('자동 승인: 제외'));
  assert.equal(line?.split(' · ').length, 2);
  assert.match(line, /보안 핵심 파일 변경: backend\/server\.ts/);
  assert.match(line, /위험도 high/);
});

test('finish reads a live task by slug and applies the report approval exclusions', t => {
  const f = fixture(t, {
    status: 'REVIEW_PENDING', live: true,
    files: ['supervisor-poc/dispatch.mjs', 'supervisor-poc/next/audit.mjs'],
  });
  fs.writeFileSync(f.inputs[0][0], '{"enabled":false}');
  const result = f.run('finish-task');
  assert.equal(result.status, 0, result.stderr);
  const line = result.stdout.split('\n').find(line => line.includes('자동 승인: 제외'));
  assert.match(line, /자동 승인 꺼짐/);
  assert.match(line, /운영 Supervisor 파일 변경.*dispatch\.mjs/);
  assert.match(line, /감사 코드 변경.*audit\.mjs/);
  assert.doesNotMatch(line, /승인 가능한 상태 아님|리뷰 Critical0/);
});

test('finish counts diff lines and tests, and scans only owned additions for secrets', t => {
  const secret = 'ghp_' + 'a'.repeat(36);
  const ignored = 'ghp_' + 'b'.repeat(36);
  const diff = [
    'diff --git a/run/baseline/src/sample.test.js b/../../src/sample.test.js',
    '--- a/run/baseline/src/sample.test.js', '+++ b/../../src/sample.test.js',
    '@@ -1 +1,2 @@', '-test("old", fn)', '+test("new", fn)', '+const value = "' + secret + '"',
    'diff --git a/run/baseline/other.js b/../../other.js',
    '--- a/run/baseline/other.js', '+++ b/../../other.js', '@@ -1 +1 @@',
    '-before', '+const value = "' + ignored + '"', '',
  ].join('\n');
  const f = fixture(t, {files: ['src\\sample.test.js', 'other.js'], diff});
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /2개.*\+3.*-2.*owns 밖.*other\.js/);
  assert.match(result.stdout, /테스트 삭제 1·추가 1 — 이유 확인/);
  assert.match(result.stdout, /^커밋 후보: src\/sample\.test\.js$/m);
  assert.match(result.stdout, /^비밀 패턴 1$/m);
  const report = f.report('finish.md'), draft = f.report('records-draft.md');
  assert.match(report, /src\/sample\.test\.js:7 · ghp_ · ghp_\*\*\*/);
  for (const output of [result.stdout, draft]) assert.doesNotMatch(output, /ghp_\*\*\*/);
  for (const output of [result.stdout, result.stderr, report, draft]) {
    assert.ok(!output.includes(secret) && !output.includes(ignored));
  }
});

test('finish masks the assignment value and excludes the variable name from the preview', t => {
  const value = 'demo' + 'z'.repeat(16);
  const diff = [
    'diff --git a/src/main.js b/src/main.js', '--- a/src/main.js', '+++ b/src/main.js',
    '@@ -99,0 +100 @@', '+const apiKey = "' + value + '"',
  ].join('\n');
  const f = fixture(t, {diff});
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^비밀 패턴 1$/m);
  const report = f.report('finish.md');
  assert.match(report, /src\/main\.js:5 · apiKey · demo\*\*\*/);
  assert.ok(!report.includes(value));
});

test('finish returns exit 2 and one error line for a missing folder or summary', t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.dir, 'run', 'summary.json'));
  for (const folder of ['missing-folder', f.dir]) {
    const result = f.run(folder);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr.trimEnd(), /^[^\r\n]*summary\.json[^\r\n]*$/);
    assert.ok(!fs.existsSync(path.join(f.dir, 'run', 'finish.md')));
  }
});
