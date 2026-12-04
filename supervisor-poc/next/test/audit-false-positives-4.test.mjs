import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {collect, hasBrowserCommand} from '../audit.mjs';

const wrap = String.raw`"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command `;

const readCommands = [
  // #265: trimmed to the file-reading helper and one call.
  ['logged Get-Content helper', wrap + `'[Console]::OutputEncoding=[Text.Encoding]::UTF8; function Show($p,$a,$b){$l=Get-Content $p -Encoding UTF8; for($i=$a;$i -le $b;$i++){ "$p\`:$i $($l[$i-1])" }}; Show scripts/verify-r2-cleanup-qa.ts 747 750'`],
  // #262: trimmed to the first two searches.
  ['logged rg searches', wrap + String.raw`"rg -n 'this\\.approval|\\bapproval\\b' frontend/scene/motion.ts; rg -n '"'^async function|''^}'"' scripts/verify-d2c-pixel-chat-qa.ts | Select-String '11[5-9]|1[4567][0-9]'" `.trimEnd()],
  // #262: one entry from the node:fs editing table.
  ['logged node:fs edit', wrap + String.raw`"@'
const fs = require('node:fs');
const edits = {\\"scripts/verify-p3c-qa.ts\\":[[\\"{ mkdir, writeFile, readFile }\\",\\"{ mkdir, writeFile }\\"]]};
const changes = Object.entries(edits).map(([path, replacements]) => {
  const original = fs.readFileSync(path, 'utf8');
  let revised = original.replace(/\\r\\n/g, '\\n');
  for (const [search, replacement, flags] of replacements) {
    revised = revised.replace(flags ? new RegExp(search, flags) : search, replacement);
  }
  return [path, original.includes('\\r\\n') ? revised.replace(/\\n/g, '\\r\\n') : revised];
});
for (const [path, revised] of changes) fs.writeFileSync(path, revised);
console.log(changes.length + ' files updated');
'@ | node -"`],
  ['node inline script', `node -e "require('node:fs').readFileSync('scripts/verify-x-qa.ts')"`],
  ['QA path as an argument to an unrelated script', 'node editor.mjs scripts/verify-x-qa.ts'],
  ['npm script name as a search argument', "npm run lint -- 'test:workplace'"],
  ['QA path as a replacement string', "sed -i 's|x|scripts/verify-x-qa.ts|' notes.txt"],
];

for (const [name, command] of readCommands) {
  test(name + ' does not trigger a browser warning', () => {
    assert.equal(hasBrowserCommand(command), false);
  });
}

test('browser executables and QA invocations still trigger warnings', () => {
  for (const command of [
    'npx playwright test spec.ts',
    '& "msedge.exe" --headless about:blank',
    'pwsh -NoProfile -Command "npx tsx scripts/verify-x-qa.ts"',
    'node --import tsx scripts/verify-x-qa.ts',
    'npm run test:workplace',
    'Start-Process msedge --headless',
    String.raw`Start-Process -WindowStyle Hidden -FilePath "C:\Program Files\Google\Chrome\Application\chrome.exe" -ArgumentList '--headless'`,
    'start msedge',
    'cmd /c npm run test:workplace',
    'cmd.exe /d /s /c "npx playwright test"',
    'npm --prefix x run test:workplace',
    'npm --silent --prefix="some dir" run test:workplace',
    'npm.cmd run test:qa',
  ]) {
    assert.equal(hasBrowserCommand(command), true, command);
  }
});

const since = new Date('2026-11-23T01:00:00Z');
const now = new Date('2026-11-23T02:00:00Z');
const draft = 'docs/spec-drafts/test.md';
const first = 'src/first.ts', second = 'src/second.ts';
const commitLine = '- 과제 시작 후 이 파일들을 포함한 커밋: bbb1234 Shared change';
const warning = ' (!) 승인 기록 없이 커밋됨';

async function originalCommitLine(t, {
  owns = [first, second], changed = owns, existing = changed, committed = [first, second],
  replacement, replacementAt = '2026-11-23T01:20:00Z', approved = false,
} = {}) {
  const root = fs.mkdtempSync(fileURLToPath(new URL('../audit-fp-', import.meta.url)));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const here = path.join(root, 'supervisor-poc');
  const write = (dir, file, data) => {
    const dest = path.join(dir, file);
    fs.mkdirSync(path.dirname(dest), {recursive: true});
    fs.writeFileSync(dest, data);
  };
  for (const file of existing) write(root, file, '');
  write(here, 'original/task.json', JSON.stringify({id: 10, title: 'Original', owns}));
  write(here, 'original/run/summary.json', JSON.stringify({status: 'VERIFY_PENDING', changedFiles: changed}));
  const entries = [
    {dir: 'original', action: 'created', at: '2026-11-23T01:05:00Z'},
    {dir: 'original', action: approved ? 'approved' : 'closed', at: '2026-11-23T01:10:00Z'},
  ];
  if (replacement) {
    write(here, 'follow-up/task.json', JSON.stringify({id: 11, title: 'Follow-up', ...replacement}));
    entries.push({dir: 'follow-up', action: 'approved', at: replacementAt});
  }
  write(here, 'tasks.jsonl', entries.map(entry => JSON.stringify(entry)).join('\n'));

  const git = async (command, ...args) => {
    if (command !== 'log' || !args.includes('--format=%h %s')) return '';
    const paths = args.slice(args.indexOf('--') + 1);
    return !paths.length || paths.some(file => committed.includes(file)) ? 'bbb1234 Shared change' : '';
  };
  const {text} = await collect(since, {root, here, home: root, now, git});
  return text.split('\n').find(line => line.startsWith('- 과제 시작 후 이 파일들을 포함한 커밋:'));
}

test('a later direct approval covers all existing changed files', async t => {
  const line = await originalCommitLine(t, {
    changed: [first, second, 'src/no-longer-present.ts'],
    existing: [first, second],
    replacement: {kind: 'direct', files: [first, 'src\\second.ts', 'src/third.ts']},
  });
  assert.equal(line, commitLine + ' (대체 승인: #11 follow-up)');
});

test('an approval covering only part of the changed files keeps the warning', async t => {
  assert.equal(await originalCommitLine(t, {replacement: {kind: 'direct', files: [first]}}), commitLine + warning);
});

test('an approval predating the original task keeps the warning', async t => {
  const line = await originalCommitLine(t, {
    replacement: {owns: [first, second]},
    replacementAt: '2026-11-23T01:02:00Z',
  });
  assert.equal(line, commitLine + warning);
});

test('a closed draft missing from the worktree ignores unrelated commits for the warning', async t => {
  assert.equal(await originalCommitLine(t, {owns: [draft], existing: []}),
    commitLine + ' (close된 초안 과제: 초안 미커밋)');
});

test('a closed draft keeps the warning if its own file appears in the commit', async t => {
  assert.equal(await originalCommitLine(t, {owns: [draft], existing: [], committed: [draft]}), commitLine + warning);
});

test('the original approval leaves the commit line unchanged', async t => {
  assert.equal(await originalCommitLine(t, {approved: true, replacement: {owns: [first, second]}}), commitLine);
});
