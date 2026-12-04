import assert from 'node:assert/strict';
import fs, { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AGENTS, CATALOG, DEFAULT_MODELS, EFFORTS, WORK_TYPES, loadPolicy, resolve, savePolicy,
  supportedEfforts, toArgs, validateModelId, validatePolicy,
} from '../shared/model-settings.mjs';
import type { ModelPolicy } from '../shared/model-settings.mjs';

test('all agents receive only their medium effort flag by default', () => {
  for (const agent of AGENTS) {
    const resolved = resolve({ agent });
    assert.deepEqual(resolved, {
      model: DEFAULT_MODELS[agent], effort: 'medium', modelArg: DEFAULT_MODELS[agent], effortArg: 'medium',
      source: { model: 'app', effort: 'app' }, fallbackReason: null,
    });
    assert.deepEqual(toArgs(agent, resolved), agent === 'codex'
      ? ['-m', DEFAULT_MODELS[agent], '-c', 'model_reasoning_effort=medium']
      : ['--model', DEFAULT_MODELS[agent], '--effort', 'medium']);
  }
});

test('header mode is fixed by default and auto mode uses the work type table', () => {
  const agent = 'claude' as const;
  const policy = { version: 1, headerClaude: { mode: 'auto' } } as const;
  assert.equal(resolve({ agent, workType: 'spec' }).effort, 'medium');
  for (const workType of WORK_TYPES) {
    const effort = ['dispatch', 'progress', 'record', 'spec', 'small-review'].includes(workType)
      ? 'low' : 'medium';
    assert.equal(resolve({ agent, workType, policy }).effort, effort);
  }
  for (const workType of ['new-type', 'constructor', 'mixed']) {
    assert.equal(resolve({ agent, workType, policy }).effort, 'medium');
  }
  assert.equal(resolve({
    agent, workType: 'spec', policy: {
      version: 1, headerClaude: { mode: 'auto', byWorkType: { spec: 'medium' } },
    },
  }).effort, 'medium');
  assert.equal(resolve({
    agent, workType: 'spec', policy: {
      version: 1, headerClaude: { mode: 'fixed', fixedEffort: 'high', byWorkType: { spec: 'low' } },
    },
  }).effort, 'high');
});

test('header auto mode retains the Claude agent model', () => {
  const resolved = resolve({
    agent: 'claude', workType: 'spec',
    policy: { version: 1, agents: { claude: { model: 'opus' } }, headerClaude: { mode: 'auto' } },
  });
  assert.equal(resolved.model, 'opus');
  assert.equal(resolved.source.model, 'user');
  assert.equal(resolved.effortArg, 'low');
});

test('header uses the Claude agent effort when no fixed effort is set', () => {
  for (const headerClaude of [undefined, { mode: 'fixed' } as const]) {
    const resolved = resolve({
      agent: 'claude', workType: 'spec',
      policy: { version: 1, agents: { claude: { effort: 'high' } }, headerClaude },
    });
    assert.equal(resolved.effort, 'high');
    assert.equal(resolved.source.effort, 'user');
  }
});

test('resolution selects each field and its source independently', () => {
  const policy: ModelPolicy = {
    version: 1,
    agents: { claude: { effort: 'low', model: 'fable' } },
    taskOverrides: { '#184': { effort: 'high', model: 'opus' } },
  };
  const context = { agent: 'claude' as const, taskKey: '#184', policy };
  const explicit = resolve({ ...context, task: { effort: 'max' } });
  assert.deepEqual(explicit.source, { model: 'taskOverride', effort: 'task' });
  assert.equal(explicit.effort, 'max');
  assert.deepEqual(toArgs('claude', explicit), ['--model', 'opus', '--effort', 'max']);

  const override = resolve({ ...context, task: { model: 'sonnet' } });
  assert.deepEqual(override.source, { model: 'task', effort: 'taskOverride' });
  assert.equal(override.effort, 'high');

  const user = resolve({ ...context, taskKey: 'another' });
  assert.deepEqual(user.source, { model: 'user', effort: 'user' });
  assert.equal(user.model, 'fable');
  assert.equal(user.effort, 'low');
});

test('catalog entries and argument fallbacks reflect known support', () => {
  assert.equal(CATALOG.length, 47);
  assert.deepEqual(supportedEfforts('claude', 'fable'), EFFORTS);
  assert.deepEqual(supportedEfforts('antigravity', 'cli'), EFFORTS);
  assert.deepEqual(supportedEfforts('codex', 'cli'), ['low', 'medium', 'high']);
  assert.equal(supportedEfforts('codex', 'gpt-x'), null);

  const agent = 'codex' as const;
  const unsupported = resolve({ agent, task: { effort: 'max' } });
  assert.equal(unsupported.effortArg, null);
  assert.equal(unsupported.fallbackReason, '이 모델은 max를 지원하지 않아요');

  const direct = resolve({ agent, task: { model: 'gpt-x' } });
  assert.equal(direct.effortArg, null);
  assert.equal(direct.fallbackReason, '이 모델의 effort 지원을 확인하지 못했어요');
  assert.deepEqual(toArgs(agent, direct), ['-m', 'gpt-x']);

  const cli = resolve({ agent, task: { model: 'gpt-x', effort: 'cli' } });
  assert.equal(cli.effortArg, null);
  assert.equal(cli.fallbackReason, null);

  const custom = resolve({
    agent, task: { model: 'gpt-x' },
    catalog: [{ provider: agent, modelId: 'gpt-x', label: 'Test model', efforts: ['medium'], source: 'test' }],
  });
  assert.deepEqual(toArgs(agent, custom), ['-m', 'gpt-x', '-c', 'model_reasoning_effort=medium']);
});

test('model and effort values are revalidated before creating arguments', () => {
  const valid = resolve({ agent: 'claude' });
  for (const model of ['-rf', 'a b', 'x"y', 'm=1', 'a;b', 'a\nb', 'a\n', 'a'.repeat(65)]) {
    assert.equal(validateModelId('claude', model).ok, false);
    assert.throws(() => toArgs('claude', { ...valid, modelArg: model }));
    const resolved = resolve({ agent: 'claude', task: { model } });
    assert.equal(resolved.modelArg, null);
    assert.ok(resolved.fallbackReason);
  }
  assert.equal(validateModelId('codex', 'gpt-x.1_test').ok, true);
  assert.throws(() => toArgs('codex', { ...valid, effortArg: 'cli' as never }));
});

test('policy validation rejects unknown keys and invalid nested values', () => {
  for (const policy of [
    null, { version: 2 }, { version: 1, agents: [] }, { version: 1, extra: true },
    { version: 1, agents: { other: {} } }, { version: 1, agents: { claude: { extra: true } } },
    { version: 1, headerClaude: { mode: 'other' } },
    { version: 1, headerClaude: { mode: 'auto', byWorkType: { other: 'high' } } },
    { version: 1, headerClaude: { mode: 'fixed', fixedEffort: 'invalid' } },
    { version: 1, taskOverrides: { 'bad\n': {} } },
    { version: 1, taskOverrides: { '#184': { model: '-rf' } } },
  ]) {
    const result = validatePolicy(policy);
    assert.equal(result.ok, false);
    assert.ok(result.errors.length);
  }
});

test('policy changes are atomic and concurrent saves retain every change', async (t) => {
  const root = await mkdtemp(join('tests', '.model-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'policy.json');
  assert.deepEqual(await loadPolicy(file), { policy: { version: 1 }, source: 'none' });
  assert.equal((await savePolicy(file, { kind: 'agent', agent: 'codex', model: 'gpt-x' })).ok, true);
  assert.deepEqual((await loadPolicy(file)).policy, { version: 1, agents: { codex: { model: 'gpt-x' } } });
  assert.equal((await savePolicy(file, { kind: 'agent', agent: 'codex', effort: 'cli' })).ok, true);
  assert.equal((await savePolicy(file, { kind: 'headerMode', mode: 'auto' })).ok, true);
  const entries = WORK_TYPES.slice(0, 10);
  const changes = await Promise.all(entries.map((workType) =>
    savePolicy(file, { kind: 'headerWorkType', workType, effort: 'high' })));
  assert.ok(changes.every(({ ok }) => ok));
  assert.equal((await savePolicy(file, { kind: 'taskOverride', taskKey: '__proto__', effort: 'low' })).ok, true);
  assert.equal((await loadPolicy(file)).policy.taskOverrides?.['__proto__']?.effort, 'low');
  assert.equal((await savePolicy(file, { kind: 'clearTaskOverride', taskKey: '__proto__' })).ok, true);

  const before = await readFile(file, 'utf8');
  const expected = {
    version: 1, agents: { codex: { model: 'gpt-x', effort: 'cli' } },
    headerClaude: { mode: 'auto', byWorkType: Object.fromEntries(entries.map((key) => [key, 'high'])) },
    taskOverrides: {},
  };
  assert.deepEqual(JSON.parse(before), expected);
  assert.deepEqual((await loadPolicy(file)).policy, expected);
  assert.equal((await savePolicy(file, { kind: 'agent', agent: 'codex', model: '-rf' })).ok, false);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.deepEqual(await readdir(root), ['policy.json']);
});

for (const { name, code, failures, attempts, succeeds } of [
  { name: 'retries two EPERM failures', code: 'EPERM', failures: 2, attempts: 3, succeeds: true },
  { name: 'stops after persistent EPERM', code: 'EPERM', failures: Infinity, attempts: 5, succeeds: false },
  { name: 'does not retry ENOENT', code: 'ENOENT', failures: Infinity, attempts: 1, succeeds: false },
]) {
  test(`policy rename ${name}`, async (t) => {
    const root = await mkdtemp(join('tests', '.model-settings-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const file = join(root, 'policy.json');
    const before = '{"version":1}\n';
    await writeFile(file, before);
    const rename = fs.rename;
    let calls = 0;
    const mocked = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
      if (++calls <= failures) throw Object.assign(new Error(code), { code });
      return rename(...args);
    });
    syncBuiltinESMExports();
    try {
      const result = await savePolicy(file, { kind: 'headerMode', mode: 'auto' });
      assert.equal(calls, attempts);
      assert.deepEqual(result, succeeds ? { ok: true } : { ok: false, reason: '정책 파일을 저장할 수 없어요' });
      const after = await readFile(file, 'utf8');
      if (succeeds) assert.deepEqual(JSON.parse(after), { version: 1, headerClaude: { mode: 'auto' } });
      else assert.equal(after, before);
      assert.deepEqual(await readdir(root), ['policy.json']);
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test('policy load retries EACCES on open and EBUSY on read', async (t) => {
  const root = await mkdtemp(join('tests', '.model-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'policy.json');
  await writeFile(file, '{"version":1}');
  const open = fs.open;
  let opens = 0;
  let reads = 0;
  const mocked = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    if (++opens === 1) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    const handle = await open(...args);
    const read = handle.read.bind(handle);
    t.mock.method(handle, 'read', async (...args: [Buffer, number, number, number | null]) => {
      if (++reads === 1) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return read(...args);
    });
    return handle;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await loadPolicy(file), { policy: { version: 1 }, source: 'file' });
    assert.equal(opens, 2);
    assert.equal(reads, 3);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test('load failures return the default policy and preserve invalid files on save', async (t) => {
  const root = await mkdtemp(join('tests', '.model-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'policy.json');
  for (const contents of ['{', ' '.repeat(16 * 1024 + 1), '{"version":1,"unknown":true}']) {
    await writeFile(file, contents);
    const result = await loadPolicy(file);
    assert.deepEqual(result.policy, { version: 1 });
    assert.ok('error' in result && result.error);
    assert.equal((await savePolicy(file, { kind: 'headerMode', mode: 'auto' })).ok, false);
    assert.equal(await readFile(file, 'utf8'), contents);
  }
});


test('exact catalog IDs declare provider and effort support', () => {
  const ids = [
    ['claude','claude-fable-5-2',EFFORTS], ['claude','claude-opus-5-5',EFFORTS],
    ['claude','claude-sonnet-5-5',EFFORTS], ['claude','claude-haiku-5-5',EFFORTS],
    ...['gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-terra','gpt-6.1-sol','gpt-6-astra','gpt-6-sol','gpt-6-luna',
      'gpt-5.6-sol','gpt-5.6-terra','gpt-5.6-luna'].map(id=>['codex',id,['low','medium','high']]),
    ...[
      'gemini-4-neon-high','gemini-4-neon-xhigh','gemini-4-neon-medium','gemini-4-neon-low',
      'gemini-4-carbon-medium','gemini-4-carbon-high','gemini-4-carbon-low',
      'gemini-4-argon-medium','gemini-4-argon-high','gemini-4-argon-low',
      'gemini-4-hydrogen-high','gemini-4-hydrogen-xhigh','gemini-4-hydrogen-medium','gemini-4-hydrogen-low',
      'gemini-pro-orchestrator-neon','gemini-pro-orchestrator','gemini-pro-orchestrator-argon',
      'gemini-3.8-flash-high','gemini-3.8-flash-medium','gemini-3.8-flash-low',
      'claude-opus-5-5-low','claude-opus-5-5-medium','claude-opus-5-5-high',
      'claude-sonnet-5-5-low','claude-sonnet-5-5-medium','claude-sonnet-5-5-high','gpt-oss-120b-medium',
    ].map(id=>['antigravity',id,EFFORTS]),
  ];
  assert.deepEqual(CATALOG.slice(0,6).map(entry=>entry.modelId), ['cli','cli','cli','fable','opus','sonnet']);
  for(const [provider,modelId,efforts] of ids){
    const entry=CATALOG.find(entry=>entry.modelId===modelId);
    assert.ok(entry,String(modelId));
    assert.equal(entry.provider,provider);
    assert.deepEqual(entry.efforts,efforts);
    assert.equal(entry.source,'설치본 확인 2026-11-26(agy models·codex models_cache)');
  }
  assert.equal(CATALOG.find(entry=>entry.modelId==='opus')?.label,'Opus (별칭)');
  assert.equal(CATALOG.find(entry=>entry.modelId==='gemini-4-neon-medium')?.label,'Gemini 4 Neon (Medium) · gemini-4-neon-medium');
  assert.ok(!CATALOG.some(entry=>['gpt-reserve','codex-auto-review'].includes(entry.modelId)));
});

test('exact models retain argument rules and unknown effort fallback', () => {
  for(const [agent,model,args,effortArg] of [
    ['claude','claude-opus-5-5',['--model','claude-opus-5-5','--effort','high'],'high'],
    ['codex','gpt-6.2-sol',['-m','gpt-6.2-sol','-c','model_reasoning_effort=high'],'high'],
    ['antigravity','gemini-4-neon-high',['--model','gemini-4-neon-high','--effort','high'],'high'],
    ['claude','unregistered-model',['--model','unregistered-model'],null],
  ] as const){
    const resolved=resolve({agent,task:{model,effort:'high'}});
    assert.equal(resolved.effortArg,effortArg);
    assert.deepEqual(toArgs(agent,resolved),args);
    assert.equal(resolved.fallbackReason,effortArg?null:'이 모델의 effort 지원을 확인하지 못했어요');
  }
  assert.equal(validateModelId('codex','gpt-6.2-sol --unsafe').ok,false);
});

test('saved opus alias is preserved and exact model can return to CLI', async t => {
  const root=await mkdtemp(join('tests','.model-settings-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file=join(root,'policy.json');
  for(const model of ['opus','claude-opus-5-5','cli']){
    assert.equal((await savePolicy(file,{kind:'agent',agent:'claude',model,effort:'high'})).ok,true);
    const {policy}=await loadPolicy(file);
    assert.equal(policy.agents?.claude?.model,model);
    assert.deepEqual(toArgs('claude',resolve({agent:'claude',policy})),['--model',model==='cli'?DEFAULT_MODELS.claude:model,'--effort','high']);
  }
});

test('missing or legacy CLI model uses the app ID with app source at every priority',()=>{
  for(const agent of AGENTS){
    for(const context of [
      {}, {task:{model:'cli'}},
      {policy:{version:1,agents:{[agent]:{model:'cli'}}}},
      {taskKey:'T',policy:{version:1,taskOverrides:{T:{model:'cli'}}}},
      {task:{model:'cli'},taskKey:'T',policy:{version:1,agents:{[agent]:{model:'custom'}},taskOverrides:{T:{model:'other'}}}},
    ] as const){
      const resolved=resolve({agent,...context});
      assert.equal(resolved.model,DEFAULT_MODELS[agent]);
      assert.equal(resolved.modelArg,DEFAULT_MODELS[agent]);
      assert.equal(resolved.source.model,'app');
      assert.equal(resolved.effortArg,'medium');
      assert.deepEqual(toArgs(agent,resolved),agent==='codex'
        ? ['-m',DEFAULT_MODELS[agent],'-c','model_reasoning_effort=medium']
        : ['--model',DEFAULT_MODELS[agent],'--effort','medium']);
    }
  }
  assert.equal(resolve({agent:'codex',task:{model:'gpt-6.2-sol'}}).effortArg,'medium');
});

test('changing Claude exact model preserves auto and fixed header effort policy',async t=>{
  const root=await mkdtemp(join('tests','.model-settings-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const headerClaude of [
    {mode:'auto',byWorkType:{record:'high',spec:'max'}},
    {mode:'fixed',fixedEffort:'xhigh',byWorkType:{record:'low'}},
  ] as const){
    const file=join(root,headerClaude.mode+'.json');
    await writeFile(file,JSON.stringify({version:1,headerClaude}));
    for(const model of ['claude-fable-5-2','claude-opus-5-5','claude-sonnet-5-5','claude-haiku-5-5']){
      assert.equal((await savePolicy(file,{kind:'agent',agent:'claude',model,effort:'medium'})).ok,true);
      const {policy}=await loadPolicy(file);
      assert.deepEqual(policy.headerClaude,headerClaude);
      for(const workType of ['record','spec'] as const){
        const effort=headerClaude.mode==='auto'?headerClaude.byWorkType[workType]:headerClaude.fixedEffort;
        const resolved=resolve({agent:'claude',workType,policy});
        assert.equal(resolved.effortArg,effort);
        assert.deepEqual(toArgs('claude',resolved),['--model',model,'--effort',effort]);
      }
    }
  }
});
