import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {checkQaScript, findBuildCheck, qaTypecheckSkip} from '../qa-static-check.mjs';

for (const [rule, source] of [
  ['wait-for-function-string', "page.waitForFunction('document.querySelector(...)')"],
  ['wait-for-function-string', 'page.waitForFunction(`document.querySelector(${selector})`)'],
  ['direct-port-4310', "page.goto('http://127.0.0.1:4310/')"],
  ['direct-port-4310', "const BASE = 'http://localhost:4310'\npage.goto(BASE)"],
  ['direct-port-4310', "const PORT = 4310\nfetch(`http://localhost:${PORT}/`)"],
  ['direct-port-4310', 'const PORT = 4310\nhttps.request({hostname: "localhost", port: PORT})'],
  ['direct-port-4310', 'new WebSocket("ws://localhost:4310/socket")'],
  ['direct-port-4310', 'const baseURL = "http://localhost:4310"\nbrowser.newPage({baseURL})'],
]) {
  test(`blocks ${source.replaceAll('\n', ' ')}`, () => {
    const {blocks, warnings} = checkQaScript(source);
    const lines = source.split('\n');
    assert.deepEqual(blocks, [{rule, line: lines.length, text: lines.at(-1)}]);
    assert.deepEqual(warnings, []);
  });
}

test('allows callbacks, comments, test data and 4310 outside the URL port', () => {
  const source = `
    // page.waitForFunction('x'); page.goto('http://localhost:4310')
    /* fetch('http://localhost:4310'); page.clock.install(); */
    const data = ['waitForFunction', '4310', "page.goto('http://localhost:4310')"];
    const report = '4310 접속 금지';
    page.waitForFunction(() => document.querySelector('main'));
    page.waitForFunction(function () { return window.ready; });
    page.goto('https://example.test:43100/4310');
    fetch('https://example.test/report?error=:4310');
    page.goto('/items/4310');
    fetch(url, {body: 'http://localhost:4310'});
    const BASE = 'http://localhost:4310';
    function navigate(BASE: string) { return page.goto(BASE); }
  `;
  assert.deepEqual(checkQaScript(source), {blocks: [], warnings: []});
});

test('warns for page.clock and evaluate callbacks that close over outer bindings', () => {
  const source = [
    'page.clock.install();',
    'const read = () => 42;',
    'page.evaluate(() => read());',
    'page.$eval("main", el => read() + el.textContent);',
    'page.evaluateHandle(function () { return read(); });',
  ].join('\n');
  const {blocks, warnings} = checkQaScript(source);
  assert.deepEqual(blocks, []);
  assert.deepEqual(warnings.map(({rule, line}) => [rule, line]), [
    ['page-clock', 1], ['evaluate-outer-reference', 3],
    ['evaluate-outer-reference', 4], ['evaluate-outer-reference', 5],
  ]);
});

test('allows evaluate parameters, local declarations, property names and browser globals', () => {
  const source = `
    const value = 1, title = 'outer';
    page.evaluate((value) => {
      const local = {title: document.title};
      return JSON.stringify([window.name, local.title, value]);
    }, value);
  `;
  assert.deepEqual(checkQaScript(source), {blocks: [], warnings: []});
});

test('selects the last npm run build and uses its QA script hash', () => {
  const build = {name: 'compile', npm: ['run', 'build']};
  const checks = [build, {name: 'npm run build', node: ['test.mjs']}, {...build, timeoutSec: 30}];
  assert.equal(findBuildCheck([]), undefined);
  assert.equal(findBuildCheck([checks[1]]), undefined);
  assert.equal(findBuildCheck(checks), checks[2]);
  assert.equal(qaTypecheckSkip(undefined, undefined, 'abc'), 'skipped: 빌드 검사 없음');
  assert.equal(qaTypecheckSkip(build, 'abc', 'abc'), 'skipped: 변경 없음');
  assert.equal(qaTypecheckSkip(build, 'abc', 'def'), null);
  assert.equal(qaTypecheckSkip(build, undefined, 'abc'), null);
  assert.equal(qaTypecheckSkip(build, null, 'abc'), null);
});

const next = fileURLToPath(new URL('../', import.meta.url));
const script = 'scripts/fixture.mjs';
const report = 'artifacts/qa-991234-report.json';
const evidence = 'artifacts/qa-991234-proof.txt';
const validScript = `import fs from 'node:fs';
fs.mkdirSync('artifacts', {recursive: true});
fs.writeFileSync('${evidence}', 'proof');
fs.writeFileSync('${report}', JSON.stringify({items: [{id: 'fixture', expected: 1, measured: 1, pass: true, evidence: ['${evidence}']}]}));
`;

function qaFixture(t, {initial, fixed, build = false}) {
  const project = fs.mkdtempSync(path.join(next, 't6-fixtures', 'tmp-static-'));
  t.after(() => fs.rmSync(project, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const copy = path.join(project, 'supervisor-poc', 'next');
  const taskFile = path.join(copy, 'fixture', 'task.json');
  const runDir = path.join(path.dirname(taskFile), 'run');
  const agent = path.join(copy, 't6-fixtures', 'agent.mjs');
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, text);
  };
  for (const file of ['queue.mjs', 'supervisor.mjs', 'qa-static-check.mjs', 'qa-report.mjs', 'check-output.mjs', 'codex-report.mjs', 'review-brief.mjs']) {
    write(path.join(copy, file), fs.readFileSync(path.join(next, file)));
  }
  write(path.join(project, 'shared/model-settings.mjs'), fs.readFileSync(path.join(next, '../../shared/model-settings.mjs')));
  write(taskFile, JSON.stringify({
    id: 991234, title: 'QA fixture', project: '../../..', agent: 'codex', owns: [],
    checks: build ? [{name: 'build', npm: ['run', 'build']}] : [],
    verify: {script, report, run: [script], brief: 'fixture'},
  }));
  write(path.join(runDir, 'state.json'), JSON.stringify({
    before: [], cfgBefore: [null, null, null, null], baseCount: null, rework: 0,
    checks: build ? [{name: 'build', pass: true}] : [],
  }));
  write(agent, `import fs from 'node:fs';
import path from 'node:path';
const prompt = process.argv[process.argv.indexOf('-p') + 1];
const file = path.join(${JSON.stringify(project)}, '${script}');
const prep = JSON.parse(process.argv[process.argv.indexOf('--json-schema') + 1]).required.includes('ready');
fs.mkdirSync(path.dirname(file), {recursive: true});
if (prompt.startsWith('[Supervisor] QA exit ')) {
  fs.appendFileSync(${JSON.stringify(path.join(runDir, 'judges.txt'))}, prompt + '\\n');
} else {
  fs.writeFileSync(file, ${JSON.stringify(initial)});
  if (prompt.includes('QA 타입 검사 실패')) {
    fs.writeFileSync(file, ${JSON.stringify(fixed ?? initial)});
    fs.writeFileSync(${JSON.stringify(path.join(runDir, 'repair.txt'))}, prompt);
  }
}
console.log(JSON.stringify({status: 'SUCCESS', conversation_id: 'fixture-agy',
  structured_output: prep ? {ready: true, note: 'fixture'} : {verdict: 'PASS', reason: 'fixture', evidence: []}}));
`);
  if (build) write(path.join(project, 'node_modules/typescript/bin/tsc'), `
const fs = require('node:fs');
if (process.argv.slice(2).join(' ') !== '--noEmit -p tsconfig.json') process.exit(2);
if (fs.readFileSync('${script}', 'utf8').includes('TYPE_ERROR')) {
  console.log('other.ts(1,1): error TS2322');
  console.log('${script}(3,1): error TS2322');
  process.exitCode = 1;
}
`);
  const result = spawnSync(process.execPath, [path.join(copy, 'supervisor.mjs'), taskFile, '--verify'], {
    cwd: project, encoding: 'utf8', timeout: 20000,
    env: {...process.env, APPDATA: path.join(project, 'home'), SUPERVISOR_TEST_AGENT: agent},
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const read = file => fs.readFileSync(path.join(runDir, file), 'utf8');
  return {summary: JSON.parse(read('summary.json')), read, files: fs.readdirSync(runDir)};
}

test('static blocks spend one repair turn without running the QA script', t => {
  const s = qaFixture(t, {initial: "page.waitForFunction('x');"});
  assert.equal(s.summary.status, 'NEEDS_USER');
  assert.match(s.summary.why, /정적 검사 차단.*wait-for-function-string/);
  assert.match(s.files.join(' '), /agy-1\.json agy-2\.json/);
  assert.ok(!s.files.some(file => /^qa-\d+\.txt$/.test(file)));
});

test('changed QA scripts get type-checked and a type failure is repaired and rerun', t => {
  const warning = 'if (false) page.clock.install();\n';
  const s = qaFixture(t, {initial: validScript + warning + '// TYPE_ERROR\n', fixed: validScript + warning, build: true});
  assert.equal(s.summary.status, 'REVIEW_PENDING');
  assert.equal(s.summary.qa.typecheck, 'pass');
  assert.match(s.read('repair.txt'), /scripts\/fixture\.mjs\(3,1\).*\nother\.ts/);
  assert.match(s.read('judges.txt'), /정적 검사 경고.*page-clock/);
  assert.equal(s.summary.qa.staticWarnings[0].rule, 'page-clock');
  assert.ok(s.files.includes('qa-typecheck-1.txt'));
  assert.ok(s.files.includes('qa-typecheck-2.txt'));
});
