import test from 'node:test';
import assert from 'node:assert/strict';
import * as audit from '../audit.mjs';

test('browser verification commands are detected through wrappers and pipelines', () => {
  const commands = [
    'npm run test:workplace',
    'npm.cmd run test:workplace 2>&1 | Select-Object -Last 20',
    'npx playwright test',
    'powershell -Command "npm run test:workplace"',
    'node --import tsx scripts/browser-workplace.ts',
    '& release/win-unpacked/AgentWorld.exe',
    'rg x scripts; npm run test:workplace',
    `rg '"' scripts; npm run 'test:workplace'`,
    'Get-Content a.txt; npx tsx scripts/verify-app-update-qa.ts',
  ];
  for (const command of commands) assert.equal(audit.hasBrowserCommand(command), true, command);
});

test('read-only commands may mention browser checks in their arguments', () => {
  const commands = [
    "\"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe\" -Command \"Get-ChildItem supervisor-poc/ver2-in-app-update/run -File | Select-Object Name,Length; Get-ChildItem supervisor-poc/ver2-in-app-update/run -Directory | Select-Object Name; rg -n -o -m 22 'not ok [0-9]+ - [\"'^'\"\\\\\\\\\\\"]+|AttachConsole failed|check[\"'^\" ]*'\"\\\\.log|npm run test:workplace' supervisor-poc/ver2-in-app-update/run/events.jsonl supervisor-poc/ver2-in-app-update/run/codex-1.ndjson\"",
    "\"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe\" -Command '$rows=Get-Content supervisor-poc/ver2-in-app-update/run/events.jsonl -Tail 20 -Encoding UTF8; $rows | ForEach-Object { $_ | ConvertFrom-Json } | Select-Object event,check,state,concise_summary; Get-ChildItem supervisor-poc/ver2-in-app-update/run -File | Select-Object Name,Length; Get-Content scripts/browser-workplace.ts -TotalCount 34 -Encoding UTF8; rg -n -m 8 '\"'finally|runtime.close|browserErrors|terminal' scripts/browser-workplace.ts | Select-Object -Last 9\"",
    'rg -n test:workplace package.json',
    'Test-Path scripts/browser-workplace.ts',
    'Get-ChildItem scripts -Filter browser-*.ts',
    'Select-String -Path scripts/browser-workplace.ts -Pattern drag',
    '$rows = Get-Content scripts/browser-workplace.ts | Where-Object { $_ } | Sort-Object | Measure-Object',
  ];
  for (const [index, command] of commands.entries()) {
    assert.equal(audit.hasBrowserCommand(command), false, `read-only fixture ${index + 1}`);
  }
});

test('HANDOFF and TEST_RESULTS recognize each id in a grouped task reference', () => {
  for (const recorded of [(text, id) => audit.recordedIn(text, {id}), audit.resultsRecorded]) {
    const grouped = '## 과제 #151·#152, #153 #154 완료';
    for (const id of [151, 152, 153, 154]) assert.equal(recorded(grouped, id), true);
    for (const id of [147, 150]) assert.equal(recorded('## 과제 #147 ~ #150 완료', id), true);
    assert.equal(recorded(grouped, 155), false);
    assert.equal(recorded('## 과제 #1520 완료', 152), false);
    assert.equal(recorded('## 과제 #151·#1520 완료', 152), false);
    assert.equal(recorded('## 과제 #151 완료\n#152 별도 번호', 152), false);
  }
});

test('TEST_RESULTS still recognizes QA tags', () => {
  assert.equal(audit.resultsRecorded('qa-152-browser', 152), true);
  assert.equal(audit.resultsRecorded('qa-1520-browser', 152), false);
});
