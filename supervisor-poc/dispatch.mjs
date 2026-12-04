// Claude ↔ Supervisor 연결 (A1). Claude가 과제 명세를 넘기면 검증 → 과제 폴더 생성 → supervisor.mjs 실행 → 짧은 요약을 돌려준다.
//   node dispatch.mjs check  <spec.json>           명세 검증만
//   node dispatch.mjs new    <spec.json>           검증 + <spec.name>/task.json 생성 + 실행
//   node dispatch.mjs ask <slug> --title "제목" --files <path,...> 직접 작업의 앱 승인 요청 기록
//   node dispatch.mjs choose <slug> --question "질문" --options "안1|안2" 앱 선택 질문 기록
//   node dispatch.mjs choice <slug> 앱 서명 선택 확인, QA 생략 선택 시 원 과제를 리뷰 대기로 전환
//   node dispatch.mjs rework <과제폴더> <feedback>  Claude 리뷰 반려 → 같은 Codex 스레드 재작업
//   node dispatch.mjs verify <과제폴더>             AGY 1차 검증만 다시
//   node dispatch.mjs cancel-delegation <폴더> [--to verify] 위임 취소 또는 AGY 재검증으로 전환
//   node dispatch.mjs status <과제폴더>             마지막 요약과 줄 상태 출력
//   node dispatch.mjs files <과제폴더>              변경 기록 목록만 출력(읽기 전용)
//   node dispatch.mjs review <과제폴더> --critical N --important N 리뷰 숫자 기록(상태 변경 없음)
//   node dispatch.mjs close <과제폴더> --reason "사유" 과제 색인에 닫힘 기록
//   node dispatch.mjs approve <과제폴더> [--backfill | --auto --review critical=0,important=0] 앱 서명 확인 후 승인 기록(auto는 기존 장치)
//   node dispatch.mjs finish <과제폴더> [--commit <hash>] 완료 요약과 기록 초안 작성, QA 실패 시 선택 팝업 생성
//   node dispatch.mjs tidy                       최근 과제와 잠금 정리 목록 작성(상태 변경 없음)
//   node dispatch.mjs parallel-stats [--since <ISO 날짜>] [--json] 병렬 재검사 통계(읽기 전용, summary 수정 시각 기준)
// 과제 실행 결과는 tasks.jsonl(과제 색인)에 한 줄씩 남는다. 본문·프롬프트는 기록하지 않는다.
// checks[]: name + npm/node/args, 선택 timeoutSec(기본 600)·idleSec(기본 180)는 유한한 양수(초).
import {execFile, spawn} from 'node:child_process';
import fs from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import http from 'node:http';
import {promisify} from 'node:util';
import {SECURITY_FILES, delegatedRequest, gitOutput, normPath, overlaps, pickNext, pidAlive, readQueue, readSlotLimit,
  reconcile, registeredWorktree, startConflict, withQueue} from './queue.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, path.basename(here) === 'next' ? '../..' : '..');
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const [, , cmd, a, b] = process.argv;
const modelSettingsUrl = pathToFileURL(path.join(root, 'shared/model-settings.mjs')).href;
const {EFFORTS, validateModelId} = !isMain || ['check', 'new', 'enqueue', 'run-next'].includes(cmd)
  ? await import(modelSettingsUrl).catch(e => {
    if (isMain && e.code === 'ERR_MODULE_NOT_FOUND' && e.url === modelSettingsUrl) {
      console.error('Supervisor 미설치: shared/model-settings.mjs 없음');
      process.exit(2);
    }
    throw e;
  })
  : {};
const INDEX = path.join(here, 'tasks.jsonl');
const supervisorDir = path.join(root, 'supervisor-poc');
const FORBIDDEN = ['supervisor-poc', 'research', 'data', 'node_modules', 'release', 'dist', '.git'];
const KEYS = new Set(['name', 'id', 'title', 'agent', 'prompt', 'owns', 'checks', 'verify', 'timeouts', 'model', 'effort', 'allowSupervisorEdit', 'worktree']);
const VKEYS = new Set(['brief', 'script', 'report', 'refs', 'run', 'timeoutSec', 'model', 'effort']);

const norm = p => p.replaceAll('\\', '/');
const changedPath = p => path.posix.normalize(norm(p).replace(/ \(삭제\)$/, ''));
const hasHashes = s => s?.fileHashes !== null && typeof s?.fileHashes === 'object' && !Array.isArray(s.fileHashes);
const execFileAsync = promisify(execFile);
export {SECURITY_FILES};

export function taskRisk(task) {
  return typeof task?.prompt === 'string' ? /^RISK:\s*(low|mid|high)\b/.exec(task.prompt.split(/\r?\n/)[0])?.[1] ?? null : null;
}

export function hashMismatches(fileHashes, projectRoot) {
  return Object.entries(fileHashes).filter(([file, expected]) => {
    const n = norm(file);
    if (!n || path.posix.isAbsolute(n) || /^[A-Za-z]:/.test(n) || n.split('/').includes('..')) return true;
    const target = path.resolve(projectRoot, n);
    try {
      // Resolve links before reading bytes so a project link cannot expose an outside file.
      const rel = path.relative(fs.realpathSync(projectRoot), fs.realpathSync(target));
      if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) return true;
      return createHash('sha256').update(fs.readFileSync(target)).digest('hex') !== expected;
    } catch (e) {
      return !(['ENOENT', 'ENOTDIR'].includes(e.code) && expected === null);
    }
  }).map(([file]) => file);
}

export function hashDigestOf(fileHashes) {
  if (!fileHashes || typeof fileHashes !== 'object' || Array.isArray(fileHashes)
    || Object.values(fileHashes).some(v => v !== null && (typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v)))) return null;
  return createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.keys(fileHashes).sort().map(k => [k, fileHashes[k]])))).digest('hex');
}

export function readAppEndpoint(projectRoot) {
  try {
    const file = path.join(projectRoot, 'data/app-endpoint.json');
    if (fs.statSync(file).size > 1024) return null;
    const data = fs.readFileSync(file);
    if (data.length > 1024) return null;
    const endpoint = JSON.parse(data.toString('utf8'));
    return Number.isInteger(endpoint?.port) && endpoint.port >= 1 && endpoint.port <= 65535
      && typeof endpoint.launch === 'string' && /^[a-f0-9]{32}$/i.test(endpoint.launch) ? {port: endpoint.port, launch: endpoint.launch} : null;
  } catch { return null; }
}

export function verifyUserApproval(endpoint, input) {
  return verifyAppRecord(endpoint, '/api/supervisor/user-approval/verify', {task: input.task, dir: input.dir, hashDigest: input.hashDigest});
}

function verifyAppRecord(endpoint, route, input) {
  return new Promise((resolve, reject) => {
    const req = http.request({hostname: '127.0.0.1', port: endpoint.port, path: route,
      method: 'POST', headers: {'Content-Type': 'application/json'}}, res => {
      if (res.statusCode !== 200) { req.destroy(new Error('HTTP status')); res.destroy(); return; }
      const chunks = []; let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 4096) { req.destroy(new Error('Response too large')); res.destroy(); }
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(e); }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('Timeout')), 5000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(JSON.stringify(input));
  });
}

export function userApprovalErrors(result, indexEntries, task) {
  if (result?.ok === false && typeof result.reason === 'string') return [`앱 서명 승인 없음(${result.reason}) — 앱 팝업에서 #${task} 승인을 눌러 주세요(또는 앱 채팅에 승인)`];
  if (result?.ok !== true) return ['앱 확인 실패'];
  if (typeof result.nonce !== 'string' || !/^[a-f0-9]{32}$/i.test(result.nonce)
    || indexEntries.some(e => e?.userApproval?.nonce === result.nonce)) return ['승인 기록 재사용'];
  return [];
}
function relErr(p, what, allowSupervisorEdit = false) {
  if (typeof p !== 'string' || !p) return `${what}: 빈 경로`;
  if (path.isAbsolute(p) || /^[A-Za-z]:/.test(p)) return `${what}: 절대 경로 금지 (${p})`;
  const n = norm(path.normalize(p));
  if (n.startsWith('..')) return `${what}: 프로젝트 밖 경로 (${p})`;
  const next = allowSupervisorEdit === true && (n === 'supervisor-poc/next' || n.startsWith('supervisor-poc/next/'));
  const first = n.split('/')[0].toLowerCase().replace(/[. ]+$/, '');
  if (FORBIDDEN.includes(first) && !next) return `${what}: 수정 금지 영역 (${p})`;
  return null;
}
function usedIds(base = here) {
  const ids = new Map();
  for (const d of fs.readdirSync(base, {withFileTypes: true})) {
    const f = path.join(base, d.name, 'task.json');
    if (d.isDirectory() && fs.existsSync(f)) try { ids.set(JSON.parse(fs.readFileSync(f, 'utf8')).id, d.name); } catch {}
  }
  return ids;
}
function validateModelSettings(settings, provider, prefix, errors) {
  if (settings?.model !== undefined && !validateModelId(provider, settings.model).ok) {
    errors.push(`${prefix}model: 모델 ID 형식 오류`);
  }
  if (settings?.effort !== undefined && settings.effort !== 'cli' && !EFFORTS.includes(settings.effort)) {
    errors.push(`${prefix}effort: ${[...EFFORTS, 'cli'].join('/')}`);
  }
}

export function validate(s) {
  const e = [];
  if (!s || typeof s !== 'object') return ['명세가 객체가 아님'];
  for (const k of Object.keys(s)) if (!KEYS.has(k)) e.push(`알 수 없는 필드: ${k}`);
  if (Object.hasOwn(s, 'allowSupervisorEdit') && typeof s.allowSupervisorEdit !== 'boolean') e.push('allowSupervisorEdit: boolean 필수');
  if (Object.hasOwn(s, 'worktree') && typeof s.worktree !== 'boolean') e.push('worktree: boolean 필수');
  if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(s.name || '')) e.push('name: 영문 소문자·숫자·- 2~41자 (과제 폴더 이름)');
  else if (fs.existsSync(path.join(here, s.name))) e.push(`name: 폴더 ${s.name}가 이미 있음`);
  if (!Number.isInteger(s.id) || s.id < 1) e.push('id: 양의 정수');
  else { const u = usedIds().get(s.id); if (u) e.push(`id ${s.id}: ${u}에서 이미 사용`); }
  if (typeof s.title !== 'string' || !s.title.trim()) e.push('title: 필수');
  if (typeof s.prompt !== 'string' || s.prompt.length < 20) e.push('prompt: 필수(20자 이상)');
  if (typeof s.prompt !== 'string' || !/^RISK:\s*(low|mid|high)\b\s*—\s*\S/.test(s.prompt.split(/\r?\n/)[0])) e.push('prompt: 첫 줄에 RISK: low|mid|high — 이유 필수');
  const agent = s.agent ?? 'codex';
  if (!['codex', 'agy'].includes(agent)) e.push('agent: codex 또는 agy');
  validateModelSettings(s, agent === 'agy' ? 'antigravity' : 'codex', '', e);
  if (!Array.isArray(s.owns) || !s.owns.length) e.push('owns: 담당 파일 목록 필수');
  else for (const o of s.owns) { const r = relErr(o, 'owns', s.allowSupervisorEdit); if (r) e.push(r); }
  if (!Array.isArray(s.checks)) e.push('checks: 배열 필수(없으면 [])');
  else s.checks.forEach((c, i) => {
    if (!c || typeof c.name !== 'string') e.push(`checks[${i}].name 필수`);
    const kinds = ['npm', 'node', 'args'].filter(k => Array.isArray(c?.[k]));
    if (kinds.length !== 1) e.push(`checks[${i}]: npm / node / args 중 하나만 배열로`);
    for (const k of ['timeoutSec', 'idleSec']) {
      if (c && Object.hasOwn(c, k) && (!Number.isFinite(c[k]) || c[k] <= 0)) e.push(`checks[${i}].${k}: 양수`);
    }
  });
  if (agent === 'codex' && Array.isArray(s.checks) && !s.checks.some(c => c.countTests)) e.push('checks: Codex 과제는 테스트 개수 비교용 countTests 검사가 하나 필요');
  if (s.verify !== undefined) {
    const v = s.verify;
    validateModelSettings(v, 'antigravity', 'verify.', e);
    if (agent === 'agy') e.push('verify: AGY 단독 과제에는 쓰지 않음');
    for (const k of Object.keys(v || {})) if (!VKEYS.has(k)) e.push(`verify: 알 수 없는 필드 ${k}`);
    if (typeof v?.brief !== 'string' || v.brief.length < 20) e.push('verify.brief: 필수(20자 이상)');
    if (!/^scripts\/verify-[\w-]+\.ts$/.test(v?.script || '')) e.push('verify.script: scripts/verify-*.ts 형식');
    if (!/^artifacts\/qa-[\w-]+\.json$/.test(v?.report || '')) e.push('verify.report: artifacts/qa-*.json 형식');
    if (s.id && v?.report && !v.report.startsWith(`artifacts/qa-${s.id}-`)) e.push(`verify.report: artifacts/qa-${s.id}-로 시작해야 함(증거 파일 수집 기준)`);
    if (Array.isArray(s.owns) && s.owns.includes(v?.script)) e.push('verify.script는 owns(Codex 담당)에 넣지 않음 — AGY 담당');
    for (const r of v?.refs || []) if (!fs.existsSync(path.join(root, r))) e.push(`verify.refs: 없는 파일 ${r}`);
  }
  if (s.timeouts && Object.keys(s.timeouts).some(k => !['codexSec', 'agySec'].includes(k) || !(s.timeouts[k] > 0))) e.push('timeouts: codexSec/agySec 양수');
  return e;
}

function index(entry, dir, file = INDEX) {
  const task = JSON.parse(fs.readFileSync(path.join(dir, 'task.json'), 'utf8'));
  fs.appendFileSync(file, JSON.stringify({at: new Date().toISOString(), ...entry, ...(task.allowSupervisorEdit === true ? {exception: 'supervisor-edit'} : {})}) + '\n');
}

function readIndex(file = INDEX) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

function nextTaskId(state, base = here, minimum = 0) {
  const ids = [...readIndex(path.join(base, 'tasks.jsonl')).map(entry => entry?.task), ...usedIds(base).keys(),
    ...[...state.items, ...state.running, ...state.interrupted].map(item => item.id), ...state.done, ...state.failed,
    ...state.blocked.map(entry => entry.task)];
  const id = ids.reduce((max, id) => typeof id === 'number' && id > max ? id : max, minimum) + 1;
  if (!Number.isSafeInteger(id) || id < 1) throw Error('과제 번호 범위 오류');
  return id;
}

function choiceDir(slug, base = fs.realpathSync(here)) {
  if (typeof slug !== 'string' || /^[a-z0-9][a-z0-9-]{0,63}$/.exec(slug)?.[0] !== slug) throw Error('slug: 영문 소문자·숫자·- 1~64자');
  return path.join(base, slug);
}

function validQuestion(question, options) {
  return typeof question === 'string' && !!question.trim() && question.length <= 500 && Array.isArray(options)
    && options.length >= 2 && options.length <= 5
    && options.every(option => typeof option === 'string' && !!option.trim() && option.length <= 200);
}

function cancelDelegation(slug, flags) {
  if (flags.length !== 0 && (flags.length !== 2 || flags[0] !== '--to' || flags[1] !== 'verify')) {
    throw Error('cancel-delegation <폴더> [--to verify]');
  }
  const dir = choiceDir(slug), toVerify = flags.length > 0;
  const result = withQueue(here, state => {
    const blocks = state.blocked.filter(entry => entry.dir === slug && entry.reason === 'QA_DELEGATED');
    if (!blocks.length) throw Error('해당 폴더의 QA_DELEGATED 블록 없음');
    const task = blocks[0].task;
    const locks = path.join(supervisorDir, 'locks');
    for (const file of fs.existsSync(locks) ? fs.readdirSync(locks, {withFileTypes: true}) : []) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      let lock;
      try { lock = JSON.parse(readText(path.join(locks, file.name))); }
      catch { continue; }
      if (lock?.task === task) throw Error(`#${task} 잠금 있음: 실행 중`);
    }
    const delegated = item => item.dir === slug && item.delegate === true;
    if ([...state.items, ...state.running, ...state.interrupted].some(item => delegated(item) && item.status === 'running')) {
      throw Error('해당 폴더에 running 위임 항목 있음');
    }
    if (toVerify && blocks.some(entry => entry.kind !== 'rework')) throw Error('--to verify: rework 블록만 전환 가능');
    const verifyItems = state.items.filter(item => delegated(item) && item.kind === 'verify');
    if (toVerify && !verifyItems.length) throw Error('--to verify: 기존 verify 위임 항목 없음');
    if (!fs.statSync(dir).isDirectory()) throw Error('과제 폴더 없음');
    const run = path.join(dir, 'run');
    fs.mkdirSync(run, {recursive: true});
    const before = fs.readFileSync(path.join(here, 'queue.json'));
    let backup;
    for (let number = 1; ; number++) {
      backup = path.join(run, `queue-before-cancel${number === 1 ? '' : '-' + number}.json`);
      try { fs.writeFileSync(backup, before, {flag: 'wx'}); break; }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    const count = state.items.length;
    state.items = state.items.filter(item => !delegated(item) || (toVerify
      ? item.kind !== 'rework' || item.status !== 'queued'
      : !['queued', 'delegated'].includes(item.status)));
    let changed = 0;
    if (toVerify) {
      for (const item of verifyItems) {
        if (item.status !== 'queued') { item.status = 'queued'; changed++; }
      }
      for (const entry of blocks) entry.kind = 'verify';
    } else {
      state.blocked = state.blocked.filter(entry => entry.dir !== slug || entry.reason !== 'QA_DELEGATED');
    }
    return {task, removed: count - state.items.length, changed, backup};
  });
  console.log(`#${result.task} 위임 취소(${toVerify ? 'verify로 전환' : '완전'}) · 제거 ${result.removed} · 변경 ${result.changed} · 백업 ${norm(path.relative(root, result.backup))}`);
  if (toVerify) console.log('다음 실행: dispatch run-next agy');
}

function removeBlocks(state, task) {
  state.blocked = state.blocked.filter(entry => entry.task !== task);
}

function assertAvailableDir(state, dir) {
  const slug = path.basename(dir);
  if (fs.existsSync(dir) || [...state.items, ...state.running].some(item => item.dir === slug)) throw Error('과제 폴더가 이미 있음');
}

function writeChoiceQuestion(slug, flags) {
  const values = {};
  for (let i = 0; i < flags.length; i += 2) {
    const [key, value] = flags.slice(i, i + 2);
    if (!['--question', '--options'].includes(key) || Object.hasOwn(values, key) || value === undefined) throw Error('choose 옵션 오류');
    values[key] = value;
  }
  const title = values['--question'], options = values['--options']?.split('|');
  const {id} = recordChoiceQuestion(slug, title, options);
  console.log(`과제 #${id} 선택 질문 기록 — 앱 팝업에서 선택 후 dispatch choice ${slug}`);
}

function misplacedQaQuestion(staged, slug, qa) {
  let question;
  try { question = readChoiceQuestion(path.join(staged, slug)); }
  catch { return null; }
  if (question.qaFor !== qa.qaFor || question.qaForTask !== qa.qaForTask) return null;
  const taskFile = path.join(staged, qa.qaFor, 'task.json');
  try {
    if (fs.realpathSync(taskFile) === taskFile && JSON.parse(fs.readFileSync(taskFile, 'utf8')).id === qa.qaForTask) return null;
  } catch {}
  return question.task;
}

function recordChoiceQuestion(slug, title, options, origin) {
  const base = origin ? path.dirname(origin.dir) : fs.realpathSync(here);
  const dir = choiceDir(slug, base), indexFile = path.join(base, 'tasks.jsonl');
  const qa = origin && {qaFor: path.basename(origin.dir), qaForTask: origin.task.id};
  if (!validQuestion(title, options)) throw Error('질문 1~500자, 선택지 2~5개 및 각각 1~200자 필수');
  return withQueue(base, state => {
    const status = 'CHOICE_PENDING', kind = 'choice';
    let id, asked = false;
    if (qa && fs.existsSync(dir)) {
      const current = readChoiceQuestion(dir);
      if (current.qaFor !== qa.qaFor || current.qaForTask !== qa.qaForTask) throw Error('QA 원 과제 연결 오류');
      id = current.task;
      const history = readIndex(indexFile).filter(entry => entry?.dir === slug && entry.task === id);
      if (current.summary.status !== status || history.some(entry => ['choice-answered', 'closed'].includes(entry.action))) {
        return {id, pending: false};
      }
      asked = history.some(entry => entry.action === 'choice-asked' && entry.status === status);
    } else {
      assertAvailableDir(state, dir);
      if (qa && base === fs.realpathSync(supervisorDir)) {
        const legacyId = misplacedQaQuestion(path.join(base, 'next'), slug, qa);
        if (legacyId !== null) return {id: legacyId, pending: false};
      }
      id = nextTaskId(state, base, qa?.qaForTask);
      // Publish the complete question before writing the index and queue entries that a retry can repair.
      const staging = fs.mkdtempSync(path.join(base, '.choice-'));
      try {
        fs.writeFileSync(path.join(staging, 'task.json'), JSON.stringify({id, kind, agent: 'claude', title, options, ...qa}, null, 2) + '\n');
        fs.mkdirSync(path.join(staging, 'run'));
        fs.writeFileSync(path.join(staging, 'run/summary.json'), JSON.stringify({task: id, status, kind}, null, 2) + '\n');
        fs.renameSync(staging, dir);
      } finally { fs.rmSync(staging, {recursive: true, force: true}); }
    }
    if (!asked) index({task: id, dir: slug, action: 'choice-asked', status, kind}, dir, indexFile);
    if (qa && !state.blocked.some(entry => entry.task === id)) state.blocked.push({task: id,
      owns: (origin.task.owns ?? []).map(normPath), reason: status, evidence: `QA 원 과제 #${qa.qaForTask}`});
    return {id, pending: true};
  });
}

function readChoiceQuestion(dir) {
  const specFile = path.join(dir, 'task.json'), summaryFile = path.join(dir, 'run', 'summary.json');
  if ([specFile, summaryFile].some(file => fs.realpathSync(file) !== file)) throw Error('선택 질문 경로 오류');
  const {id: task, kind, agent, title: question, options, qaFor, qaForTask} = JSON.parse(fs.readFileSync(specFile, 'utf8'));
  const summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
  if (kind !== 'choice' || agent !== 'claude' || !Number.isSafeInteger(task) || task < 1 || !validQuestion(question, options)
    || summary?.kind !== kind || summary.task !== task) throw Error('선택 질문 기록 오류');
  const optionsDigest = createHash('sha256').update(JSON.stringify({options, question})).digest('hex');
  return {task, options, optionsDigest, summary, summaryFile, qaFor, qaForTask};
}

function saveChoiceAnswer(current, recordAnswer = () => {}) {
  const temporary = current.summaryFile + '.choice-' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify({...current.summary, status: 'CHOICE_ANSWERED'}, null, 2) + '\n', {flag: 'wx'});
  try {
    recordAnswer();
    fs.renameSync(temporary, current.summaryFile);
  } finally { fs.rmSync(temporary, {force: true}); }
}

async function readChoiceAnswer(slug) {
  const dir = choiceDir(slug);
  const current = readChoiceQuestion(dir), {task, optionsDigest, summary} = current;
  const pending = summary.status === 'CHOICE_PENDING';
  const answered = summary.status === 'CHOICE_ANSWERED';
  if (answered && current.qaFor === undefined) throw Error('선택 기록 재사용');
  if (!pending && !answered) throw Error('대기 중인 선택 질문이 아님');
  const entries = readIndex();
  const latest = entries.findLast(entry => entry?.dir === slug && entry.task === task && entry.status);
  if (latest?.action === 'choice-answered') {
    // The index owns the nonce even if the summary replace failed.
    const recoverSkip = current.qaFor !== undefined && latest.choice === 2;
    if (pending || current.qaFor !== undefined) {
      withQueue(here, state => {
        const question = readChoiceQuestion(dir);
        if (question.summary.status === 'CHOICE_PENDING') saveChoiceAnswer(question);
        if (recoverSkip) recordQaSkip(state, question, qaSkip(qaChoiceOrigin(question), question, readIndex(), true));
        removeBlocks(state, task);
      });
    }
    throw Error('선택 기록 재사용');
  }
  if (answered) throw Error('선택 기록 재사용');
  if (latest?.action !== 'choice-asked' || latest.status !== 'CHOICE_PENDING') throw Error('선택 질문 색인 오류');
  const endpoint = readAppEndpoint(root);
  if (!endpoint) throw Error('앱이 실행 중이 아님 — 앱을 켜고 팝업에서 선택');
  const result = await verifyAppRecord(endpoint, '/api/supervisor/user-choice/verify', {task, dir: slug, optionsDigest}).catch(error => {
    if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].includes(error.code)) {
      throw Error('앱 접속 실패 — 앱이 꺼졌거나 재시작 중, 앱을 켜고 다시 확인');
    }
    throw error;
  });
  if (result?.ok === false && result.reason === 'NOT_FOUND') {
    const messages = new Map([
      ['OTHER_LAUNCH', '아직 선택 없음 — 앱 재시작으로 이전 선택 무효, 팝업에서 다시 선택'],
      ['NO_CANDIDATE', '아직 선택 없음 — 앱 대기 질문과 불일치(질문 기록·팝업 확인)'],
      ['NO_PROJECT', '아직 선택 없음 — 앱에 열린 프로젝트 없음'],
      ['INVALID_RECORD', '아직 선택 없음 — 앱 선택 기록 무효, 팝업에서 다시 선택'],
    ]);
    console.log(messages.get(result.detail) ?? '아직 선택 없음');
    process.exitCode = 3;
    return;
  }
  if (result?.ok !== true || !Number.isSafeInteger(result.choice) || result.choice < 1
    || typeof result.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(result.nonce)) throw Error('앱 선택 확인 실패');
  const {choice, nonce} = result;
  const {label, next} = withQueue(here, state => {
    const entries = readIndex();
    if (entries.some(entry => entry?.action === 'choice-answered' && (entry.nonce === nonce || entry.dir === slug))) throw Error('선택 기록 재사용');
    const question = readChoiceQuestion(dir);
    const latest = entries.findLast(entry => entry?.dir === slug && entry.task === task && entry.status);
    if (question.task !== task || question.optionsDigest !== optionsDigest || question.summary.status !== 'CHOICE_PENDING'
      || question.qaFor !== current.qaFor || question.qaForTask !== current.qaForTask
      || latest?.action !== 'choice-asked' || latest.status !== 'CHOICE_PENDING') throw Error('선택 질문 기록이 바뀜');
    if (choice > question.options.length) throw Error('앱 선택 확인 실패');
    const origin = question.qaFor === undefined ? null : qaChoiceOrigin(question);
    const skip = origin && choice === 2 ? qaSkip(origin, question, entries) : null;
    saveChoiceAnswer(question, () => index({task, dir: slug, action: 'choice-answered', status: 'CHOICE_ANSWERED', choice, nonce}, dir));
    if (skip) recordQaSkip(state, question, skip);
    removeBlocks(state, task);
    const folder = origin && norm(path.relative(here, origin));
    const next = !folder ? null : choice === 1 ? `dispatch verify ${folder}`
      : choice === 3 ? `dispatch close ${folder} --reason "QA 보류(선택 #${task})"` : null;
    return {label: question.options[choice - 1], next};
  });
  console.log(next ?? `선택: ${choice} — ${label}`);
}

function qaChoiceOrigin({qaFor, qaForTask}) {
  const dir = choiceDir(qaFor), taskFile = path.join(dir, 'task.json');
  if (!Number.isSafeInteger(qaForTask) || qaForTask < 1 || fs.realpathSync(taskFile) !== taskFile
    || JSON.parse(fs.readFileSync(taskFile, 'utf8')).id !== qaForTask) throw Error('QA 원 과제 연결 오류');
  return dir;
}

function qaSkip(dir, {qaFor, qaForTask, task: choiceTask}, entries, recovering = false) {
  if (recovering && entries.some(entry => entry?.action === 'qa-skipped' && entry.choiceTask === choiceTask
    && entry.dir === qaFor && entry.task === qaForTask)) return;
  const taskFile = path.join(dir, 'task.json'), summaryFile = path.join(dir, 'run', 'summary.json');
  if ([taskFile, summaryFile].some(file => fs.realpathSync(file) !== file)) throw Error('QA 원 과제 경로 오류');
  const task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  const summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
  const alreadySkipped = recovering && summary?.status === 'REVIEW_PENDING' && summary.qaSkipped?.choiceTask === choiceTask;
  if (task?.id !== qaForTask || summary?.task !== qaForTask || summary.qaFailure !== true
    || (summary.status !== 'NEEDS_USER' && !alreadySkipped)) throw Error('원 과제가 QA 실패로 사용자 결정 대기 중이 아님');
  return () => {
    const status = 'REVIEW_PENDING';
    if (!alreadySkipped) {
      const why = `QA 생략(사용자 선택 #${choiceTask}) · 사용자 화면 확인 필요 · 다음: Claude diff 리뷰`;
      writeReport(summaryFile, JSON.stringify({...summary, status, why, qaSkipped: {choiceTask}}, null, 2));
    }
    index({task: qaForTask, dir: qaFor, action: 'qa-skipped', status, choiceTask}, dir);
  };
}

function recordQaSkip(state, {qaForTask}, write) {
  write?.();
  state.blocked = state.blocked.filter(entry =>
    entry.task !== qaForTask || entry.reason !== 'NEEDS_USER' || typeof entry.evidence !== 'string');
  state.failed = state.failed.filter(id => id !== qaForTask);
  if (!state.done.includes(qaForTask)) state.done.push(qaForTask);
  const item = state.items.find(entry => entry.id === qaForTask);
  if (item) item.status = 'done';
}

// indexEntries must contain only entries for this task directory.
export function excludedAutoTask(task, indexEntries = []) {
  return indexEntries.some(e => e.bootstrap === true || (Object.hasOwn(e, 'exception') && e.exception !== 'supervisor-edit'));
}

export function validReview(review) {
  return review !== null && typeof review === 'object' && !Array.isArray(review)
    && Number.isSafeInteger(review.critical) && review.critical >= 0
    && Number.isSafeInteger(review.important) && review.important >= 0;
}

export function autoApproveErrors({task, summary, setting, review, indexEntries = [], hashErrors = [], risk = taskRisk(task)}) {
  const errors = [];
  if (task?.kind === 'direct') errors.push('직접 작업은 사용자 승인만');
  if (setting?.enabled !== true) errors.push('자동 승인 꺼짐');
  if (!(summary?.status === 'REVIEW_PENDING' || (summary?.status === 'VERIFY_PENDING' && !task?.verify))) errors.push('승인 가능한 상태 아님');
  if (!Array.isArray(summary?.checks) || summary.checks.some(c => c?.pass !== true)) errors.push('Supervisor 검사 PASS 아님');
  if (Array.isArray(summary?.checks) && !summary.checks.length && task?.agent !== 'agy') errors.push('Supervisor 검사 없음');
  if (task?.verify && summary?.qa?.verdict !== 'PASS') errors.push('AGY 1차 검증 PASS 아님');
  if (summary?.qaSkipped) errors.push('QA 생략(사용자 확인 필요)');
  if (!validReview(review) || review.critical !== 0 || review.important !== 0) errors.push('리뷰 Critical0/Important0 아님');
  if (excludedAutoTask(task, indexEntries)) errors.push('제외 대상 과제');
  if (!hasHashes(summary)) errors.push('검증본 해시 없음');
  if (hashErrors.length) errors.push('검증 후 파일 변경: ' + hashErrors.join(', '));
  const security = (summary?.changedFiles || []).filter(f => {
    const n = changedPath(f).toLowerCase();
    return SECURITY_FILES.some(p => p.endsWith('/') ? n.startsWith(p) : n === p);
  }).map(norm);
  if (security.length) errors.push('보안 핵심 파일 변경: ' + security.join(', '));
  if (task?.allowSupervisorEdit === true) {
    const live = (summary?.changedFiles || []).map(changedPath).filter(file => {
      const n = file.toLowerCase();
      return n.startsWith('supervisor-poc/') && !n.startsWith('supervisor-poc/next/');
    });
    if (live.length) errors.push('운영 Supervisor 파일 변경: ' + live.join(', '));
  }
  if (risk === 'high') errors.push('위험도 high');
  if (risk === null) errors.push('위험도 표시 없음');
  return errors;
}

function approvalFlags(flags) {
  let auto = false, backfill = false, review;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '--auto' && !auto) auto = true;
    else if (flags[i] === '--backfill' && !backfill) backfill = true;
    else if (flags[i] === '--review' && review === undefined) {
      const value = flags[++i] || '';
      const match = /^critical=([0-9]+),important=([0-9]+)$/.exec(value);
      if (!match || match[0] !== value) throw new Error('--review 형식: critical=<정수>,important=<정수>');
      review = {critical: Number(match[1]), important: Number(match[2])};
      if (!validReview(review)) throw new Error('--review: 0 이상의 안전한 정수 필수');
    } else throw new Error(`알 수 없거나 중복된 승인 옵션: ${flags[i]}`);
  }
  if (auto && backfill) throw new Error('--auto와 --backfill 동시 사용 불가');
  if (auto && !review) throw new Error('--auto는 --review 필수');
  if (!auto && review) throw new Error('--review는 --auto에서만 사용');
  return {auto, backfill, review};
}

function autoSetting() {
  try {
    const file = path.join(root, 'data', 'auto-approve.json');
    if (fs.statSync(file).size > 4096) return null;
    const data = fs.readFileSync(file);
    return data.length <= 4096 ? JSON.parse(data.toString('utf8')) : null;
  } catch { return null; }
}

const runActions = ['new', 'run', 'rework', 'verify', 'recover', 'recheck'];
const secretPattern = /\b(?:(?<openai>sk-)[\w-]{8,}|(?<github>ghp_)[a-z0-9]{8,}|(?<aws>AKIA)[A-Z0-9]{16})\b|-----BEGIN\b|\b(?<key>(?:(?:api|access|auth|private)[_-]?)?(?:key|secret|token|password))["']?\s*[:=]\s*["']?(?<value>[^\s"'\x60,;{}<>]{16,})/gi;
const reportLine = value => String(value ?? '').replace(/[\x00-\x1f\x7f\u0085\u2028\u2029]/g, ' ').replace(secretPattern, '[가림]');
const readText = file => {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
};

function writeReport(file, text) {
  const dir = path.dirname(file);
  const staging = fs.mkdtempSync(path.join(dir, '.dispatch-report-'));
  const temporary = path.join(staging, 'report.md');
  try {
    fs.writeFileSync(temporary, text + '\n');
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    fs.rmdirSync(staging);
  }
}

function summarizeDiff(diff, files, candidates) {
  const stats = new Map(files.map(file => [file, {added: 0, deleted: 0}]));
  const totals = {added: 0, deleted: 0, addedTests: 0, deletedTests: 0, secrets: [], stats};
  const longestFirst = [...files].sort((a, b) => b.length - a.length);
  let file, inHunk = false;
  for (const [index, line] of diff.split(/\r?\n/).entries()) {
    if (line.startsWith('diff --git ')) {
      file = undefined;
      inHunk = false;
    } else if (line.startsWith('@@ ')) {
      inHunk = true;
    } else if (!inHunk && /^(?:---|\+\+\+) "?[ab]\//.test(line)) {
      let name = line.slice(4).split('\t', 1)[0];
      if (name.startsWith('"')) {
        // Git quotes non-ASCII path bytes with octal escapes by default.
        name = name.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\["\\]/g, escaped =>
          escaped.length === 2 ? escaped[1] : Buffer.from(escaped.slice(1).split('\\').map(byte => parseInt(byte, 8))).toString('utf8'));
      }
      const relative = path.posix.normalize(name.slice(2)).replace(/^(?:\.\.\/)+/, '');
      file = longestFirst.find(name => relative === name || relative.endsWith('/' + name)) ?? file;
    } else if (inHunk && (line[0] === '+' || line[0] === '-')) {
      const added = line[0] === '+', key = added ? 'added' : 'deleted';
      totals[key]++;
      if (file) stats.get(file)[key]++;
      const source = line.slice(1);
      if (/^\s*(?:(?:await|void)\s+)?test(?:\.(?:only|skip|todo|concurrent|each))*\s*\(/.test(source)) totals[added ? 'addedTests' : 'deletedTests']++;
      if (added && candidates.has(file)) {
        for (const match of source.matchAll(secretPattern)) {
          const {openai, github, aws, key, value} = match.groups;
          const pattern = openai || github || aws || key || 'PEM';
          const prefix = [...(value ?? match[0])].slice(0, 4).join('');
          totals.secrets.push(reportLine(`- ${file}:${index + 1} · ${pattern} · ${prefix}***`));
        }
      }
    }
  }
  return totals;
}

function commitArgument(file) {
  const value = file.startsWith('-') ? './' + file : file;
  return /^[a-zA-Z0-9_./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

function parallelStats(args) {
  let since, json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true;
    else if (args[i] === '--since' && since === undefined) {
      const date = args[++i];
      since = Date.parse(date);
      if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(date ?? '')
        || !Number.isFinite(since) || new Date(date.slice(0, 10)).toISOString().slice(0, 10) !== date.slice(0, 10)) {
        throw Error('--since: 유효한 ISO 날짜 필요');
      }
    } else throw Error('parallel-stats [--since <ISO 날짜>] [--json]');
  }
  const stats = {tasks: 0, parallelTasks: 0, retryAttempts: 0, parallelFailures: 0,
    failureRatioAll: 0, failureRatioParallel: 0, reasons: {retry: 0, timeout: 0, mutual: 0},
    waitSeconds: 0, retryTokens: 0, totalTokens: 0, tokenRatio: 0, tokenEstimate: '상한 추정', skipped: 0};
  const seen = new Set();
  const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  const array = value => Array.isArray(value) ? value : [];
  // Prefer next before filtering so an older next summary cannot resurrect its live duplicate.
  for (const base of [path.join(supervisorDir, 'next'), supervisorDir]) {
    if (!fs.existsSync(base)) continue;
    for (const entry of fs.readdirSync(base, {withFileTypes: true})) {
      if (!entry.isDirectory()) continue;
      const file = path.join(base, entry.name, 'run', 'summary.json');
      if (!fs.existsSync(file)) continue;
      let summary, modified;
      try {
        if (fs.realpathSync(file) !== file) throw Error();
        modified = fs.statSync(file).mtimeMs;
        summary = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Number.isSafeInteger(summary?.task) || summary.task < 1) throw Error();
      } catch { stats.skipped++; continue; }
      if (seen.has(summary.task)) continue;
      seen.add(summary.task);
      if (since !== undefined && modified < since) continue;
      stats.tasks++;
      const retries = array(summary.parallelCheckRetry);
      if (retries.length || array(summary.parallelExcluded).length || array(summary.parallelWarnings).length) stats.parallelTasks++;
      for (const agent of ['codex', 'agy']) {
        stats.totalTokens += number(summary.tokens?.[agent]?.input) + number(summary.tokens?.[agent]?.output);
      }
      for (const retry of retries) {
        stats.retryAttempts++;
        if (Object.hasOwn(stats.reasons, retry?.reason)) stats.reasons[retry.reason]++;
        stats.waitSeconds += number(retry?.seconds);
        if (retry?.retryPass === true) {
          stats.parallelFailures++;
          stats.retryTokens += number(retry.codexTokens) + number(retry.agyTokens);
        }
      }
    }
  }
  stats.failureRatioAll = stats.tasks ? stats.parallelFailures / stats.tasks : 0;
  stats.failureRatioParallel = stats.parallelTasks ? stats.parallelFailures / stats.parallelTasks : 0;
  stats.tokenRatio = stats.totalTokens ? stats.retryTokens / stats.totalTokens : 0;
  if (json) { console.log(JSON.stringify(stats)); return; }
  if (!stats.tasks) { console.log(`대상 과제 없음 · 건너뜀 ${stats.skipped}`); return; }
  const percent = ratio => (ratio * 100).toFixed(2) + '%';
  console.log(`대상 과제 ${stats.tasks} · 병렬 과제 ${stats.parallelTasks} · 건너뜀 ${stats.skipped}`);
  console.log(`병렬 재검사 시도 ${stats.retryAttempts} · 병렬 원인 실패 ${stats.parallelFailures} (전체 대비 ${percent(stats.failureRatioAll)}, 병렬 대비 ${percent(stats.failureRatioParallel)})`);
  console.log(`사유: retry ${stats.reasons.retry} · timeout ${stats.reasons.timeout} · mutual ${stats.reasons.mutual}`);
  console.log(`재검사 대기 합 ${stats.waitSeconds}초`);
  console.log(`토큰: 재검사 시점 누적 ${stats.retryTokens} / 대상 전체 ${stats.totalTokens} (cached 제외) · ${percent(stats.tokenRatio)} (상한 추정)`);
}

function finishReport(folder, hash = '<hash>') {
  if (!folder) throw Error('과제 폴더와 summary.json 필요');
  const liveDir = fs.realpathSync(supervisorDir), nextDir = path.join(liveDir, 'next');
  let dir, runDir, summary;
  try {
    const local = path.resolve(here, folder);
    dir = fs.realpathSync(fs.existsSync(local) ? local : path.resolve(supervisorDir, folder));
    runDir = path.join(dir, 'run');
    const summaryFile = path.join(runDir, 'summary.json');
    if (dir === nextDir || ![liveDir, nextDir].includes(path.dirname(dir)) || fs.realpathSync(summaryFile) !== summaryFile) throw Error();
    summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
    if (!Number.isSafeInteger(summary?.task) || summary.task < 1 || typeof summary.status !== 'string') throw Error();
  } catch { throw Error('과제 폴더 또는 summary.json을 읽을 수 없음'); }
  let task;
  try {
    const taskFile = path.join(dir, 'task.json');
    if (fs.realpathSync(taskFile) !== taskFile) throw Error();
    task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  } catch { throw Error('task.json을 읽을 수 없음'); }
  if (task?.id !== summary.task) throw Error('task.json과 summary.json의 과제 번호 불일치');
  const slug = path.basename(dir);
  const nearbyIndex = path.join(path.dirname(dir), 'tasks.jsonl');
  const history = readIndex(fs.existsSync(nearbyIndex) ? nearbyIndex : INDEX)
    .filter(entry => entry?.dir === slug && (entry.task == null || entry.task === summary.task));
  const review = history.slice(history.findLastIndex(entry => runActions.includes(entry.action)) + 1)
    .findLast(entry => entry.action === 'review');
  const reviewCounts = validReview(review) ? `C${review.critical}/I${review.important}` : 'C?/I?';
  const files = [...new Set((summary.changedFiles || []).map(changedPath))];
  const scopes = (task.owns || []).map(scope => changedPath(scope).replace(/\/$/, ''));
  const candidates = new Set(files.filter(file => scopes.some(scope => file === scope || file.startsWith(scope + '/'))));
  const outside = files.filter(file => !candidates.has(file));
  const diff = readText(path.join(runDir, 'review.diff'));
  const stats = summarizeDiff(diff ?? '', files, candidates);
  const checks = (summary.checks || []).map(check =>
    `${reportLine(check.name)} ${check.pass === true ? 'PASS' : 'FAIL'}${Number.isSafeInteger(check.count) ? ` (${check.count}개)` : ''}`);
  const status = summary.status;
  // PASS is the completed-checks label; Supervisor persists REVIEW_PENDING for the same stage.
  const eligibilitySummary = status === 'PASS' ? {...summary, status: 'REVIEW_PENDING'} : summary;
  const hashErrors = hasHashes(summary)
    ? hashMismatches(summary.fileHashes, task.project ? path.resolve(dir, task.project) : root) : [];
  const errors = autoApproveErrors({task, summary: eligibilitySummary, setting: autoSetting(), review, indexEntries: history, hashErrors});
  const firstPromptLine = typeof task.prompt === 'string' ? task.prompt.split(/\r?\n/, 1)[0] : '';
  if ([task.title, firstPromptLine].some(value => typeof value === 'string' && /사용자\s*승인/.test(value))) {
    errors.push('명세에 사용자 승인 표시');
  }
  const live = files.filter(file => /^supervisor-poc\/[^/]+\.mjs$/i.test(file));
  if (live.length && task.allowSupervisorEdit !== true) errors.push('운영 Supervisor 파일 변경: ' + live.join(', '));
  const audit = files.filter(file => /^(?:supervisor-poc\/(?:next\/)?(?:test\/)?(?:run-)?audit[\w.-]*\.(?:mjs|cmd|vbs)|(?:backend|tests)\/(?:[^/]+\/)*[^/]*audit[^/]*\.ts)$/i.test(file));
  if (audit.length) errors.push('감사 코드 변경: ' + audit.join(', '));
  if (history.some(entry => ['approved', 'closed'].includes(entry.action))) errors.push('이미 승인 또는 닫힘 기록 있음');
  const checkSummary = checks.join(' · ') || '검사 없음';
  const title = reportLine(task.title || slug);
  const finishFile = path.join(runDir, 'finish.md'), recordsFile = path.join(runDir, 'records-draft.md');
  const lines = [
    `#${summary.task} · ${status} · 재작업 ${summary.rework ?? 0} · ${checkSummary}`,
    `변경 ${files.length}개 · +${stats.added}/-${stats.deleted}${outside.length ? ' · owns 밖: ' + outside.join(', ') : ''}`,
    `테스트 삭제 ${stats.deletedTests}·추가 ${stats.addedTests}${stats.deletedTests ? ' — 이유 확인' : ''}`,
    `리뷰: ${review ? '기록 있음 · ' + reviewCounts : '기록 없음'}`,
    `자동 승인: ${errors.length ? '제외: ' + errors.join(' · ') : '가능'}`,
    `커밋 후보: ${[...candidates].map(commitArgument).join(' ') || '없음'}`,
    `비밀 패턴 ${stats.secrets.length}${diff === null ? ' (review.diff 없음)' : diff.includes('# (diff 60KB에서 잘림)') ? ' (review.diff 일부)' : ''}`,
    `${finishFile} · ${recordsFile}`,
  ].map(reportLine);
  const fileLines = [...stats.stats].map(([file, {added, deleted}]) =>
    reportLine(`- ${file} +${added}/-${deleted}${candidates.has(file) ? '' : ' (owns 밖)'}`));
  const secretLines = stats.secrets.length ? ['', '## 비밀 패턴 발견 위치 (review.diff)', ...stats.secrets] : [];
  writeReport(finishFile, [`# 완료 요약 #${summary.task} ${title}`, '', ...lines, '', '## 파일별 변경', ...fileLines, ...secretLines].join('\n'));
  const date = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Seoul', dateStyle: 'short'}).format(new Date());
  const agent = task.kind === 'direct' ? 'Claude 직접' : task.agent === 'agy' ? 'AGY' : 'Codex';
  const approved = history.findLast(entry => entry.action === 'approved' && entry.task === summary.task);
  const approval = approved?.auto === true ? '자동 승인' : approved?.userApproval ? '사용자 팝업 승인' : '승인 전';
  const changeReport = Object.entries(summary.codexReport ?? {}).find(([key, value]) =>
    /^(done|changed|changes|한\s*것|변경)$/i.test(key) && typeof value === 'string' && value.trim())?.[1];
  const excerpt = [...reportLine(changeReport).trim()].slice(0, 200).join('');
  const handoffSummary = [
    `변경 ${files.length}개`, `owns 밖 ${outside.length ? '있음' : '없음'}`, excerpt, approval,
    summary.rework > 0 && `재작업 ${summary.rework}회`,
    summary.qaSkipped && `QA 생략(선택 #${summary.qaSkipped.choiceTask})·사용자 화면 확인`,
  ].filter(Boolean).join(' · ');
  const firstWord = title.trim().split(/\s+/, 1)[0];
  writeReport(recordsFile, [
    '## HANDOFF', `## 과제 #${summary.task} ${title} (${date} / ${agent}, Supervisor 경유)`,
    '', `- #${summary.task} ${title}: ${handoffSummary}. 커밋 ${hash}. 되돌리기: \`git revert ${hash}\`. 리뷰: diff 확인, ${reviewCounts}.`,
    '', '## TEST_RESULTS', `## 과제 #${summary.task} (${date} / ${agent}, ${firstWord})`,
    `- #${summary.task} ${title}(커밋 ${hash}): Supervisor ${checkSummary}. ${approval}.${summary.qa?.verdict ? ` AGY ${summary.qa.verdict}.` : ''}`,
  ].map(reportLine).join('\n'));
  if (status === 'NEEDS_USER' && summary.qaFailure === true) {
    const choiceSlug = slug + '-qa';
    const question = `#${summary.task} AGY QA가 자동 재실행 한도 안에서 끝나지 않았습니다: ${reportLine(String(summary.why ?? '').slice(0, 200))}. 어떻게 할까요?`;
    const options = [
      '재검증 — AGY QA 다시 실행(dispatch verify)',
      '건너뛰고 사용자 확인 — 자동 QA 없이 사용자가 화면 확인 후 승인 팝업',
      '보류 — 과제를 닫고 대기열에 남김',
    ];
    const {id, pending} = recordChoiceQuestion(choiceSlug, question, options, {dir, task});
    if (pending) {
      const cli = path.dirname(dir) === liveDir ? 'supervisor-poc/dispatch.mjs' : 'supervisor-poc/next/dispatch.mjs';
      lines.push(`QA 실패 → 선택 팝업 #${id} ${choiceSlug} (① 재검증 ② 건너뛰고 사용자 확인 ③ 보류)`);
      lines.push(`node ${cli} choice ${choiceSlug} · node ${cli} close ${choiceSlug} --reason "QA 질문 닫기"`);
    } else {
      lines.push(`QA 질문 #${id} ${choiceSlug} 기존 기록 유지`);
    }
  }
  console.log(lines.join('\n'));
}

function tidyReport() {
  const tasks = new Map();
  for (const entry of readIndex(fs.existsSync(INDEX) ? INDEX : path.join(supervisorDir, 'tasks.jsonl'))) {
    if (!Number.isSafeInteger(entry?.task) || entry.task < 1 || typeof entry.dir !== 'string') continue;
    const history = tasks.get(entry.task) ?? [];
    history.push(entry);
    tasks.delete(entry.task);
    tasks.set(entry.task, history);
  }
  const locks = path.join(supervisorDir, 'locks');
  const lockFiles = fs.existsSync(locks) ? fs.readdirSync(locks, {withFileTypes: true}).filter(entry => !entry.isDirectory()) : [];
  const extra = [], running = [], lockedDirs = new Set();
  for (const file of lockFiles) {
    if (!file.name.endsWith('.json')) { extra.push(file.name); continue; }
    let lock;
    if (file.isFile()) {
      try { lock = JSON.parse(readText(path.join(locks, file.name))); }
      catch { /* Keep unreadable locks visible by filename. */ }
    }
    running.push(Number.isSafeInteger(lock?.task) ? `#${lock.task} ${file.name}` : file.name);
    if (typeof lock?.dir === 'string' && Number.isSafeInteger(lock.pid) && lock.pid > 0) {
      try { process.kill(lock.pid, 0); lockedDirs.add(path.basename(lock.dir)); }
      catch (e) { if (e.code === 'EPERM') lockedDirs.add(path.basename(lock.dir)); }
    }
  }
  const records = ['HANDOFF.md', 'HANDOFF_ARCHIVE.md'].flatMap(file =>
    [...(readText(path.join(root, file)) ?? '').matchAll(/#(\d+)(?:[ \t]*[~～–—-][ \t]*#(\d+))?/g)]);
  const choices = [], approvals = [], missing = [];
  for (const [task, history] of [...tasks].slice(-40)) {
    const answered = history.findLast(entry => entry.action === 'choice-answered' || entry.status === 'CHOICE_ANSWERED');
    const closed = history.some(entry => entry.action === 'closed');
    const approved = history.some(entry => entry.action === 'approved');
    const latest = history.findLast(entry => entry.status);
    if (latest?.status === 'CHOICE_PENDING' && !answered && !closed && !approved) choices.push(latest);
    const runIndex = history.findLastIndex(entry => runActions.includes(entry.action));
    const recent = history.slice(runIndex + 1);
    const review = recent.findLast(entry => entry.action === 'review');
    if (runIndex >= 0 && latest && ['VERIFY_PENDING', 'REVIEW_PENDING'].includes(latest.status) && !lockedDirs.has(latest.dir)
      && !recent.some(entry => ['approved', 'closed'].includes(entry.action)) && review?.critical === 0 && review.important === 0) approvals.push(latest);
    if ((approved || closed || answered) && !records.some(([, first, last]) => task >= Number(first) && task <= Number(last ?? first))) {
      missing.push(history.at(-1));
    }
  }
  const groups = [
    [`CHOICE_PENDING ${choices.length}개`, choices],
    [`승인 대기 ${approvals.length}개`, approvals],
    ['기록 누락', missing],
    ['승인 팝업 가림 — run/으로 옮기기', extra],
    ['실행 중 잠금', running],
  ].filter(([, items]) => items.length);
  const lines = groups.map(([label, items]) => {
    const preview = items.slice(0, 5).map(item => typeof item === 'string' ? item : '#' + item.task);
    const remaining = items.length - preview.length;
    return reportLine(`${label}: ${preview.join(', ')}${remaining ? ` 외 ${remaining}건` : ''}`);
  });
  const details = groups.flatMap(([label, items]) => [`## ${label}`, ...items.map(item =>
    '- ' + reportLine(typeof item === 'string' ? item : `#${item.task} ${item.dir}`)), '']);
  const runDir = path.join(supervisorDir, 'run');
  fs.mkdirSync(runDir, {recursive: true});
  if (fs.realpathSync(runDir) !== path.join(fs.realpathSync(supervisorDir), 'run')) throw Error('run 폴더 경로 오류');
  writeReport(path.join(runDir, 'tidy-last.md'), ['# 최근 40개 과제 정리', '', ...(details.length ? details : ['정리할 것 없음'])].join('\n'));
  console.log(lines.join('\n') || '정리할 것 없음');
}

function interruptedNext(summary) {
  const command = Array.isArray(summary.checks) && summary.checks.every(check => check.pass === true)
    ? 'dispatch verify(검증만)' : 'dispatch recheck(재검사)';
  return `변경 내용 확인 후 ${command} 또는 dispatch rework(재작업) 선택`;
}

export function brief(dir) {
  const f = path.join(dir, 'run', 'summary.json');
  if (!fs.existsSync(f)) return `요약 없음: ${f}`;
  const s = JSON.parse(fs.readFileSync(f, 'utf8'));
  const next = {
    REVIEW_PENDING: `Claude가 ${norm(path.relative(root, path.join(dir, 'run', 'review.diff')))} 리뷰 → 승인 시 사용자 보고, 반려 시 dispatch rework`,
    VERIFY_PENDING: 'AGY 1차 검증 필요(task.verify 추가 후 dispatch verify)',
    QA_DELEGATED: 'dispatch run-next agy로 1차 검증',
    REWORK_DELEGATED: 'dispatch run-next codex로 결함 재작업',
    NEEDS_COORDINATION: '담당 범위 충돌 — Claude가 원인 확인',
    NEEDS_USER: '사용자 판단 필요',
    INTERRUPTED: s.status === 'INTERRUPTED' ? interruptedNext(s) : null,
  }[s.status] || '원인 확인 후 다시 실행 여부 결정';
  return [
    `과제 #${s.task} · ${s.status} · ${s.seconds}초 · 재작업 ${s.rework}`,
    `이유: ${s.why}`,
    `변경: ${(s.changedFiles || []).map(norm).join(', ') || '없음'} · 전역 설정 변경 ${s.configChanged ? '있음(!) ' + (s.configFiles || []).join(', ') : '없음'}`,
    s.tokens ? `토큰(새 입력/캐시/출력): Codex ${s.tokens.codex.input}/${s.tokens.codex.cached}/${s.tokens.codex.output} · AGY ${s.tokens.agy.input}/${s.tokens.agy.cached}/${s.tokens.agy.output}` : `토큰: Codex ${s.codexTokens ?? 0}(캐시 포함) · AGY ${s.agyTokens ?? 0}(캐시 제외)`,
    s.qa ? `AGY: ${s.qa.verdict} (QA exit ${s.qa.exit})` : null,
    `다음: ${next}`,
  ].filter(Boolean).join('\n');
}
function runSupervisor(dir, extra, action) {
  return new Promise(res => {
    const args = action ? [extra[0] ?? '', extra[1] ?? '', action] : extra;
    const stdio = ['ignore', 'inherit', 'inherit'];
    if (extra[0] === '--queue-reserved') stdio.push('ipc');
    const p = spawn(process.execPath, [path.join(here, 'supervisor.mjs'), path.join(dir, 'task.json'), ...args], {cwd: here, shell: false, windowsHide: true, stdio});
    let startRejection;
    p.on('message', reason => { if (reason === 'checkpoint') startRejection = reason; });
    p.on('close', code => res({code, startRejection: code === 2 ? startRejection : undefined}));
    p.on('error', () => res({code: -1}));
  });
}
async function runAndFinish(dir, action, extra) {
  let worktree;
  try { worktree = readSpec(path.join(dir, 'task.json')).worktree; } catch { /* Supervisor reports invalid task files. */ }
  const {code, startRejection} = await runSupervisor(dir, extra, action);
  if (code === 0) {
    console.log('\n=== Supervisor 결과 ===\n' + brief(dir));
    return;
  }
  if (!(worktree && code === 2)) {
    console.error(`Supervisor 종료 코드 ${code} — 이번 ${action}은 기록하지 않았습니다(상태 변경 없음 또는 중단). 위 Supervisor 메시지를 확인하세요.`);
  }
  process.exitCode = Number.isInteger(code) && code > 0 ? code : 1;
  return startRejection;
}
export function recordRun(dir, action, s) {
  index({task: s?.task ?? null, dir: path.basename(dir), action, status: s?.status ?? 'NO_SUMMARY',
    seconds: s?.seconds ?? null, codexTokens: s?.codexTokens ?? 0, agyTokens: s?.agyTokens ?? 0}, dir);
}

function describeStartConflict(req, {reason, holder}) {
  const files = ['owns-overlap', 'blocked'].includes(reason)
    ? holder.owns.filter(file => req.owns.some(scope => overlaps(scope, file))) : [];
  return reportLine(`PROJECT_BUSY: ${reason}${holder ? ` · 과제 #${holder.id ?? holder.task}${holder.pid ? ` (pid ${holder.pid})` : ''}` : ''}`
    + (files.length ? ' · 충돌 경로 ' + files.join(', ') : ''));
}

function readSpec(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw Error('명세를 읽을 수 없음: ' + (e instanceof SyntaxError ? 'JSON 형식 오류' : e.message)); }
}

function taskRequest(spec) {
  return {id: spec.id, dir: spec.name, agent: spec.agent ?? 'codex', owns: spec.owns.map(normPath)};
}

function validateTask(spec, state, selected) {
  const errors = validate(spec);
  if (errors.length === 0 && state) {
    const pending = [...state.items.filter(item => item !== selected), ...state.running];
    if (pending.some(item => item.dir === spec.name)) errors.push(`name: 폴더 ${spec.name}가 이미 예약됨`);
    if (pending.some(item => item.id === spec.id) || readIndex().some(entry => entry?.task === spec.id)
      || state.done.includes(spec.id) || state.failed.includes(spec.id) || state.interrupted.some(item => item.id === spec.id)) {
      errors.push(`id ${spec.id}: 이미 사용됨`);
    }
  }
  if (errors.length) throw Error('명세 오류:\n- ' + errors.join('\n- '));
}

function createTask(spec) {
  const {name, worktree, ...task} = spec;
  const dir = path.join(here, name);
  const file = path.join(dir, 'task.json');
  const target = path.join(dir, 'aw-impl');
  try { fs.mkdirSync(dir); }
  catch (e) {
    if (!worktree) throw e;
    throw Object.assign(Error('과제 폴더 생성 실패'), {exitCode: 1});
  }
  try {
    let project = norm(path.relative(dir, root));
    if (worktree) {
      if (!registeredWorktree(root, root)) throw Error('메인 작업 트리 필요');
      const modules = path.join(root, 'node_modules');
      if (!fs.statSync(modules).isDirectory()) throw Error('node_modules 폴더 필요');
      gitOutput(root, 'worktree', 'add', '--detach', target, 'HEAD');
      task.worktree = {baseHead: gitOutput(target, 'rev-parse', 'HEAD').trim()};
      fs.symlinkSync(modules, path.join(target, 'node_modules'), 'junction');
      project = 'aw-impl';
    } else if (worktree === false) task.worktree = false;
    fs.writeFileSync(file, JSON.stringify({...task, project}, null, 2) + '\n', {flag: 'wx'});
    const created = () => index({task: spec.id, dir: name, action: 'created', status: 'CREATED'}, dir);
    if (worktree) withQueue(here, created);
    else created();
  } catch (e) {
    if (worktree) {
      try {
        if (registeredWorktree(root, target)) removeWorktree(target);
        fs.rmSync(dir, {recursive: true, force: true});
      } catch {
        throw Object.assign(Error('작업 트리 생성 실패 · 과제 폴더 정리 필요'), {exitCode: 1});
      }
      throw Object.assign(Error('작업 트리 생성 실패'), {exitCode: 1});
    }
    fs.rmSync(file, {force: true});
    fs.rmdirSync(dir);
    throw e;
  }
  return dir;
}

function removeWorktree(target) {
  const junction = path.join(target, 'node_modules');
  if (fs.lstatSync(junction, {throwIfNoEntry: false})?.isSymbolicLink()) fs.unlinkSync(junction);
  gitOutput(root, 'worktree', 'remove', '--force', target);
}

function integrationFiles(task, summary) {
  const windows = process.platform === 'win32';
  const valid = file => typeof file === 'string' && file && file === path.posix.normalize(file)
    && file.split('/').every(part => part && part !== '.' && part !== '..' && (!windows
      || !/^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)|[. ]$|[<>"|?*]/i.test(part)))
    && !/[\\:\x00-\x1f\x7f]/.test(file);
  if (!hashDigestOf(summary.fileHashes) || !Array.isArray(summary.changedFiles) || !Array.isArray(task.owns)
    || !Object.keys(summary.fileHashes).every(valid)) throw Error('재승인 필요 · 변경 경로 또는 해시 기록 오류');
  const entries = new Map();
  for (const entry of summary.changedFiles) {
    if (typeof entry !== 'string') throw Error('재승인 필요 · 변경 경로 기록 오류');
    const file = norm(entry).replace(/ \(삭제\)$/, '');
    if (!valid(file) || !Object.hasOwn(summary.fileHashes, file) || entries.has(file)
      || entry.endsWith(' (삭제)') !== (summary.fileHashes[file] === null)) throw Error('재승인 필요 · 변경 경로 기록 오류');
    entries.set(file, summary.fileHashes[file]);
  }
  if (entries.size !== Object.keys(summary.fileHashes).length) throw Error('재승인 필요 · 승인 경로와 해시 불일치');
  const scopePath = windows ? normPath : name => path.posix.normalize(norm(name)).replace(/\/$/, '');
  if (new Set([...entries.keys()].map(scopePath)).size !== entries.size) throw Error('재승인 필요 · 중복 경로 기록');
  return [...entries.keys()].filter(file => {
    const f = scopePath(file);
    return task.owns.some(scope => {
      const o = scopePath(scope);
      return o === '.' || o === f || f.startsWith(o + '/');
    }) && !relErr(file, '반영', task.allowSupervisorEdit);
  });
}

function entryType(dir, file, directory = false) {
  const parts = file.split('/');
  for (const [i, part] of parts.entries()) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, {throwIfNoEntry: false});
    if (!stat) return;
    if (!(directory || i < parts.length - 1 ? stat.isDirectory() : stat.isFile())) {
      throw Error('반영 경로에 링크 또는 다른 유형의 파일이 있음 · ' + file);
    }
    if (i === parts.length - 1) return stat;
  }
}

async function applyIntegration(dir, task, summary, target) {
  const run = path.join(dir, 'run');
  const receipt = path.join(run, 'integrate.json');
  if (entryType(run, 'integrate.json')) throw Error('이미 반영됨 · 트리 정리는 --cleanup 사용');
  const files = integrationFiles(task, summary);
  if (hashMismatches(summary.fileHashes, target).length) throw Error('재승인 필요 · 작업 트리 해시 불일치');
  const {baseHead} = summary.worktree;
  const head = gitOutput(root, 'rev-parse', 'HEAD').trim();
  if (head !== baseHead) {
    const changed = gitOutput(root, 'diff', '--no-renames', '--name-only', '-z', baseHead, head, '--').split('\0').filter(Boolean);
    if (changed.some(base => summary.changedFiles.some(file => overlaps(base, changedPath(file))))) throw Error('기준 충돌 · HEAD에서 과제 파일 변경');
  }
  if (files.length && gitOutput(root, '--literal-pathspecs', 'status', '--porcelain=v1', '-z',
    '--no-renames', '--untracked-files=all', '--ignored=matching', '--', ...files)) throw Error('사용자 변경 · 메인 반영 대상 파일 변경');

  const originals = new Map();
  for (const file of files) {
    entryType(target, file);
    originals.set(file, entryType(root, file));
    entryType(run, 'integrate-backup/' + file);
  }
  const backup = path.join(run, 'integrate-backup');
  fs.mkdirSync(backup, {recursive: true});
  for (const [file, original] of originals) if (original) {
    const dest = path.join(backup, file);
    fs.mkdirSync(path.dirname(dest), {recursive: true});
    fs.copyFileSync(path.join(root, file), dest);
  }

  const applied = [], newDirs = new Set();
  const temporary = receipt + '.' + randomUUID() + '.tmp';
  try {
    for (const file of files) {
      const dest = path.join(root, file);
      applied.push(file);
      if (summary.fileHashes[file] === null) fs.rmSync(dest, {force: true});
      else {
        for (let parent = path.dirname(dest); parent !== root && !fs.existsSync(parent); parent = path.dirname(parent)) {
          newDirs.add(parent);
        }
        fs.mkdirSync(path.dirname(dest), {recursive: true});
        fs.copyFileSync(path.join(target, file), dest);
      }
    }
    let checks;
    try {
      const {stdout} = await execFileAsync(process.execPath, [path.join(here, 'supervisor.mjs'),
        path.join(dir, 'task.json'), '--integrate-checks'], {cwd: root, windowsHide: true});
      checks = JSON.parse(stdout);
    } catch { throw Error('반영 검사 실행 실패'); }
    if (!Array.isArray(checks) || checks.length !== task.checks.length || checks.some((check, i) =>
      !check.pass || (task.checks[i].countTests && Number.isFinite(summary.checks?.[i]?.count)
        && !(check.count >= summary.checks[i].count)))) throw Error('반영 검사 실패');
    if (gitOutput(root, 'rev-parse', 'HEAD').trim() !== head) throw Error('기준 충돌 · 검사 중 HEAD 변경');
    const hashes = Object.fromEntries(files.map(file => [file, summary.fileHashes[file]]));
    if (hashMismatches(hashes, root).length) throw Error('재승인 필요 · 메인 해시 불일치');
    fs.writeFileSync(temporary, JSON.stringify({baseHead, head, files, checks}, null, 2) + '\n', {flag: 'wx'});
    fs.renameSync(temporary, receipt);
  } catch (error) {
    let failed = false;
    for (const file of applied.reverse()) {
      try {
        const dest = path.join(root, file);
        const parent = path.posix.dirname(file);
        if (parent !== '.') entryType(root, parent, true);
        fs.rmSync(dest, {force: true});
        if (originals.get(file)) fs.copyFileSync(path.join(backup, file), dest);
      } catch { failed = true; }
    }
    for (const folder of [...newDirs].sort((a, b) => b.length - a.length)) {
      try { fs.rmdirSync(folder); }
      catch (e) { if (!['ENOENT', 'ENOTEMPTY'].includes(e.code)) failed = true; }
    }
    fs.rmSync(temporary, {force: true});
    if (failed) throw Error('반영 실패 · run/integrate-backup에서 일부 원본 복구 필요');
    throw error;
  }
  for (const file of files) console.log(file);
}

async function integrate(folder, cleanup) {
  const canonicalHere = fs.realpathSync(here);
  const dir = path.resolve(canonicalHere, folder);
  if (path.dirname(dir) !== canonicalHere || choiceDir(path.basename(dir)) !== dir
    || !fs.lstatSync(dir, {throwIfNoEntry: false})?.isDirectory()) throw Error('과제 폴더 오류');
  const slug = path.basename(dir);
  const run = path.join(dir, 'run');
  const {holder, task, summary} = withQueue(here, state => {
    reconcile(state, pidAlive);
    if (state.integrating) return {holder: state.integrating};
    if (!entryType(dir, 'task.json') || !entryType(dir, 'run/summary.json')) throw Error('과제 실행 기록 없음');
    const task = readSpec(path.join(dir, 'task.json'));
    const summary = readSpec(path.join(run, 'summary.json'));
    const approval = readIndex().findLast(entry => entry.task === task.id && entry.dir === slug
      && ['approved', 'closed', ...runActions].includes(entry.action));
    if (approval?.action !== 'approved' || summary.task !== task.id) throw Error('승인된 과제만 반영할 수 있습니다');
    if (approval.worktreeHashDigest && approval.worktreeHashDigest !== hashDigestOf(summary.fileHashes)) {
      throw Error('재승인 필요 · 승인 해시 기록 불일치');
    }
    if (state.running.some(entry => entry.id === task.id || entry.dir === slug)
      || fs.existsSync(path.join(run, 'checkpoint.json'))) throw Error('과제가 실행 중이거나 중단됨');
    state.integrating = {id: task.id, dir: slug, pid: process.pid};
    return {task, summary};
  });
  if (holder) throw Object.assign(Error(`반영 슬롯 사용 중 · 과제 #${holder.id}`), {exitCode: 3});
  try {
    const target = path.join(dir, 'aw-impl');
    if (task.project !== 'aw-impl' || summary.worktree?.path !== 'aw-impl'
      || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(summary.worktree?.baseHead)
      || summary.worktree.baseHead !== task.worktree?.baseHead
      || !registeredWorktree(root, target)) throw Error('등록된 승인 과제 작업 트리가 필요합니다');
    if (gitOutput(target, 'rev-parse', 'HEAD').trim() !== summary.worktree.baseHead) {
      throw Error('재승인 필요 · 작업 트리 기준 HEAD 불일치');
    }
    if (cleanup) {
      if (!entryType(run, 'integrate.json')) throw Error('성공한 반영 기록 필요');
      const receipt = readSpec(path.join(run, 'integrate.json'));
      if (receipt.baseHead !== summary.worktree.baseHead || !Array.isArray(receipt.files)) throw Error('성공한 반영 기록 필요');
      if (hashMismatches(summary.fileHashes, target).length) throw Error('재승인 필요 · 작업 트리 해시 불일치');
      removeWorktree(target);
    } else await applyIntegration(dir, task, summary, target);
  } finally {
    withQueue(here, state => {
      if (state.integrating?.pid === process.pid) delete state.integrating;
    });
  }
}

function parseIds(value) {
  const ids = (value ?? '').split(',').map(id => /^[1-9]\d*$/.test(id) ? Number(id) : NaN);
  if (ids.some(id => !Number.isSafeInteger(id))) throw Error('과제 번호는 양의 정수');
  return ids;
}

function enqueue(file, flags) {
  let delegate = false, after;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '--delegate' && !delegate) delegate = true;
    else if (flags[i] === '--after' && !after) after = parseIds(flags[++i]);
    else throw Error('enqueue 옵션 오류');
  }
  const specPath = path.resolve(file);
  const item = withQueue(here, state => {
    const spec = readSpec(specPath);
    validateTask(spec, state);
    const item = {...taskRequest(spec), specPath, delegate, after: after ?? [], status: 'queued'};
    state.items.push(item);
    return item;
  });
  console.log(`과제 #${item.id} ${item.dir} 대기열 등록`);
}

async function runNext(agent) {
  if (!['codex', 'agy'].includes(agent) || process.argv.length !== 4) throw Error('run-next: codex 또는 agy');
  const next = withQueue(here, state => {
    reconcile(state, pidAlive);
    const limit = readSlotLimit(here);
    const item = pickNext(state, agent, limit);
    for (const waiting of state.items) {
      if (waiting.agent !== agent || waiting.status !== 'queued') continue;
      const conflict = startConflict(state, waiting, limit);
      if (['blocked', 'owns-overlap'].includes(conflict?.reason)) {
        console.log(`#${waiting.id} 대기 · ${describeStartConflict(waiting, conflict)}`);
      }
    }
    if (!item) return null;
    let dir = path.join(here, item.dir), req, checkout;
    if (item.kind === 'verify' || item.kind === 'rework') {
      dir = choiceDir(item.dir);
      const task = readSpec(path.join(dir, 'task.json'));
      const block = state.blocked.find(entry => entry.task === item.id && entry.dir === item.dir && entry.reason === 'QA_DELEGATED');
      if (!item.delegate || !task.verify || (task.agent ?? 'codex') !== 'codex' || !block
        || (block.kind !== item.kind && !(task.worktree && block.kind === undefined))) throw Error('위임 과제 오류');
      req = delegatedRequest(taskRequest({...task, name: item.dir}), item.kind, task.verify);
    } else {
      const spec = readSpec(item.specPath);
      validateTask(spec, state, item);
      req = taskRequest(spec);
      checkout = spec;
    }
    if (req.id !== item.id || req.dir !== item.dir || req.agent !== item.agent
      || JSON.stringify(req.owns) !== JSON.stringify(item.owns)) throw Error('대기열 등록 후 명세의 ID·폴더·담당·owns가 바뀜');
    if (checkout && !checkout.worktree) {
      dir = createTask(checkout);
      checkout = undefined;
    }
    item.status = 'running';
    state.running.push({...req, pid: process.pid});
    return {dir, req, checkout};
  });
  if (!next) { console.log('실행할 항목 없음'); return; }
  await runReserved(next);
}

async function runReserved({dir, req, checkout}) {
  let creating = Boolean(checkout);
  let startRejection;
  try {
    if (checkout) createTask(checkout);
    creating = false;
    const args = req.kind ? ['--queue-reserved', req.kind] : ['--queue-reserved'];
    startRejection = await runAndFinish(dir, req.kind ?? 'new', args);
  }
  finally {
    withQueue(here, state => {
      const {id, kind} = req;
      const reservation = state.running.find(item => item.id === id && item.pid === process.pid);
      if (!reservation) return;
      state.running = state.running.filter(item => item !== reservation);
      const item = state.items.find(item => item.id === id && item.kind === kind && item.status === 'running');
      if (startRejection) {
        const rejected = {status: 'start_rejected', reason: startRejection};
        if (item) Object.assign(item, rejected);
        else state.items.push({id, dir: req.dir, agent: req.agent, ...rejected});
        return;
      }
      if (item) item.status = creating ? 'queued' : 'failed';
      if (!creating && !state.failed.includes(id)) state.failed.push(id);
    });
  }
}

function blockTask(args) {
  const [id, ownsFlag, paths, reasonFlag, reason] = args;
  if (args.length !== 5 || ownsFlag !== '--owns' || reasonFlag !== '--reason'
    || !reason?.trim() || reason.length > 200 || /[\x00-\x1f\x7f\u0085\u2028\u2029]/.test(reason)) throw Error('block 옵션 오류');
  const [task] = parseIds(id);
  if (id.includes(',')) throw Error('block: 과제 번호 1개 필요');
  const owns = paths.split(',').map(file => {
    const raw = norm(file.trim());
    const normalized = normPath(raw);
    if (!raw || path.posix.isAbsolute(raw) || /[:\0]/.test(raw) || normalized === '..' || normalized.startsWith('../')) {
      throw Error('owns: 프로젝트 상대 경로 필수');
    }
    return normalized;
  });
  withQueue(here, state => state.blocked.push({task, owns, reason: reportLine(reason)}));
  console.log(`과제 #${task} 차단 기록`);
}

function showStartRejections(dir) {
  let found = false;
  for (const item of readQueue(here).items) {
    if (item.status !== 'start_rejected' || item.reason !== 'checkpoint') continue;
    const folder = path.join(here, item.dir);
    if (dir && dir.toLowerCase() !== folder.toLowerCase()) continue;
    if (fs.existsSync(path.join(folder, 'run', 'checkpoint.json'))) {
      console.log(`#${item.id} ${item.dir} (${item.agent}): start_rejected · checkpoint → dispatch recover ${item.dir}`);
      found = true;
    } else if (!dir) {
      const file = path.join(folder, 'run', 'summary.json');
      if (!fs.existsSync(file)) continue;
      const summary = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (summary.status !== 'INTERRUPTED') continue;
      console.log(`#${item.id} ${item.dir}: INTERRUPTED → ${interruptedNext(summary)}`);
      found = true;
    }
  }
  return found;
}

function queueLine() {
  const state = readQueue(here);
  reconcile(state, pidAlive);
  const lanes = ['codex', 'agy'].map(agent => {
    const running = state.running.filter(item => item.agent === agent).map(item => `#${item.id}`).join(', ');
    const queued = state.items.filter(item => item.agent === agent && item.status === 'queued').length;
    return `${agent} 실행 ${running || '없음'} · 대기 ${queued}`;
  });
  return `줄: ${lanes.join(' | ')} · 차단 ${state.blocked.length} · limit ${readSlotLimit(here)}`;
}

if (isMain) {
  const dirOf = x => { const d = path.resolve(here, x); if (!fs.existsSync(path.join(d, 'task.json'))) { console.error(`task.json 없음: ${d}`); process.exit(2); } return d; };
  if (['check', 'new', 'enqueue', 'run-next', 'block'].includes(cmd)) {
    try {
      if (cmd === 'check') { validateTask(readSpec(a)); console.log('명세 OK'); }
      else if (cmd === 'enqueue') enqueue(a, process.argv.slice(4));
      else if (cmd === 'run-next') await runNext(a);
      else if (cmd === 'block') blockTask(process.argv.slice(3));
      else {
        const next = withQueue(here, state => {
          const spec = readSpec(a);
          validateTask(spec, state);
          reconcile(state, pidAlive);
          const req = taskRequest(spec);
          const conflict = startConflict(state, req, readSlotLimit(here));
          if (conflict) throw Object.assign(Error(describeStartConflict(req, conflict)),
            {exitCode: 3});
          const dir = spec.worktree ? path.join(here, req.dir) : createTask(spec);
          state.running.push({...req, pid: process.pid});
          return {dir, req, checkout: spec.worktree ? spec : undefined};
        });
        await runReserved(next);
      }
    } catch (e) { console.error(e.message); process.exitCode = e.exitCode ?? 2; }
  } else if (cmd === 'cancel-delegation') {
    try { cancelDelegation(a, process.argv.slice(4)); }
    catch (e) {
      console.error('위임 취소 거부: ' + reportLine(e.code ? '파일 또는 백업 처리 실패 (' + e.code + ')' : e.message));
      process.exitCode = 1;
    }
  } else if (cmd === 'integrate') {
    try {
      if (!a || (b !== undefined && b !== '--cleanup') || process.argv.length > 5) throw Error('integrate <폴더> [--cleanup]');
      await integrate(a, b === '--cleanup');
    } catch (e) {
      console.error(reportLine(e.code ? '반영 파일 또는 Git 작업 실패 (' + e.code + ')' : e.message));
      process.exitCode = e.exitCode ?? 1;
    }
  } else if (cmd === 'ask') {
    try {
      if (typeof a !== 'string' || /^[a-z0-9][a-z0-9-]{0,63}$/.exec(a)?.[0] !== a) throw Error('slug: 영문 소문자·숫자·- 1~64자');
      const dir = path.join(here, a);
      if (fs.existsSync(dir)) throw Error('과제 폴더가 이미 있음');
      const options = {};
      const flags = process.argv.slice(4);
      for (let i = 0; i < flags.length; i += 2) {
        const key = flags[i], value = flags[i + 1];
        if (!['--title', '--files'].includes(key) || Object.hasOwn(options, key) || value === undefined) throw Error('ask 옵션 오류');
        options[key] = value;
      }
      const title = options['--title'];
      if (!title?.trim() || title.length > 200) throw Error('title: 빈 제목 금지, 200자 이하');
      const rawFiles = options['--files']?.split(',') ?? [];
      if (!rawFiles.length || rawFiles.length > 50) throw Error('files: 1~50개 필수');
      const files = rawFiles.map(file => {
        const n = norm(file);
        if (!n || path.posix.isAbsolute(n) || n.includes(':') || n.includes('\0')) throw Error('files: 프로젝트 상대 경로 필수');
        const normalized = path.posix.normalize(n);
        if (normalized === '..' || normalized.startsWith('../')) throw Error('files: 프로젝트 밖 경로');
        return normalized;
      });
      const fileHashes = Object.fromEntries(files.map(file => {
        const target = path.join(root, file);
        const rel = path.relative(fs.realpathSync(root), fs.realpathSync(target));
        if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep) || !fs.statSync(target).isFile()) throw Error('files: 프로젝트 안의 일반 파일 필수');
        return [file, createHash('sha256').update(fs.readFileSync(target)).digest('hex')];
      }));
      const id = withQueue(here, state => {
        assertAvailableDir(state, dir);
        const id = nextTaskId(state);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify({id, title, kind: 'direct', agent: 'claude', project: norm(path.relative(dir, root)), files}, null, 2) + '\n');
        fs.mkdirSync(path.join(dir, 'run'));
        fs.writeFileSync(path.join(dir, 'run/summary.json'), JSON.stringify({task: id, status: 'REVIEW_PENDING', kind: 'direct', changedFiles: files, fileHashes, checks: [], qa: null}, null, 2) + '\n');
        index({task: id, dir: a, action: 'run', status: 'REVIEW_PENDING', kind: 'direct'}, dir);
        index({task: id, dir: a, action: 'review', critical: 0, important: 0}, dir);
        return id;
      });
      console.log(`과제 #${id} 직접 작업 승인 요청 기록 — 앱 팝업에서 승인 후 dispatch approve ${a}`);
    } catch (e) { console.error('직접 작업 승인 요청 거부: ' + e.message); process.exit(2); }
  } else if (cmd === 'choose' || cmd === 'choice') {
    try {
      if (cmd === 'choose') writeChoiceQuestion(a, process.argv.slice(4));
      else {
        if (b !== undefined) throw Error('choice 옵션 오류');
        await readChoiceAnswer(a);
      }
    } catch (e) { console.error('선택 요청 거부: ' + e.message); process.exitCode = 2; }
  } else if (cmd === 'rework') {
    const dir = dirOf(a);
    if (!b || !fs.existsSync(b)) { console.error('피드백 파일 필요'); process.exit(2); }
    const fb = path.join(dir, `feedback-${Date.now()}.md`); fs.copyFileSync(b, fb);
    await runAndFinish(dir, 'rework', ['--rework', fb]);
  } else if (cmd === 'verify') {
    const dir = dirOf(a);
    await runAndFinish(dir, 'verify', ['--verify']);
  } else if (cmd === 'recheck') {
    // Checks only on the current tree (no agent turn). Use after confirming a NEEDS_COORDINATION stop was someone else's edit.
    const dir = dirOf(a);
    await runAndFinish(dir, 'recheck', ['--recheck']);
  } else if (cmd === 'recover') {
    const dir = dirOf(a);
    await runAndFinish(dir, 'recover', ['--recover']);
  } else if (cmd === 'list') {
    // 중단된 실행(checkpoint 남음 + 그 pid가 없음)과 진행 중 실행을 찾는다.
    const dirs = [];
    for (const d of fs.readdirSync(here, {withFileTypes: true})) if (d.isDirectory() && !['locks', 'node_modules'].includes(d.name)) {
      dirs.push(d.name);
      for (const s of fs.readdirSync(path.join(here, d.name), {withFileTypes: true})) if (s.isDirectory()) dirs.push(path.join(d.name, s.name));
    }
    const found = new Set();
    for (const rel of dirs) {
      const cp = path.join(here, rel, 'run', 'checkpoint.json');
      if (!fs.existsSync(cp)) continue;
      const c = JSON.parse(fs.readFileSync(cp, 'utf8'));
      found.add(norm(rel));
      let live = false; try { process.kill(c.pid, 0); live = true; } catch (e) { live = e.code === 'EPERM'; }
      console.log(`${norm(rel)}: ${live ? '실행 중' : '중단됨 → dispatch recover ' + norm(rel)} · '${c.stage}' · ${c.at}`);
    }
    for (const item of readQueue(here).running) {
      const dir = norm(item.dir);
      if (found.has(dir) || !pidAlive(item.pid)) continue;
      console.log(`${dir}: 실행 중 · 줄 ${item.agent}`);
      found.add(dir);
    }
    const hasRejection = showStartRejections();
    if (!found.size && !hasRejection) console.log('진행 중이거나 중단된 실행 없음');
    console.log(queueLine());
  } else if (cmd === 'close') {
    try {
      if (!a) throw Error('과제 폴더 필수');
      const dir = dirOf(a);
      const reason = process.argv[5];
      if (b !== '--reason' || process.argv.length !== 6 || !reason?.trim() || [...reason].length > 200 || /[\r\n\u0085\u2028\u2029]/.test(reason)) {
        throw Error('--reason: 공백이 아닌 한 줄, 200자 이하 필수');
      }
      withQueue(here, state => {
        const slug = path.basename(dir);
        if (state.running.some(item => item.dir === slug && pidAlive(item.pid))
          || fs.existsSync(path.join(dir, 'run', 'checkpoint.json'))) throw Error('RUNNING 상태의 과제');
        let summary;
        try { summary = JSON.parse(fs.readFileSync(path.join(dir, 'run', 'summary.json'), 'utf8')); }
        catch { throw Error('summary.json을 읽을 수 없음'); }
        if (typeof summary?.status !== 'string' || summary.task == null) throw Error('summary.json에 과제 번호 또는 상태 없음');
        let history;
        try { history = readIndex().filter(entry => entry?.dir === slug); }
        catch { throw Error('과제 색인을 읽을 수 없음'); }
        if (history.some(entry => entry.action === 'approved')) throw Error('이미 승인된 과제');
        const latest = history.findLast(entry => ['closed', ...runActions].includes(entry.action));
        if (latest?.action === 'closed') throw Error('이미 닫힘');
        try { index({task: summary.task, dir: slug, action: 'closed', status: summary.status, reason}, dir); }
        catch { throw Error('task.json 또는 과제 색인을 처리할 수 없음'); }
        removeBlocks(state, summary.task);
        for (const item of state.items) {
          if (item.dir === slug && item.id === summary.task && item.kind && item.status === 'queued') item.status = 'closed';
        }
      });
    } catch (e) { console.error('과제 닫기 거부: ' + e.message); process.exit(2); }
  } else if (cmd === 'approve') {
    // Record user approval or gated automatic approval; never index a message body.
    let flags;
    try { flags = approvalFlags(process.argv.slice(4)); }
    catch (e) { console.error('자동 승인 거부: ' + e.message); process.exit(2); }
    const dir = dirOf(a);
    let s, task;
    try {
      s = JSON.parse(fs.readFileSync(path.join(dir, 'run', 'summary.json'), 'utf8'));
      task = JSON.parse(fs.readFileSync(path.join(dir, 'task.json'), 'utf8'));
    } catch (e) {
      console.error(`${flags.auto ? '자동 승인' : '승인'} 거부: 과제 또는 요약을 읽을 수 없음`); process.exit(2);
    }
    // VERIFY_PENDING is approvable only for tasks without an AGY step (no screen change, e.g. scripts).
    const hashErrors = hasHashes(s) ? hashMismatches(s.fileHashes, task.project ? path.resolve(dir, task.project) : root) : [];
    const commitList = `커밋 대상(변경 기록): ${(s.changedFiles || []).map(norm).join(', ')}`;
    if (flags.auto) {
      const errors = withQueue(here, state => {
        let indexEntries;
        try { indexEntries = readIndex().filter(entry => entry?.dir === path.basename(dir)); }
        catch { return ['과제 색인을 읽을 수 없음']; }
        const errors = autoApproveErrors({task, summary: s, setting: autoSetting(), review: flags.review, indexEntries, hashErrors, risk: taskRisk(task)});
        if (errors.length) return errors;
        index({task: s.task, dir: path.basename(dir), action: 'approved', status: 'APPROVED', auto: true, review: flags.review,
          ...(s.worktree ? {worktreeHashDigest: hashDigestOf(s.fileHashes)} : {})}, dir);
        removeBlocks(state, s.task);
        return [];
      });
      if (errors.length) { console.error('자동 승인 거부: ' + errors.join(' · ')); process.exit(2); }
      console.log(`과제 #${s.task} 자동 승인 기록 (리뷰 C0/I0)`);
      console.log(commitList);
      process.exit(0);
    }
    const ok = s.status === 'REVIEW_PENDING' || (s.status === 'VERIFY_PENDING' && !task.verify);
    if (!ok) { console.error(`승인 기록은 REVIEW_PENDING(또는 검증 단계가 없는 과제의 VERIFY_PENDING)만 가능합니다(현재 ${s.status}).`); process.exit(2); }
    const hashDigest = hashDigestOf(s.fileHashes);
    if (!hashDigest || (s.changedFiles || []).some(f => !Object.hasOwn(s.fileHashes, norm(f).replace(/ \(삭제\)$/, '')))) {
      console.error('검증본 해시 없음'); process.exit(2);
    }
    if (hashErrors.length) { console.error('검증 후 파일 변경: ' + hashErrors.join(', ')); process.exit(2); }
    const endpoint = readAppEndpoint(root);
    if (!endpoint) { console.error('앱이 실행 중이 아님 — 앱을 켜고 팝업에서 승인'); process.exit(2); }
    let result;
    try { result = await verifyUserApproval(endpoint, {task: s.task, dir: path.basename(dir), hashDigest}); }
    catch { console.error('앱 확인 실패'); process.exit(2); }
    const error = withQueue(here, state => {
      let indexEntries;
      try { indexEntries = readIndex(); }
      catch { return '과제 색인을 읽을 수 없음'; }
      const errors = userApprovalErrors(result, indexEntries, s.task);
      if (errors.length) return errors.join(' · ');
      // Files can change while the app confirmation is in flight.
      const latestHashErrors = hashMismatches(s.fileHashes, task.project ? path.resolve(dir, task.project) : root);
      if (latestHashErrors.length) return '검증 후 파일 변경: ' + latestHashErrors.join(', ');
      index({task: s.task, dir: path.basename(dir), action: 'approved', status: 'APPROVED', ...(flags.backfill ? {backfill: true} : {}),
        userApproval: {launch: endpoint.launch, nonce: result.nonce, verified: true},
        ...(s.worktree ? {worktreeHashDigest: hashDigest} : {})}, dir);
      removeBlocks(state, s.task);
      return null;
    });
    if (error) { console.error(error); process.exit(2); }
    console.log(`과제 #${s.task} 사용자 완료 승인 기록${flags.backfill ? '(사후 기록)' : ''}`);
    console.log(commitList);
  } else if (cmd === 'review') {
    const dir = dirOf(a);
    let s, critical, important;
    try {
      s = JSON.parse(fs.readFileSync(path.join(dir, 'run/summary.json'), 'utf8'));
      const values = {};
      const flags = process.argv.slice(4);
      for (let i = 0; i < flags.length; i += 2) {
        const key = flags[i];
        const value = flags[i + 1];
        if (!['--critical', '--important'].includes(key) || Object.hasOwn(values, key)
          || typeof value !== 'string' || !/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error('리뷰 숫자 오류');
        values[key] = Number(value);
      }
      critical = values['--critical']; important = values['--important'];
      if (!validReview({critical, important})) throw Error('--critical N --important N 필수(0 이상의 정수)');
      if (!['VERIFY_PENDING', 'REVIEW_PENDING'].includes(s.status)) throw Error('리뷰 가능한 상태 아님');
    } catch (e) { console.error('리뷰 기록 거부: ' + e.message); process.exit(2); }
    withQueue(here, () => fs.appendFileSync(INDEX, JSON.stringify({at: new Date().toISOString(), task: s.task, dir: path.basename(dir), action: 'review', critical, important}) + '\n'));
    console.log(`과제 #${s.task} 리뷰 기록 (Critical${critical}/Important${important})`);
  } else if (cmd === 'files') {
    const s = JSON.parse(fs.readFileSync(path.join(dirOf(a), 'run', 'summary.json'), 'utf8'));
    for (const file of s.changedFiles || []) console.log(norm(file));
  } else if (cmd === 'status') {
    const dir = dirOf(a);
    console.log(brief(dir));
    showStartRejections(dir);
    console.log(queueLine());
  } else if (cmd === 'parallel-stats') {
    try { parallelStats(process.argv.slice(3)); }
    catch (e) {
      console.error(`parallel-stats 오류: ${e.code ? '파일을 읽을 수 없음 (' + e.code + ')' : e.message}`);
      process.exitCode = 2;
    }
  } else if (cmd === 'finish' || cmd === 'tidy') {
    try {
      if (cmd === 'finish') {
        const hash = process.argv[5];
        if (b !== undefined && b !== '--commit') throw Error('인수 오류');
        if (b === '--commit' && (process.argv.length !== 6 || /^[0-9a-f]{7,40}$/i.exec(hash)?.[0] !== hash)) {
          throw Error('--commit: 7~40자 16진수 해시 필요');
        }
        finishReport(a, hash);
      } else if (a === undefined) tidyReport();
      else throw Error('인수 오류');
    } catch (e) {
      console.error(`${cmd} 오류: ${reportLine(e.code ? '파일을 처리할 수 없음 (' + e.code + ')' : e instanceof SyntaxError ? 'JSON 형식 오류' : e.message)}`);
      process.exitCode = 2;
    }
  } else {
    console.error('사용법: node dispatch.mjs check|new <spec.json> · ask <slug> --title "제목" --files <path,...> · choose <slug> --question "질문" --options "안1|안2" · choice <slug> · rework <폴더> <feedback> · verify|recover|status|files <폴더> · finish <폴더> [--commit <hash>] · review <폴더> --critical N --important N · close <폴더> --reason "사유" · approve <폴더> [--backfill | --auto --review critical=<n>,important=<n>] · list · tidy');
    console.error('enqueue <spec.json> [--delegate] [--after <id,...>] · run-next <codex|agy> · cancel-delegation <폴더> [--to verify] · block <id> --owns <a,b> --reason "사유" · integrate <폴더> [--cleanup] · parallel-stats [--since <ISO 날짜>] [--json]');
    process.exit(2);
  }
}
