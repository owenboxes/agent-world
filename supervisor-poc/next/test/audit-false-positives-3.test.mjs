import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import * as audit from '../audit.mjs';

test('collect finds task records that have been rotated into both archives', async t => {
  const root = fs.mkdtempSync(fileURLToPath(new URL('../audit-fp-', import.meta.url)));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const here = path.join(root, 'supervisor-poc');
  const taskDir = path.join(here, 'archived');
  const since = new Date('2026-11-19T00:00:00Z');
  const now = new Date('2026-11-19T01:00:00Z');
  fs.mkdirSync(taskDir, {recursive: true});
  fs.writeFileSync(path.join(here, 'tasks.jsonl'), JSON.stringify({dir: 'archived', at: since.toISOString()}));
  fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({id: 161, agent: 'codex', owns: []}));
  fs.writeFileSync(path.join(root, 'HANDOFF.md'), '## 과제 #162 완료');
  fs.writeFileSync(path.join(root, 'HANDOFF_ARCHIVE.md'), '## 과제 #161 완료');
  fs.writeFileSync(path.join(root, 'TEST_RESULTS_ARCHIVE.md'), '## 과제 #161 완료');

  const {text} = await audit.collect(since, {root, here, home: root, now, git: async () => ''});
  assert.ok(text.includes('- HANDOFF.md에 기록: 있음 · TEST_RESULTS.md에 기록: 있음'));
  assert.equal(audit.readRecords(root, 'HANDOFF.md'), '## 과제 #162 완료\n## 과제 #161 완료');
  assert.equal(audit.readRecords(root, 'TEST_RESULTS.md'), '## 과제 #161 완료');
  assert.equal(audit.readRecords(taskDir, 'HANDOFF.md'), '');
});

const loggedReadCommands = [
  "\"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe\" -Command \"rg -n '\"'^('\"\\\\s*(import|\\\"test\\\"|\\\"build\\\"))|AgentWorld\\\\.exe|fixture' desktop/verify-production.ts desktop/verify-port-conflict.ts scripts/verify-p5-qa.ts package.json | Select-Object -First 78; rg -l 'mkdtempSync' tests | Select-Object -First 5; Get-ChildItem -LiteralPath supervisor-poc/locks -Filter '*.json' | ForEach-Object { \"'$lock=Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json; $lock.PSObject.Properties.Name }'",
  "\"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe\" -Command \"rg -n '\\\"(test|build)\\\"|\\\\bresolve\\\\(' package.json desktop/verify-production.ts desktop/verify-port-conflict.ts; Get-ChildItem tests -Name | Select-Object -First 12; Get-ChildItem supervisor-poc/locks -Filter '*.json' | ForEach-Object { \"'$lock=Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json; $lock | Select-Object task,dir,project }; git --no-optional-locks status --short -- desktop/production-exe.ts desktop/verify-production.ts desktop/verify-port-conflict.ts scripts/verify-p5-qa.ts tests/production-exe.test.ts'",
  "\"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe\" -Command \"git --no-optional-locks diff --check -- desktop/verify-production.ts desktop/verify-port-conflict.ts scripts/verify-p5-qa.ts; git --no-optional-locks status --short -- desktop/production-exe.ts desktop/verify-production.ts desktop/verify-port-conflict.ts scripts/verify-p5-qa.ts tests/production-exe.test.ts; rg -n 'requireProductionExe|fixtureExecutable =|release/win-unpacked/AgentWorld\\\\.exe' desktop/production-exe.ts desktop/verify-production.ts desktop/verify-port-conflict.ts scripts/verify-p5-qa.ts tests/production-exe.test.ts\"",
];

for (const [index, command] of loggedReadCommands.entries()) {
  test('logged read command ' + (index + 1) + ' does not trigger a browser check', () => {
    assert.equal(audit.hasBrowserCommand(command), false);
  });
}

test('read commands may reference browser scripts and the installed executable', () => {
  for (const command of [
    'git --no-optional-locks diff --check -- scripts/browser-workplace.ts',
    'git status --short -- scripts/verify-p5-qa.ts',
    'git -C "some dir" -c "core.pager=cat less" --no-optional-locks show -- scripts/browser-workplace.ts',
    "rg -n 'release/win-unpacked/AgentWorld.exe' desktop",
  ]) {
    assert.equal(audit.hasBrowserCommand(command), false, command);
  }
});

test('a following browser command still triggers a browser check', () => {
  for (const command of [
    'git --no-optional-locks status; npm run test:workplace',
    'rg -n x src; & "C:/Users/a/AppData/Local/Programs/Agent World/AgentWorld.exe"',
  ]) {
    assert.equal(audit.hasBrowserCommand(command), true, command);
  }
});
