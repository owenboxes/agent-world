import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import * as audit from '../audit.mjs';

const since = new Date('2026-11-16T00:00:00Z'), now = new Date('2026-11-16T01:00:00Z');
const cases = [
  ["cat > spec.md <<'EOF'\nnode --test x\nnpm test; npm run build\nEOF", 0],
  ['cat <<EOF\nnode --test x\nEOF\nnpm test', 1],
  ['cat <<-EOF\n\tnpm test\n\tEOF\nnode --test x', 1],
  ['cat <<"SPEC" <<SECOND\nnpm test\nSPEC\nnode --test x\nSECOND', 0],
  ['echo "npm test; node --test x"; printf \'npm run build\'', 0],
  ['node -e "const spec = \'node --test x; npm test\';"', 0],
  ['python -c "print(\'npm test\')"', 0],
  ['{ "checks": ["npm test", "node --test x"] }', 0],
  ['cd x && npm test', 1],
  ['npm run build 2>&1 | tail', 1],
  ['CI=1 npm.cmd test && node.exe --test x || npm run build', 3],
  ['echo "hello\nnpm test\nworld"\nnode --test x', 1],
  ['# npm test\nnpm testing; npm run builder; echo npm test', 0],
  ['cat "a;b" | npm test; npm run build\nnode --test x', 3],
];
for (const [command, expected] of cases) test(`A3 executable checks: ${JSON.stringify(command)}`, () => {
  assert.equal(audit.countCheckCommands(command), expected);
});

test('A3 scan deduplicates tool blocks while summing executable segments', () => {
  const row = JSON.stringify({type: 'assistant', timestamp: since.toISOString(), message: {id: 'm', content: [
    {type: 'tool_use', id: 'tool', name: 'Bash', input: {command: 'npm test && npm run build'}},
    {type: 'tool_use', id: 'spec', name: 'Bash', input: {command: cases[0][0]}},
  ]}});
  assert.equal(audit.scanClaude([row, row], since, now).checks, 2);
});

function fixture(t) {
  const root = fs.mkdtempSync(fileURLToPath(new URL('../audit-fp-', import.meta.url)));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const write = (name, data) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  };
  return {root, write, collect: files => audit.collect(since, {root, here: path.join(root, 'supervisor-poc'), home: root, now,
    git: async (...args) => args.includes('--name-only') ? files.join('\0') : ''})};
}

test('HANDOFF title prefixes are sliced before escaping regex metacharacters', () => {
  const titles = ['감사 판정 개선 (a)(b)/xyz 추가', ...[...'.*+?^${}()|[]\\/'].map(c => 'x'.repeat(19) + c + ' suffix'), 'x'.repeat(19) + '😀'];
  for (const title of titles) {
    const task = {id: 20, title};
    assert.doesNotThrow(() => audit.recordedIn('', task), title);
    assert.equal(audit.recordedIn(`완료: ${title.slice(0, 20)}`, task), true, title);
    assert.equal(audit.recordedIn('무관한 기록', task), false, title);
  }
});

test('empty and whitespace HANDOFF titles match only the task id', () => {
  for (const title of ['', ' \t\n', undefined]) {
    const task = {id: 20, title};
    assert.equal(audit.recordedIn('과제 #20 완료', task), true);
    assert.equal(audit.recordedIn('과제 #200 완료', task), false);
    assert.equal(audit.recordedIn('무관한 기록', task), false);
    assert.equal(audit.recordedIn('', task), false);
  }
});

test('collect completes and reports a HANDOFF record with a metacharacter at the title cut', async t => {
  const f = fixture(t), title = 'x'.repeat(19) + '(suffix)';
  f.write('supervisor-poc/tasks.jsonl', JSON.stringify({dir: 'title-cut', at: since.toISOString()}));
  f.write('supervisor-poc/title-cut/task.json', {id: 20, agent: 'codex', title, owns: []});
  f.write('HANDOFF.md', `완료: ${title.slice(0, 20)}`);
  const {text, dirs} = await f.collect([]);
  assert.deepEqual(dirs, ['title-cut']);
  assert.ok(text.includes(`### 과제 #20 ${title}`));
  assert.ok(text.includes('- HANDOFF.md에 기록: 있음 · TEST_RESULTS.md에 기록: 없음(!)'));
});

test('R4 only AGY tasks owning a subset of the record files skip missing records', async t => {
  const f = fixture(t);
  const tasks = [
    {agent: 'agy', owns: ['HANDOFF.md', 'TEST_RESULTS.md'], exempt: true},
    {agent: 'agy', owns: ['TEST_RESULTS.md'], exempt: true},
    {agent: 'agy', owns: [], exempt: true},
    {agent: 'codex', owns: ['HANDOFF.md'], exempt: false},
    {agent: 'agy', owns: ['HANDOFF.md', 'other.md'], exempt: false},
  ];
  f.write('supervisor-poc/tasks.jsonl', tasks.map((task, i) => JSON.stringify({dir: `task-${i}`, at: since.toISOString()})).join('\n'));
  tasks.forEach((task, i) => f.write(`supervisor-poc/task-${i}/task.json`, {...task, id: i + 1, title: `record-${i}`}));
  const {text} = await f.collect([]);
  const sections = text.split(/### 과제 #/).slice(1);
  sections.forEach((section, i) => {
    assert.equal(section.includes('- 기록 과제(R4): 기록 누락 검사 제외'), tasks[i].exempt);
    assert.equal(section.includes('없음(!)'), !tasks[i].exempt);
  });
});

test('bootstrap coverage requires approval and same-task flagged exception index entry', async t => {
  const f = fixture(t), dir = 'live13-supervisor-edit';
  f.write(`supervisor-poc/${dir}/task.json`, {id: 16});
  f.write(`supervisor-poc/${dir}/run/summary.json`, {changedFiles: []});
  f.write('supervisor-poc/next/audit.mjs', '// fixture');
  f.write('supervisor-poc/next/test/example.mjs', '// nested does not name a live script');
  const files = ['supervisor-poc/next/audit.mjs', 'supervisor-poc/next/test/new.mjs', 'supervisor-poc/audit.mjs', 'supervisor-poc/unknown.mjs', 'supervisor-poc/example.mjs', 'backend/a.ts'];
  for (const [bootstrap, exception, approved, expected] of [
    [true, 'supervisor-edit', true, true],
    [false, 'supervisor-edit', true, false],
    [true, undefined, true, false],
    [true, 'supervisor-edit', false, false],
  ]) {
    const rows = [{dir, at: '2026-11-15T00:00:00Z', bootstrap, exception},
      {dir: approved ? dir : 'other-task', action: 'approved', at: '2026-11-15T01:00:00Z'}];
    f.write('supervisor-poc/tasks.jsonl', rows.map(r => JSON.stringify(r)).join('\n'));
    const {text} = await f.collect(files);
    for (const file of files) {
      const covered = expected && files.indexOf(file) < 3;
      assert.ok(text.includes(`- ${covered ? '(참고, 승인된 부트스트랩 예외 과제 #16)' : '(!)'} Supervisor 밖 코드 변경: ${file}`), file);
    }
  }
});

test('Codex browser warnings distinguish read-only and executing command segments', async t => {
  const f = fixture(t), dir = 'browser-commands';
  const target = 'scripts/verify-x-qa.ts';
  const reader = `Get-Content ${target}`;
  const runner = 'node scripts/browser-workplace.ts';
  const wrap = command => `"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "${command}"`;
  const reads = [
    `git status -- ${target}`,
    ...['rg -n x', 'grep x', 'Select-String x -Path', 'Get-Content -Encoding UTF8', 'cat', 'type',
      "sed -n '1,10p'", 'head', 'tail', 'git show HEAD:', 'git diff --', 'git log --']
      .map(prefix => `${prefix} ${target}`),
    wrap(reader),
    wrap(`rg -n 'playwright|chromium; chrome.exe&&msedge' ${target} | Select-Object -First 10`),
    "powershell.exe -Command 'Get-Content scripts/browser-workplace.ts'",
    'Get-Content "notes; node scripts/browser-workplace.ts"',
    `rg x ${target} | grep chromium; git diff -- ${target}`,
    `Get-Content ${target} 2>&1 | tail`,
  ];
  const executions = [
    'npx playwright test', 'npm run test:workplace', runner, `tsx ${target}`,
    `sed -i 's/x/y/' ${target}`, wrap(runner),
    `${reader} | ${runner}`, `${runner}; ${reader}`, `${reader} && ${runner}`,
    wrap(`${reader}; ${runner}`),
    wrap(`${reader}\n${runner}`),
    `${reader}; ${wrap(runner)}`,
  ];
  f.write('supervisor-poc/tasks.jsonl', JSON.stringify({dir, at: since.toISOString()}));
  f.write(`supervisor-poc/${dir}/task.json`, {id: 134, agent: 'codex'});
  f.write(`supervisor-poc/${dir}/run/codex-1.ndjson`, [...reads, ...executions].map(command =>
    JSON.stringify({type: 'item.completed', item: {type: 'command_execution', command}})).join('\n'));
  const {text} = await f.collect([]);
  const warnings = text.split('\n').flatMap(line => {
    const prefix = '- (!) Codex codex-1.ndjson: 브라우저·화면 검증 명령(구현자 금지) — ';
    return line.startsWith(prefix) ? [line.slice(prefix.length)] : [];
  });
  assert.deepEqual(warnings, executions.map(command => command.split('\n')[0]));
});

test('deleted paths match task ownership and tracked changes without hiding outside deletions', async t => {
  const f = fixture(t);
  const owned = 'backend/send-settings.ts', outside = 'backend/outside.ts';
  const deleted = file => `${file} (삭제)`;
  const tasks = [
    {dir: 'owned-delete', id: 134, owns: [owned], file: owned},
    {dir: 'outside-delete', id: 135, owns: [owned], file: outside},
  ];
  f.write('supervisor-poc/tasks.jsonl', tasks.map(({dir}) => JSON.stringify({dir, at: since.toISOString()})).join('\n'));
  for (const {dir, id, owns, file} of tasks) {
    f.write(`supervisor-poc/${dir}/task.json`, {id, owns, agent: 'codex'});
    f.write(`supervisor-poc/${dir}/run/summary.json`, {changedFiles: [deleted(file)]});
    f.write(`supervisor-poc/${dir}/run/codex-1-last.txt`, '');
  }
  const {text} = await f.collect([owned, outside, 'backend/untracked.ts']);
  const [, ownedFacts, outsideFacts] = text.split(/### 과제 #/);
  assert.ok(ownedFacts.includes(`${deleted(owned)} [owns 안] 사유 없음`));
  assert.ok(ownedFacts.includes('담당 밖 변경 검사: 0건(변경 1개 모두 owns 또는 AGY 검증 스크립트)'));
  assert.ok(outsideFacts.includes(`(!) owns·검증 스크립트 밖 변경: ${deleted(outside)}`));
  assert.ok(outsideFacts.includes(`${deleted(outside)} [owns 밖] 사유 없음(!)`));
  assert.deepEqual(text.split('\n').filter(line => line.startsWith('- (!) Supervisor 밖 코드 변경:')), [
    '- (!) Supervisor 밖 코드 변경: backend/untracked.ts',
  ]);
});
