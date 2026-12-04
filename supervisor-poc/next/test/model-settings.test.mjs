import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const next = fileURLToPath(new URL('../', import.meta.url));
const spec = {
  id: 991246, name: 'model-settings-fixture', title: 'fixture',
  prompt: 'RISK: low — model settings test fixture',
  owns: ['owned.txt'], checks: [{name: 'fixture', node: ['-e', ''], countTests: true}],
};
const verify = {
  brief: 'Model settings fixture verification',
  script: 'scripts/verify-model-fixture.ts',
  report: 'artifacts/qa-991246-model-fixture.json',
  run: ['-e', ''],
};

function fixture(t, settings = {}) {
  const root = fs.mkdtempSync(path.join(next, 't6-fixtures/tmp-model-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const here = path.join(root, 'supervisor-poc/next');
  const appdata = path.join(root, 'data/appdata');
  const agent = path.join(here, 't6-fixtures/agent.mjs');
  const argvFile = path.join(root, 'artifacts/argv.jsonl');
  const taskFile = path.join(here, 'fixture/task.json');
  const runDir = path.join(here, 'fixture/run');
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, text);
  };
  for (const file of ['queue.mjs', 'dispatch.mjs', 'supervisor.mjs', 'qa-report.mjs', 'qa-static-check.mjs', 'check-output.mjs', 'codex-report.mjs', 'review-brief.mjs']) {
    write(path.join(here, file), fs.readFileSync(path.join(next, file)));
  }
  write(path.join(root, 'shared/model-settings.mjs'), fs.readFileSync(path.join(next, '../../shared/model-settings.mjs')));
  write(path.join(here, 't6-fixtures/original.mjs'), fs.readFileSync(path.join(next, 't6-fixtures/agent.mjs')));
  write(agent, `
    import fs from 'node:fs';
    const [agent, ...args] = process.argv.slice(2);
    const promptAt = agent === 'codex' ? args.length - 1 : args.indexOf('-p') + 1;
    const fixturePrompt = args[promptAt].includes('model settings test fixture');
    args[promptAt] = '<prompt>';
    if (agent === 'codex' && args[1] === 'resume') {
      process.env.SUPERVISOR_FIXTURE_EDITS = JSON.stringify([{phase: 'codex', file: 'owned.txt'}]);
    }
    const checkpoint = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(runDir, 'checkpoint.json'))}, 'utf8'));
    fs.appendFileSync(${JSON.stringify(argvFile)}, JSON.stringify({agent, args, fixturePrompt, checkpointArgs: checkpoint.modelArgs?.[agent]}) + '\\n');
    await import('./original.mjs');
  `);
  fs.mkdirSync(path.dirname(argvFile), {recursive: true});
  write(taskFile, JSON.stringify({...spec, ...settings, project: '../../..'}));
  if (settings.verify) write(path.join(root, verify.script), '');
  function invoke(module, ...args) {
    const result = spawnSync(process.execPath, [path.join(here, module), ...args], {
      cwd: root, encoding: 'utf8', timeout: 15000, windowsHide: true,
      env: {...process.env, APPDATA: appdata, SUPERVISOR_TEST_AGENT: agent,
        SUPERVISOR_FIXTURE_PROJECT: root, SUPERVISOR_FIXTURE_EDITS: '[]', SUPERVISOR_FIXTURE_QA_REPORT: '',
        SUPERVISOR_FIXTURE_QA_VERDICT: 'SCRIPT_ERROR'},
    });
    assert.ifError(result.error);
    return result;
  }
  const records = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return {
    policy: (contents, location = 'appdata') => write(
      path.join(location === 'appdata' ? path.join(appdata, 'Agent World') : path.join(root, 'data'), 'model-settings.local.json'),
      typeof contents === 'string' ? contents : JSON.stringify(contents),
    ),
    run(...args) {
      if (args[0] === '--verify') {
        // Exercise manual verification rather than dispatch's queued delegation.
        const queueFile = path.join(here, 'queue.json');
        const queue = JSON.parse(fs.readFileSync(queueFile));
        queue.items = queue.items.filter(item => !(item.id === spec.id && item.status === 'queued'));
        fs.writeFileSync(queueFile, JSON.stringify(queue));
      }
      const result = invoke('supervisor.mjs', taskFile, ...args);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const {launch, status} = JSON.parse(fs.readFileSync(path.join(runDir, 'summary.json'), 'utf8'));
      return {
        launch, status,
        turns: records(argvFile),
        starts: records(path.join(runDir, 'events.jsonl')).filter(event => event.event === 'agent_started'),
      };
    },
    feedback: () => {
      const file = path.join(runDir, 'feedback.txt');
      write(file, 'Rework fixture');
      return file;
    },
    check(fields) {
      const file = path.join(here, 'spec.json');
      write(file, JSON.stringify({...spec, id: spec.id + 1, ...fields,
        ...(fields.verify && {verify: {...fields.verify, report: 'artifacts/qa-991247-model-fixture.json'}})}));
      return invoke('dispatch.mjs', 'check', file);
    },
  };
}

const policy = effort => ({version: 1, agents: {codex: {effort}}});
const codexFlags = args => args.flatMap((arg, i) =>
  arg === '-m' || (arg === '-c' && args[i + 1].startsWith('model_reasoning_effort=')) ? [arg, args[i + 1]] : [],
);

test('Codex exec places the default medium effort before the final prompt', t => {
  const {launch, turns: [{args, fixturePrompt, checkpointArgs}], starts} = fixture(t).run();
  assert.equal(args[0], 'exec');
  assert.deepEqual(codexFlags(args), ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=medium']);
  assert.ok(fixturePrompt, 'the last argument is the task prompt');
  assert.deepEqual(checkpointArgs, ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=medium']);
  assert.deepEqual(launch, {policyFile: 'none', codex: {
    modelArg: 'gpt-6.1-sol', effortArg: 'medium', source: {model: 'app', effort: 'app'}, fallbackReason: null,
  }});
  assert.deepEqual(starts[0].launch, launch);
});

test('Codex passes a custom model and records why its effort was omitted', t => {
  const {launch, turns: [{args}]} = fixture(t, {model: 'gpt-x', effort: 'high'}).run();
  assert.deepEqual(codexFlags(args), ['-m', 'gpt-x']);
  assert.equal(launch.codex.modelArg, 'gpt-x');
  assert.equal(launch.codex.effortArg, null);
  assert.ok(launch.codex.fallbackReason);
});

for (const effort of [undefined, 'high', 'cli']) test(`APPDATA policy with task effort ${effort}`, t => {
  const f = fixture(t, {effort});
  f.policy(policy('low'), 'appdata');
  f.policy(policy('medium'), 'project');
  const {launch, turns: [{args}]} = f.run();
  assert.equal(launch.policyFile, 'appdata');
  assert.deepEqual(codexFlags(args), ['-m', 'gpt-6.1-sol', ...(effort === 'cli' ? [] : ['-c', `model_reasoning_effort=${effort ?? 'low'}`])]);
});

test('project policy is used when the APPDATA file is absent', t => {
  const f = fixture(t);
  f.policy(policy('low'), 'project');
  const {launch, turns: [{args}]} = f.run();
  assert.equal(launch.policyFile, 'project');
  assert.deepEqual(codexFlags(args), ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=low']);
});

test('invalid APPDATA policy keeps its origin, records the error, and uses defaults', t => {
  const f = fixture(t);
  f.policy('private invalid policy');
  f.policy(policy('low'), 'project');
  const {launch, turns: [{args}], starts} = f.run();
  assert.equal(launch.policyFile, 'appdata');
  assert.ok(launch.policyError);
  assert.doesNotMatch(JSON.stringify(launch), /private invalid policy/);
  assert.deepEqual(codexFlags(args), ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=medium']);
  assert.deepEqual(starts[0].launch, launch);
});

for (const first of [{effort: 'low'}, {model: 'gpt-x', effort: 'high'}]) {
  test(`Codex resume preserves the first flags (${first.model ?? first.effort}) across Supervisor runs`, t => {
    const f = fixture(t);
    f.policy({version: 1, agents: {codex: first}});
    const initial = f.run();
    const expected = first.model ? ['-m', 'gpt-x'] : ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=low'];
    assert.deepEqual(codexFlags(initial.turns[0].args), expected);
    f.policy('invalid policy written after launch');
    const resumed = f.run('--rework', f.feedback());
    assert.equal(resumed.status, 'VERIFY_PENDING');
    const args = resumed.turns[1].args;
    assert.deepEqual(args.slice(0, 2), ['exec', 'resume']);
    assert.ok(args.includes('fixture-thread'));
    assert.deepEqual(codexFlags(args), expected);
    assert.deepEqual(resumed.launch, initial.launch);
    assert.deepEqual(resumed.starts[1].launch, initial.launch);
  });
}

for (const effort of ['high', undefined]) test(`AGY verify uses ${effort ?? 'medium'} before -p on every conversation turn`, t => {
  const f = fixture(t, {verify: {...verify, effort}});
  assert.equal(f.run().status, 'QA_DELEGATED');
  const initial = f.run('--verify');
  f.policy({version: 1, agents: {antigravity: {effort: 'low'}}});
  const {launch, turns, starts} = f.run('--verify');
  const agy = turns.filter(turn => turn.agent === 'agy');
  assert.ok(agy.length > 1);
  for (const [i, {args}] of agy.entries()) {
    const index = args.indexOf('--effort');
    assert.ok(index >= 0 && index < args.indexOf('-p'));
    assert.equal(args[index + 1], effort ?? 'medium');
    if (i > 0) assert.equal(args[args.indexOf('--conversation') + 1], 'fixture-agy');
  }
  assert.equal(launch.agy.effortArg, effort ?? 'medium');
  assert.deepEqual(starts.at(-1).launch, initial.launch);
});

test('AGY-only tasks take model settings from the task', t => {
  const {launch, turns: [{args}]} = fixture(t, {agent: 'agy', model: 'agy-x', effort: 'high'}).run();
  const i = args.indexOf('--model');
  assert.ok(i >= 0 && i < args.indexOf('-p'));
  assert.equal(args[i + 1], 'agy-x');
  assert.ok(!args.includes('--effort'));
  assert.deepEqual(Object.keys(launch), ['policyFile', 'agy']);
});

test('dispatch check validates model and effort for both implementation and verification', t => {
  const f = fixture(t);
  for (const [fields, field] of [
    [{model: '-rf'}, 'model'], [{effort: 'huge'}, 'effort'],
    [{verify: {...verify, model: '-rf'}}, 'verify.model'], [{verify: {...verify, effort: 'huge'}}, 'verify.effort'],
    [{agent: 'agy', model: '-rf'}, 'model'],
  ]) {
    const result = f.check(fields);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.ok(result.stderr.includes(field + ':'), result.stderr);
  }
  for (const fields of [{effort: 'high'}, {model: 'gpt-x', effort: 'cli', verify: {...verify, model: 'agy-x', effort: 'high'}}]) {
    const result = f.check(fields);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
});
