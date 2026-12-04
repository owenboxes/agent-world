import { randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { resolve as absolutePath } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
export const AGENTS = Object.freeze(['claude', 'codex', 'antigravity']);
export const APP_DEFAULTS = Object.freeze({ version: 1, effort: 'medium', headerMode: 'fixed' });
export const DEFAULT_MODELS = Object.freeze({
  claude: 'claude-opus-5-5', codex: 'gpt-6.1-sol', antigravity: 'gemini-4-neon-medium',
});

export const DEFAULT_BY_WORK_TYPE = Object.freeze({
  dispatch: 'low',
  progress: 'low',
  record: 'low',
  spec: 'low',
  'small-review': 'low',
  'multi-module-design': 'medium',
  'repeat-failure': 'medium',
  'sensitive-review': 'medium',
  'concurrency-design': 'medium',
  mixed: 'medium',
  unknown: 'medium',
});
export const WORK_TYPES = Object.freeze(Object.keys(DEFAULT_BY_WORK_TYPE));
const CATALOG_CODEX_EFFORTS = Object.freeze(['low', 'medium', 'high']);

export const CATALOG = Object.freeze([
  { provider: 'claude', modelId: 'cli', label: 'CLI 기본 모델', efforts: EFFORTS, source: 'claude --help' },
  {
    provider: 'codex', modelId: 'cli', label: 'CLI 기본 모델',
    efforts: CATALOG_CODEX_EFFORTS,
    source: 'codex -c model_reasoning_effort, 현재 config medium 사용',
  },
  { provider: 'antigravity', modelId: 'cli', label: 'CLI 기본 모델', efforts: EFFORTS, source: 'agy --help' },
  ...['fable', 'opus', 'sonnet'].map((modelId) => ({
    provider: 'claude', modelId, label: `${modelId[0].toUpperCase()}${modelId.slice(1)} (별칭)`, efforts: EFFORTS, source: 'claude --help 별칭·effort 목록',
  })),
  ...[
    { provider: 'claude', modelId: 'claude-fable-5-2', label: 'Fable 5.2 · claude-fable-5-2', efforts: EFFORTS },
    { provider: 'claude', modelId: 'claude-opus-5-5', label: 'Opus 5.5 · claude-opus-5-5', efforts: EFFORTS },
    { provider: 'claude', modelId: 'claude-sonnet-5-5', label: 'Sonnet 5.5 · claude-sonnet-5-5', efforts: EFFORTS },
    { provider: 'claude', modelId: 'claude-haiku-5-5', label: 'Haiku 5.5 · claude-haiku-5-5', efforts: EFFORTS },
    ...['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna',
      'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']
      .map((modelId) => ({ provider: 'codex', modelId, label: modelId, efforts: CATALOG_CODEX_EFFORTS })),
    ...[
      ['gemini-4-neon-high', 'Gemini 4 Neon (High)'],
      ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'],
      ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'],
      ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'],
      ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'],
      ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)'],
      ['gemini-4-carbon-low', 'Gemini 4 Carbon (Low)'],
      ['gemini-4-argon-medium', 'Gemini 4 Argon (Medium)'],
      ['gemini-4-argon-high', 'Gemini 4 Argon (High)'],
      ['gemini-4-argon-low', 'Gemini 4 Argon (Low)'],
      ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'],
      ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)'],
      ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'],
      ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)'],
      ['gemini-pro-orchestrator-neon', 'Gemini Pro Orchestrator (Neon)'],
      ['gemini-pro-orchestrator', 'Gemini Pro Orchestrator'],
      ['gemini-pro-orchestrator-argon', 'Gemini Pro Orchestrator (Argon)'],
      ['gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'],
      ['gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)'],
      ['gemini-3.8-flash-low', 'Gemini 3.8 Flash (Low)'],
      ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)'],
      ['claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'],
      ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)'],
      ['claude-sonnet-5-5-low', 'Claude Sonnet 5.5 (Low)'],
      ['claude-sonnet-5-5-medium', 'Claude Sonnet 5.5 (Medium)'],
      ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'],
      ['gpt-oss-120b-medium', 'GPT OSS 120B (Medium)'],
    ].map(([modelId, name]) => ({ provider: 'antigravity', modelId, label: `${name} · ${modelId}`, efforts: EFFORTS })),
  ].map((entry) => ({
    ...entry, source: '설치본 확인 2026-11-26(agy models·codex models_cache)',
  })),
].map((entry) => Object.freeze(entry)));

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$(?![\s\S])/;
const TASK_KEY = /^[A-Za-z0-9#._-]{1,64}$(?![\s\S])/;
const MAX_POLICY_BYTES = 16 * 1024;
const pendingSaves = new Map();
const invalidModelReason = '모델 ID 형식이 올바르지 않아요';

function own(record, key) {
  return record != null && Object.hasOwn(record, key) ? record[key] : undefined;
}

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSettingEffort(value) {
  return value === 'cli' || EFFORTS.includes(value);
}

function isTaskKey(key) {
  return typeof key === 'string' && TASK_KEY.test(key);
}

function isModelId(id) {
  return typeof id === 'string' && MODEL_ID.test(id);
}

export function validateModelId(provider, id) {
  const ok = AGENTS.includes(provider) && isModelId(id);
  return { ok, reason: ok ? null : invalidModelReason };
}

export function supportedEfforts(provider, modelId) {
  return catalogEfforts(CATALOG, provider, modelId);
}

function catalogEfforts(catalog, provider, modelId) {
  return catalog.find((entry) => entry.provider === provider && entry.modelId === modelId)?.efforts ?? null;
}

export function validatePolicy(obj) {
  const errors = [];

  function fields(value, allowed, path) {
    if (!isRecord(value)) {
      errors.push(`${path}: 객체가 필요해요`);
      return [];
    }
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== 'string' || !allowed(key))) {
      errors.push(`${path}: 허용되지 않는 키가 있어요`);
    }
    return keys.filter((key) => typeof key === 'string' && allowed(key)).map((key) => [key, value[key]]);
  }

  function checkSettings(value, path) {
    for (const [key, setting] of fields(value, (key) => key === 'model' || key === 'effort', path)) {
      if (key === 'model' ? !isModelId(setting) : !isSettingEffort(setting)) {
        errors.push(`${path}.${key}: 값이 올바르지 않아요`);
      }
    }
  }

  const policyFields = ['version', 'agents', 'headerClaude', 'taskOverrides'];
  for (const [key, value] of fields(obj, (key) => policyFields.includes(key), 'policy')) {
    if (key === 'agents') {
      for (const [agent, settings] of fields(value, (key) => AGENTS.includes(key), key)) {
        checkSettings(settings, `agents.${agent}`);
      }
    }
    if (key === 'headerClaude') {
      const headerFields = ['mode', 'fixedEffort', 'byWorkType'];
      for (const [field, setting] of fields(value, (key) => headerFields.includes(key), key)) {
        if (field === 'fixedEffort' && !isSettingEffort(setting)) {
          errors.push('headerClaude.fixedEffort: effort 값이 올바르지 않아요');
        }
        if (field === 'byWorkType') {
          const path = 'headerClaude.byWorkType';
          for (const [workType, effort] of fields(setting, (key) => WORK_TYPES.includes(key), path)) {
            if (!isSettingEffort(effort)) errors.push(`${path}.${workType}: effort 값이 올바르지 않아요`);
          }
        }
      }
      const mode = own(value, 'mode');
      if (mode !== 'auto' && mode !== 'fixed') errors.push('headerClaude.mode: auto 또는 fixed가 필요해요');
    }
    if (key === 'taskOverrides') {
      for (const [, settings] of fields(value, isTaskKey, key)) checkSettings(settings, 'taskOverrides 항목');
    }
  }
  if (own(obj, 'version') !== APP_DEFAULTS.version) errors.push('policy.version: 1이 필요해요');
  return { ok: errors.length === 0, errors };
}

async function retryTransientFs(operation) {
  for (const wait of [10, 20, 40, 80]) {
    try {
      return await operation();
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error;
      await delay(wait);
    }
  }
  return operation();
}

export async function loadPolicy(file) {
  const defaults = { version: APP_DEFAULTS.version };
  try {
    let handle;
    try {
      handle = await retryTransientFs(() => open(file, 'r'));
    } catch (error) {
      if (error.code === 'ENOENT') return { policy: defaults, source: 'none' };
      throw error;
    }

    const buffer = Buffer.alloc(MAX_POLICY_BYTES + 1);
    let size = 0;
    try {
      while (size < buffer.length) {
        const { bytesRead } = await retryTransientFs(() => handle.read(buffer, size, buffer.length - size, size));
        if (bytesRead === 0) break;
        size += bytesRead;
      }
    } finally {
      await handle.close();
    }
    if (size > MAX_POLICY_BYTES) return { policy: defaults, error: '정책 파일이 16KiB를 초과해요' };

    let policy;
    try {
      policy = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)));
    } catch {
      return { policy: defaults, error: '정책 파일의 JSON이 손상됐어요' };
    }
    const { ok, errors } = validatePolicy(policy);
    return ok ? { policy, source: 'file' } : { policy: defaults, error: errors.join(', ') };
  } catch {
    return { policy: defaults, error: '정책 파일을 읽을 수 없어요' };
  }
}

function applyChange(policy, change) {
  if (!isRecord(change)) return false;
  const { kind, ...fields } = change;
  switch (kind) {
    case 'agent': {
      const { agent, ...settings } = fields;
      if (!AGENTS.includes(agent)) return false;
      policy.agents ??= {};
      policy.agents[agent] = { ...own(policy.agents, agent), ...settings };
      return true;
    }
    case 'headerMode':
      if (Reflect.ownKeys(fields).some((key) => key !== 'mode' && key !== 'fixedEffort')) return false;
      policy.headerClaude = { ...policy.headerClaude, ...fields, mode: fields.mode };
      return true;
    case 'headerWorkType': {
      const { workType, effort, ...extra } = fields;
      if (!WORK_TYPES.includes(workType) || Reflect.ownKeys(extra).length) return false;
      policy.headerClaude ??= { mode: APP_DEFAULTS.headerMode };
      policy.headerClaude.byWorkType = { ...policy.headerClaude.byWorkType, [workType]: effort };
      return true;
    }
    case 'taskOverride': {
      const { taskKey, ...settings } = fields;
      if (!isTaskKey(taskKey)) return false;
      policy.taskOverrides = {
        ...policy.taskOverrides,
        [taskKey]: { ...own(policy.taskOverrides, taskKey), ...settings },
      };
      return true;
    }
    case 'clearTaskOverride': {
      const { taskKey, ...extra } = fields;
      if (!isTaskKey(taskKey) || Reflect.ownKeys(extra).length) return false;
      if (policy.taskOverrides) delete policy.taskOverrides[taskKey];
      return true;
    }
    default:
      return false;
  }
}

async function persistChange(file, change) {
  let temporaryFile;
  try {
    const result = await loadPolicy(file);
    if ('error' in result) return { ok: false, reason: result.error };
    const { policy } = result;
    if (!applyChange(policy, change)) return { ok: false, reason: '정책 변경 형식이 올바르지 않아요' };

    const { ok, errors } = validatePolicy(policy);
    if (!ok) return { ok: false, reason: errors.join(', ') };
    const contents = JSON.stringify(policy);
    if (Buffer.byteLength(contents) > MAX_POLICY_BYTES) {
      return { ok: false, reason: '정책 파일이 16KiB를 초과해요' };
    }

    const candidate = `${file}.${randomUUID()}.tmp`;
    const handle = await open(candidate, 'wx', 0o600);
    temporaryFile = candidate;
    try {
      await handle.writeFile(contents, 'utf8');
    } finally {
      await handle.close();
    }
    await retryTransientFs(() => rename(temporaryFile, file));
    temporaryFile = undefined;
    return { ok: true };
  } catch {
    return { ok: false, reason: '정책 파일을 저장할 수 없어요' };
  } finally {
    if (temporaryFile) await unlink(temporaryFile).catch(() => {});
  }
}

export async function savePolicy(file, change) {
  if (typeof file !== 'string' || !file) return { ok: false, reason: '정책 파일 경로가 올바르지 않아요' };
  const path = absolutePath(file);
  const key = process.platform === 'win32' ? path.toLowerCase() : path;
  const previous = pendingSaves.get(key) ?? Promise.resolve();
  const pending = previous.then(() => persistChange(path, change));
  pendingSaves.set(key, pending);
  try {
    return await pending;
  } finally {
    if (pendingSaves.get(key) === pending) pendingSaves.delete(key);
  }
}

function select(field, task, override, user, fallback) {
  const values = [
    ['task', own(task, field)],
    ['taskOverride', own(override, field)],
    ['user', own(user, field)],
  ];
  for (const [source, value] of values) {
    if (value !== undefined && value !== null) return { value, source };
  }
  return { value: fallback, source: 'app' };
}

export function resolve({ agent, workType, taskKey, task, policy, catalog = CATALOG }) {
  const override = taskKey === undefined ? undefined : own(policy?.taskOverrides, taskKey);
  let user = own(policy?.agents, agent);
  if (agent === 'claude' && workType !== undefined) {
    const header = policy?.headerClaude;
    user = { ...user, effort: header?.mode === 'auto'
      ? own(header.byWorkType, workType) ?? own(DEFAULT_BY_WORK_TYPE, workType) ?? APP_DEFAULTS.effort
      : header?.fixedEffort ?? own(user, 'effort') };
  }
  const selectedModel = select('model', task, override, user, 'cli');
  const model = selectedModel.value === 'cli' ? DEFAULT_MODELS[agent] : selectedModel.value;
  const modelSource = selectedModel.value === 'cli' ? 'app' : selectedModel.source;
  const { value: effort, source: effortSource } = select('effort', task, override, user, APP_DEFAULTS.effort);

  const modelValidation = validateModelId(agent, model);
  const modelArg = modelValidation.ok && model !== 'cli' ? model : null;
  let effortArg = null;
  let fallbackReason = modelValidation.reason;
  if (modelValidation.ok && effort !== 'cli') {
    const supported = catalogEfforts(catalog, agent, model);
    if (supported === null) {
      fallbackReason = '이 모델의 effort 지원을 확인하지 못했어요';
    } else if (!EFFORTS.includes(effort)) {
      fallbackReason = 'effort 값이 올바르지 않아요';
    } else if (!supported.includes(effort)) {
      fallbackReason = `이 모델은 ${effort}를 지원하지 않아요`;
    } else {
      effortArg = effort;
    }
  }
  return { model, effort, modelArg, effortArg, source: { model: modelSource, effort: effortSource }, fallbackReason };
}

export function toArgs(agent, { modelArg, effortArg }) {
  if (!AGENTS.includes(agent)) throw new Error('에이전트가 올바르지 않아요');
  const args = [];
  if (modelArg !== null) {
    if (modelArg === 'cli' || !validateModelId(agent, modelArg).ok) throw new Error(invalidModelReason);
    args.push(agent === 'codex' ? '-m' : '--model', modelArg);
  }
  if (effortArg !== null) {
    if (!EFFORTS.includes(effortArg)) throw new Error('effort 값이 올바르지 않아요');
    if (agent === 'codex') args.push('-c', `model_reasoning_effort=${effortArg}`);
    else args.push('--effort', effortArg);
  }
  return args;
}
