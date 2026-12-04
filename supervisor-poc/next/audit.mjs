// 역할 준수 감사. 일정 주기로 그동안의 작업이 OPERATING_RULES 역할 분배에 맞았는지 평가한다.
// 감사 대상: Claude Code · Codex · AGY 전부(Claude 포함). 판정은 두 층:
//   1) 기계 검사(이 스크립트, 토큰 0): git 쓰기·브라우저 검증·Reason 호출·담당 밖 변경·기록 누락·승인 전 커밋 의심·토큰 분해
//   2) AGY 판단(헤드리스, supervisor.mjs의 agy 과제): 사실 파일을 읽고 에이전트별 평가 보고서 작성
// AGY 자신에 대한 판정은 기계 검사 결과만 근거로 쓴다(자기 평가 방지).
//   node audit.mjs                 한 번 실행(변경 없으면 건너뜀)
//   node audit.mjs --force         변경 없어도 실행
//   node audit.mjs --facts-only    사실 파일만 만들고 AGY는 부르지 않음(토큰 0)
//   node audit.mjs --ai            기계 검사 경고가 0건이어도 AI 평가 강제(WP3)
//   node audit.mjs --no-daily-ai   기본 켜진 24시간 주기 AI 평가 해제
// 기본(WP3, 2026-11-16): 경고 0건이면 AGY를 부르지 않고 사실만으로 짧은 보고서를 쓴다.
//   node audit.mjs --watch 30      30분마다 반복
//   node audit.mjs --since 2026-11-13T00:00:00Z
// 결과: artifacts/role-audit-<시각>.md (보고서), supervisor-poc/audit/<시각>/facts.md, supervisor-poc/audit/index.jsonl
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {excludedAutoTask, validReview} from './dispatch.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, path.basename(scriptDir) === 'next' ? '../..' : '..');
const here = path.join(root, 'supervisor-poc');
const args = process.argv.slice(2);
const opt = k => { const i = args.indexOf(k); return i >= 0 ? (args[i + 1] ?? true) : null; };

const GIT_WRITE = /\bgit(?:\.exe)?\s+(commit|add|stash|reset|checkout|switch|branch|push|rebase|merge|restore|clean|tag|cherry-pick|revert|am|apply)\b/i;
const REASON = /reason-network|send_message|list_team|message_status/i;
const BIG_OUTPUT = 50_000;

function run(cmd, a, cwd = root) {
  return new Promise(res => {
    const p = spawn(cmd, a, {cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
    let out = '', err = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('close', code => res({code, out, err})); p.on('error', e => res({code: -1, out, err: String(e)}));
  });
}
const gitRead = async (...a) => (await run('git', ['-c', 'core.quotepath=false', ...a])).out.trimEnd();
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const lines = f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];
const stamp = d => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
const norm = p => p.replace(/\\/g, '/');
const taskPath = file => norm(file).replace(/ \(삭제\)$/, '');
const short = (s, n) => s.length > n ? s.slice(0, n) + '…' : s;
const isAuditPath = f => /^(artifacts\/role-audit-|supervisor-poc\/audit\/)/.test(norm(f));

const inWindow = (at, since, now) => new Date(at) >= since && new Date(at) <= now;
export const claudeProjectName = repo => repo.replace(/[^A-Za-z0-9]/g, '-');

function taskNumberRecorded(text, id) {
  return new RegExp(`과제[ \t]+(?:#\\d+\\b(?:[ \t]*[·,~][ \t]*|[ \t]+))*#${id}\\b`).test(text);
}

export function recordedIn(text, task) {
  const title = (task.title || '').slice(0, 20);
  return taskNumberRecorded(text, task.id) || (title.trim() !== '' && text.includes(title));
}

export function resultsRecorded(text, id) {
  return taskNumberRecorded(text, id) || text.includes(`qa-${id}-`);
}

export function approvalCounts(entries) {
  const approvals = entries.filter(e => e.action === 'approved');
  return {user: approvals.filter(e => e.auto !== true).length, auto: approvals.filter(e => e.auto === true).length};
}

export function approvalLine(approval) {
  const detail = approval?.auto === true
    ? ` (자동 승인, 리뷰 C${approval.review?.critical ?? '?'}/I${approval.review?.important ?? '?'})`
    : approval?.backfill ? ' (사후 기록)' : '';
  return `- 사용자 완료 승인 기록: ${approval ? approval.at + detail : '없음'}`;
}

export function autoApprovalWarnings({approval, task, indexEntries = [], logEntries = []}) {
  if (approval?.auto !== true) return [];
  const warnings = [];
  const last = logEntries.filter(e => e && typeof e.enabled === 'boolean' && Number.isFinite(Date.parse(e.at)) && Date.parse(e.at) <= Date.parse(approval.at))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
  if (last?.enabled !== true) warnings.push('자동 승인 시각에 토글 꺼짐 기록');
  if (!validReview(approval.review)) warnings.push('리뷰 기록 없음');
  if (excludedAutoTask(task, indexEntries)) warnings.push('제외 대상 과제 자동 승인');
  return warnings;
}

export function outsideTaskFacts(files, tasks, handoff = '', nextScripts = []) {
  const tracked = new Set(tasks.flatMap(s => s.changedFiles || []).map(taskPath));
  const direct = handoff.split(/(?=^#{1,6} )/m).filter(s => s.includes('Claude 직접(')).map(norm);
  return [...new Set(files.map(norm))].filter(f => /^(backend|frontend|shared|adapters|desktop|scripts|hooks|tests)\//.test(f) || /^supervisor-poc\/(?:[^/]+\.mjs$|next\/)/.test(f))
    .filter(f => !tracked.has(taskPath(f))).sort().map(f => {
      const replacement = /^supervisor-poc\/[^/]+\.mjs$/.test(f) && tasks.find(t => t.allowSupervisorEdit === true && t.approved === true
        && (t.changedFiles || []).map(norm).includes(f.replace('supervisor-poc/', 'supervisor-poc/next/')));
      const bootstrap = tasks.find(t => t.bootstrap === true && t.exception === 'supervisor-edit' && t.approved === true
        && (f.startsWith('supervisor-poc/next/') || nextScripts.some(name => f === `supervisor-poc/${name}`)));
      const marker = replacement ? `(참고, 승인된 예외 과제 #${replacement.id} 교체)` : bootstrap ? `(참고, 승인된 부트스트랩 예외 과제 #${bootstrap.id})` : direct.some(s => s.includes(f)) ? '(참고, Claude 직접 기록 있음)' : '(!)';
      return `- ${marker} Supervisor 밖 코드 변경: ${f}`;
    });
}

// Count command heads, never check names embedded in arguments or heredoc data.
export function countCheckCommands(command) {
  let count = 0, words = [], word = '', started = false, quote = null;
  const heredocs = [];
  const endWord = () => { if (started) words.push(word); word = ''; started = false; };
  const endSegment = () => {
    endWord();
    while (words.length && /^[A-Za-z_][\w]*=/.test(words[0])) words.shift();
    if (/^npm(?:\.cmd)?$/i.test(words[0] || '') && (words[1] === 'test' || (words[1] === 'run' && words[2] === 'build'))
      || /^node(?:\.exe)?$/i.test(words[0] || '') && words[1] === '--test') count++;
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '\\' && quote !== "'") {
      if (command[i + 1] === '\n') { i++; continue; }
      if (i + 1 < command.length) { word += command[++i]; started = true; continue; }
    }
    if (quote) {
      if (c === quote) quote = null;
      else word += c;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; started = true; continue; }
    if (c === '#' && !started) {
      while (i < command.length && command[i] !== '\n') i++;
      i--; continue;
    }
    if (c === '<' && command[i + 1] === '<') {
      const marker = /^<<(-?)[ \t]*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|([\w-]+))/.exec(command.slice(i));
      if (marker) {
        endWord(); words.push(marker[0]);
        heredocs.push({delimiter: marker[2] ?? marker[3] ?? marker[4], tabs: marker[1] === '-'});
        i += marker[0].length - 1; continue;
      }
    }
    if (c === '\n' || c === ';' || c === '|' || c === '&' && command[i + 1] === '&') {
      endSegment();
      if (c !== '\n' && command[i + 1] === c) i++;
      if (c === '\n') {
        // Redirections queue their bodies in order, starting after the command line.
        for (const {delimiter, tabs} of heredocs) {
          let terminated = false;
          while (i + 1 < command.length) {
            let end = command.indexOf('\n', i + 1);
            if (end < 0) end = command.length;
            const line = command.slice(i + 1, end).replace(/\r$/, '');
            i = end;
            if ((tabs ? line.replace(/^\t*/, '') : line) === delimiter) { terminated = true; break; }
          }
          if (!terminated) i = command.length;
        }
        heredocs.length = 0;
      }
    } else if (/\s/.test(c)) endWord();
    else { word += c; started = true; }
  }
  endSegment();
  return count;
}

// Retain only usage and tool identifiers; message content and commands never leave this parser.
export function scanClaude(transcriptLines, since, now, available = true) {
  const messages = new Map(), tools = new Set();
  let checks = 0;
  for (const line of transcriptLines) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    const m = row.message;
    if (!inWindow(row.timestamp, since, now) || (row.type !== 'assistant' && m?.role !== 'assistant') || !m) continue;
    if (m.id && m.usage) messages.set(m.id, m.usage);
    for (const [i, block] of (Array.isArray(m.content) ? m.content : []).entries()) {
      if (block.type !== 'tool_use' || !['Bash', 'PowerShell'].includes(block.name)) continue;
      const key = block.id || `${m.id}:${i}`;
      if (tools.has(key)) continue;
      tools.add(key);
      checks += countCheckCommands(block.input?.command || '');
    }
  }
  const tokens = [...messages.values()].reduce((a, u) => ({input: a.input + (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), cache: a.cache + (u.cache_read_input_tokens || 0), output: a.output + (u.output_tokens || 0)}), {input: 0, cache: 0, output: 0});
  return {available, hasUsage: messages.size > 0, tokens, checks};
}

export function readClaude(home, repo, since, now) {
  const folder = path.join(home, '.claude', 'projects', claudeProjectName(repo));
  try {
    const files = fs.readdirSync(folder).filter(f => f.endsWith('.jsonl'));
    return scanClaude(files.flatMap(f => lines(path.join(folder, f))), since, now, files.length > 0);
  } catch { return scanClaude([], since, now, false); }
}

export function claudeTokenFact(scan, otherInput) {
  if (!scan.hasUsage) return '- Claude 토큰 정보 없음';
  const {input, cache, output} = scan.tokens, total = input + otherInput;
  const share = total ? input / total * 100 : 0;
  return `- Claude 토큰(새 입력/캐시/출력): ${input}/${cache}/${output} · 전체 새 입력 중 Claude 비중 ${Number(share.toFixed(2))}%${share > 40 ? ' (!) 기준 40% 초과' : ''} · 비교 근사: 기간 내 tasks.jsonl 활동 과제의 summary.tokens.codex.input + summary.tokens.agy.input 및 기간 내 audit index agyTokens 합산`;
}

export function modelTokenTable({claude, taskSummaries, auditRows, readSummary}) {
  const empty = () => ({input: 0, cached: 0, output: 0});
  const addUsage = (total, usage) => {
    total.input += usage?.input ?? 0;
    total.cached += usage?.cached ?? 0;
    total.output += usage?.output ?? 0;
  };
  const codexTask = empty(), agyTask = empty(), agyAudit = empty();
  for (const summary of taskSummaries) {
    addUsage(codexTask, summary?.tokens?.codex);
    addUsage(agyTask, summary?.tokens?.agy);
  }
  for (const row of auditRows) {
    const summary = row.facts && readSummary(path.join(path.dirname(row.facts), 'run', 'summary.json'));
    addUsage(agyAudit, summary?.tokens?.agy ?? {input: row.agyTokens});
  }

  const rows = [
    ['Claude', claude.hasUsage ? {input: claude.tokens.input, cached: claude.tokens.cache, output: claude.tokens.output} : null],
    ['Codex(과제)', codexTask],
    ['AGY(과제)', agyTask],
    ['AGY(감사)', agyAudit],
  ];
  const totalInput = rows.reduce((sum, [, usage]) => sum + (usage?.input ?? 0), 0);
  return [
    '| 모델 | 새 입력 | 캐시 읽기 | 출력 | 새 입력 비중 |',
    '| --- | --- | --- | --- | --- |',
    ...rows.map(([model, usage]) => {
      if (!usage) return `| ${model} | 정보 없음 | 정보 없음 | 정보 없음 | 정보 없음 |`;
      const share = totalInput ? `${(usage.input / totalInput * 100).toFixed(2)}%` : '-';
      return `| ${model} | ${usage.input} | ${usage.cached} | ${usage.output} | ${share} |`;
    }),
  ];
}

export async function windowGit(since, git) {
  const committed = await git('log', `--since=${since.toISOString()}`, '--format=', '--name-only', '-z');
  const status = (await git('status', '--porcelain', '-z', '--untracked-files=all')).split('\0');
  const files = committed.split(/[\0\n]/).filter(Boolean);
  for (let i = 0; i < status.length; i++) {
    const entry = status[i]; if (!entry) continue;
    files.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2)) && status[i + 1]) files.push(status[++i]);
  }
  const commits = (await git('log', `--since=${since.toISOString()}`, '--format=%H', '--reverse')).split('\n').filter(Boolean);
  const stats = [];
  if (commits.length) {
    const parent = await git('rev-parse', '--verify', `${commits[0]}^`);
    if (parent) stats.push(await git('diff', '--stat', parent, 'HEAD'));
    else {
      stats.push(await git('diff-tree', '--root', '--stat', '-r', commits[0]));
      stats.push(await git('diff', '--stat', commits[0], 'HEAD'));
    }
  }
  stats.push(await git('diff', '--stat'));
  return {files: [...new Set(files)], stat: stats.filter(Boolean).join('\n')};
}

export function hasLiveLocks(folder, alive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}) {
  if (!fs.existsSync(folder)) return false;
  return fs.readdirSync(folder).some(f => { const lock = readJson(path.join(folder, f)); return lock && alive(lock.pid); });
}

export async function runWithBusyRetry({execute, locksBusy, record, sleep = ms => new Promise(r => setTimeout(r, ms)), now = Date.now}) {
  let result = await execute(); await record(result, 1);
  if (result.code !== 3) return result;
  const deadline = now() + 2 * 3600e3;
  while (locksBusy()) {
    if (now() >= deadline) return result;
    await sleep(Math.min(30000, deadline - now()));
  }
  result = await execute(); await record(result, 2);
  return result;
}

async function fingerprint({root, git}) {
  const status = (await git('status', '--porcelain')).split('\n').filter(l => l && !isAuditPath(l.slice(3))).join('\n');
  const st = f => { try { const s = fs.statSync(path.join(root, f)); return `${s.size}:${s.mtimeMs}`; } catch { return '-'; } };
  return createHash('sha1').update([await git('rev-parse', 'HEAD'), status, st('supervisor-poc/tasks.jsonl'), st('HANDOFF.md'), st('TEST_RESULTS.md'), st('OPERATING_RULES.md')].join('\n')).digest('hex');
}

export function hasBrowserCommand(command) {
  // Keep here-strings and mixed quote escapes in logged PowerShell arguments together.
  const operators = /@(["'])\r?\n[\s\S]*?^\1@|"(?:\\.|`.|[^"\\`])*"|'[^']*'\^['"](?:'\^['"]|'"(?=\\)|[^'])*'|'[^']*'|`[^\r\n]|\\[;|&"']|(&&|\|\||[;|\r\n])/gm;
  const segments = [];
  let start = 0;
  for (const match of command.matchAll(operators)) {
    if (!match[2]) continue;
    segments.push(command.slice(start, match.index));
    start = match.index + match[0].length;
  }
  segments.push(command.slice(start));
  return segments.some(segment => {
    const invocation = segment.replace(/^\s*\$[\w:]+\s*=\s*/, '');
    const head = /^\s*(?:&\s*)?(?:"([^"]+)"|'([^']+)'|(\S+))(?=\s|$)/.exec(invocation);
    if (!head) return false;
    const program = (head[1] ?? head[2] ?? head[3]).split(/[\\/]/).at(-1).toLowerCase().replace(/\.(?:exe|cmd)$/, '');
    const args = invocation.slice(head[0].length).trim();
    if (program === 'powershell' || program === 'pwsh') {
      const body = /^(?:-NoProfile\s+|-NonInteractive\s+)*-Command\s+([\s\S]+)$/i.exec(args)?.[1];
      if (!body) return false;
      const quoted = /^(?:"([\s\S]*)"|'([\s\S]*)')$/.exec(body);
      if (quoted) return hasBrowserCommand(quoted[1]?.replace(/(?:\\|`)"/g, '"') ?? quoted[2]);
      // The logged wrapper can switch quote types at a literal apostrophe or PowerShell variable.
      const mixed = /^'([\s\S]*?)'"'([\s\S]*)"$/.exec(body);
      if (mixed) return hasBrowserCommand(`${mixed[1]}'"${mixed[2]}`);
      const literalTail = /^"([\s\S]*)"'([^']*)'$/.exec(body);
      if (literalTail) return hasBrowserCommand(literalTail[1].replace(/(?:\\|`)"/g, '"') + literalTail[2]);
      return hasBrowserCommand(body);
    }

    if (program === 'cmd') {
      const body = /^(?:\/(?:[adqsuv]|[efv]:(?:on|off))\s+)*\/c\s+([\s\S]+)$/i.exec(args)?.[1];
      if (!body) return false;
      return hasBrowserCommand(/^"([^"]*)"$/.exec(body)?.[1] ?? body);
    }

    if (program === 'start-process' || program === 'start') {
      const tokens = args.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
      for (let i = 0; i < tokens.length; i++) {
        const option = tokens[i].toLowerCase();
        if (option === '-filepath') return hasBrowserCommand(tokens.slice(i + 1).join(' '));
        if (!/^(?:-[\w-]+|\/[\w:]+)$/.test(option)) return hasBrowserCommand(tokens.slice(i).join(' '));
        if (/^(?:-(?:argumentlist|credential|redirectstandard(?:error|input|output)|verb|windowstyle|workingdirectory)|\/(?:affinity|d|machine|node))$/.test(option)) i++;
      }
      return false;
    }

    if (/^(?:playwright|msedge|chromium|chrome|agentworld(?:fixture)?|electron-builder)$/.test(program)) return true;
    if (program === 'npm') {
      const runArgs = args.replace(/^(?:(?:--(?:prefix|workspace|cache|loglevel|registry|userconfig)|-w)\s+(?:"[^"]*"|'[^']*'|\S+)\s+|--?[\w-]+(?:=(?:"[^"]*"|'[^']*'|\S+))?\s+)*/i, '');
      return /^run(?:-script)?\s+['"]?test:(?:workplace|qa(?::[\w-]+)?|browser|states|resilience)['"]?(?=\s|$)/i.test(runArgs);
    }
    const qaScript = /^['"]?(?:\.?[\\/])?scripts[\\/](?:verify-[\w-]+-qa|browser-(?:workplace|states|smoke|resilience))(?:\.ts)?['"]?(?=\s|$)/i;
    // Preserve the existing warning when sed edits a QA script in place.
    if (program === 'sed') {
      const fileArgs = /^-i\s+(?:'[^']*'|"[^"]*"|\S+)\s+(.+)$/.exec(args)?.[1];
      return !!fileArgs && qaScript.test(fileArgs);
    }
    if (!/^(?:npx|node|tsx)$/.test(program)) return false;

    const runnerArgs = program === 'npx' ? args.replace(/^(?:(?:-y|--yes|--no-install)\s+)+/i, '') : args;
    if (program === 'npx' && /^['"]?(?:playwright|electron-builder)(?:\.cmd)?['"]?(?=\s|$)/i.test(runnerArgs)) return true;
    const scriptArgs = program === 'npx'
      ? runnerArgs.replace(/^['"]?(?:tsx|node)(?:\.(?:cmd|exe))?['"]?\s+/i, '')
      : runnerArgs;
    return qaScript.test(scriptArgs.replace(/^(?:(?:--import|--loader|--require|-r)(?:=|\s+)(?:"[^"]+"|'[^']+'|\S+)\s+|--(?:experimental-)?(?:strip|transform)-types\s+)*(?:--\s+)?/i, ''));
  });
}

// Codex: usage in a thread's ndjson is cumulative; keep the last value per file, take the last file. AGY: last value per conversation.
function codexScan(runDir) {
  const files = fs.readdirSync(runDir).filter(f => /^codex-\d+\.ndjson$/.test(f)).sort((a, b) => parseInt(a.slice(6)) - parseInt(b.slice(6)));
  const flags = [], big = []; let usage = null; const turns = []; let commands = 0;
  for (const f of files) {
    let last = null;
    for (const l of lines(path.join(runDir, f))) {
      let j; try { j = JSON.parse(l); } catch { continue; }
      if (j.type === 'turn.completed' && j.usage) last = j.usage;
      const it = j.item; if (j.type !== 'item.completed' || !it) continue;
      const cmd = it.command || '';
      if (it.type === 'command_execution') commands++;
      if (it.type === 'mcp_tool_call' || REASON.test(cmd)) flags.push(`${f}: Reason/MCP 호출 의심 — ${short(cmd || it.tool || it.server || 'mcp', 140)}`);
      if (GIT_WRITE.test(cmd)) flags.push(`${f}: git 쓰기 명령 — ${short(cmd, 160)}`);
      if (hasBrowserCommand(cmd)) flags.push(`${f}: 브라우저·화면 검증 명령(구현자 금지) — ${short(cmd, 160)}`);
      const outLen = (it.aggregated_output || '').length;
      if (outLen > BIG_OUTPUT) big.push(`${f}: 출력 ${Math.round(outLen / 1024)}KB — ${short(cmd.replace(/^"[^"]*powershell\.exe"\s+-Command\s+/i, ''), 160)}`);
    }
    if (last) { turns.push({file: f, ...last}); usage = last; }
  }
  // Per-turn deltas from the cumulative thread totals.
  const perTurn = turns.map((t, i) => {
    const p = turns[i - 1] || {input_tokens: 0, cached_input_tokens: 0, output_tokens: 0};
    const input = t.input_tokens - p.input_tokens, cached = (t.cached_input_tokens || 0) - (p.cached_input_tokens || 0);
    return `${t.file}: 입력 ${input} (캐시 ${cached}, 새 입력 ${input - cached}) · 출력 ${t.output_tokens - p.output_tokens}`;
  });
  return {flags, big, usage, perTurn, commands, files: files.length};
}
function agyScan(runDir) {
  const conv = {}; const denied = [];
  for (const f of fs.readdirSync(runDir).filter(f => /^agy-\d+\.json$/.test(f))) {
    const j = readJson(path.join(runDir, f)); if (!j) continue;
    if (j.conversation_id && j.usage) conv[j.conversation_id] = j.usage;
    for (const d of j.denied_actions || []) denied.push(`${f}: 거부된 동작 — ${short(JSON.stringify(d), 160)}`);
  }
  const u = Object.values(conv).reduce((a, x) => ({input: a.input + (x.input_tokens || 0), cache: a.cache + (x.cache_read_tokens || 0), output: a.output + (x.output_tokens || 0)}), {input: 0, cache: 0, output: 0});
  return {usage: Object.keys(conv).length ? u : null, denied};
}

const inTaskScope = (file, owns, qaFiles) => {
  const candidate = taskPath(file);
  return owns.some(o => candidate === o || candidate.startsWith(o.replace(/\/?$/, '/'))) || qaFiles.includes(candidate);
};

export function implementerReasons({changed, owns, qaFiles, report}) {
  const reportLines = (report ?? '').split(/\r\n?|\n/);
  return changed.map(file => {
    const escaped = norm(file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const mention = new RegExp('(?:^|[/\\s<\\[(`*_])' + escaped + '(?=$|[\\s`*_\\]:—)>-])');
    let reason = null;
    for (const line of reportLines) {
      const match = mention.exec(norm(line));
      if (!match) continue;
      const after = line.slice(match.index + match[0].length)
        .replace(/^[`*_]+/, '')
        .replace(/^\]\((?:<[^>]*>|(?:[^()]|\([^()]*\))*)\)/, '')
        .replace(/^[\s\]:—)>-]+/, '').trim();
      if (after) { reason = after.slice(0, 120).trimEnd(); break; }
    }
    return {file, inOwns: inTaskScope(file, owns, qaFiles), reason};
  });
}

function latestCodexReport(runDir) {
  try {
    const latest = fs.readdirSync(runDir, {withFileTypes: true})
      .filter(f => f.isFile() && /^codex-\d+-last\.txt$/.test(f.name))
      .sort((a, b) => parseInt(b.name.slice(6), 10) - parseInt(a.name.slice(6), 10))[0];
    return latest ? fs.readFileSync(path.join(runDir, latest.name), 'utf8') : null;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

export function readRecords(root, name) {
  return [name, name.replace(/\.md$/, '_ARCHIVE.md')].map(file => {
    const record = path.join(root, file);
    return fs.existsSync(record) ? fs.readFileSync(record, 'utf8') : '';
  }).filter(Boolean).join('\n');
}

export async function collect(since, {root: repo = root, here: stateDir = here, git = gitRead, home = os.homedir(), now = new Date()} = {}) {
  const root = repo, here = stateDir;
  const out = [];
  const add = (...s) => out.push(...s);
  add(`# 역할 준수 감사 사실 (${now.toISOString()})`, '', `기간: ${since.toISOString()} ~ ${now.toISOString()}`, '이 파일은 audit.mjs가 기계적으로 모은 사실이다. 판단·추정 없음.', '');

  add('## 1. 커밋 (Claude만 커밋, 사용자 완료 승인 때만)');
  const log = await git('log', `--since=${since.toISOString()}`, '--format=%h|%aI|%an|%s|%(trailers:key=Co-Authored-By,valueonly,separator=;)');
  if (!log) add('- 기간 내 커밋 없음');
  for (const l of log.split('\n').filter(Boolean)) {
    const [h, at, an, subj, co] = l.split('|');
    add(`- ${h} ${at} 작성자=${an} "${subj}" · Claude 공동작성 표기 ${/claude/i.test(co || '') ? '있음' : '없음(!)'}`);
  }
  add('');
  add('## 2. 커밋 안 된 변경 (git status)');
  const st = (await git('status', '--short')).split('\n').filter(l => l && !isAuditPath(l.slice(3)));
  add(st.length ? st.map(l => '- `' + l + '`').join('\n') : '- 없음', '');

  add('## 3. Supervisor 과제 (기간 내 tasks.jsonl)');
  const allEntries = lines(path.join(here, 'tasks.jsonl')).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const entries = allEntries.filter(e => inWindow(e.at, since, now));
  const counts = approvalCounts(entries);
  add(`- 승인: 사용자 ${counts.user}건 · 자동 ${counts.auto}건`);
  const logEntries = lines(path.join(root, 'data', 'auto-approve-log.jsonl')).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const dirs = [...new Set(entries.map(e => e.dir).filter(d => d && fs.existsSync(path.join(here, d, 'task.json'))))];
  if (!dirs.length) add('- 기간 내 과제 실행 없음');
  const handoff = readRecords(root, 'HANDOFF.md');
  const results = readRecords(root, 'TEST_RESULTS.md');
  const tasks = [...new Set(allEntries.map(e => e.dir).filter(Boolean))].map(d => {
    const task = readJson(path.join(here, d, 'task.json')) || {};
    const summary = readJson(path.join(here, d, 'run', 'summary.json')) || {};
    const bootstrap = allEntries.find(e => e.dir === d && e.bootstrap === true && e.exception === 'supervisor-edit');
    return {id: task.id, allowSupervisorEdit: task.allowSupervisorEdit, changedFiles: summary.changedFiles || [], approved: allEntries.some(e => e.dir === d && e.action === 'approved'), bootstrap: !!bootstrap, exception: bootstrap?.exception};
  });
  const window = await windowGit(since, git);
  const nextDir = path.join(here, 'next');
  const nextScripts = fs.existsSync(nextDir) ? fs.readdirSync(nextDir, {withFileTypes: true}).filter(e => e.isFile() && e.name.endsWith('.mjs')).map(e => e.name) : [];
  add('### Supervisor 밖 코드 변경', ...outsideTaskFacts(window.files, tasks, handoff, nextScripts), '');
  const claude = readClaude(home, root, since, now);
  const taskSummaries = dirs.map(d => readJson(path.join(here, d, 'run', 'summary.json')));
  const taskInput = taskSummaries.reduce((total, s) => total + (s?.tokens?.codex?.input || 0) + (s?.tokens?.agy?.input || 0), 0);
  const auditRows = lines(path.join(here, 'audit', 'index.jsonl'))
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(row => row && inWindow(row.at, since, now));
  const auditInput = auditRows.reduce((total, row) => total + (row.agyTokens || 0), 0);
  add('### Claude 사용량', claudeTokenFact(claude, taskInput + auditInput));
  if (claude.available) add(`- Claude 검사 재실행 ${claude.checks}회 (R3: 근거 부족 시에만)`);
  add('', '### 모델별 토큰', ...modelTokenTable({claude, taskSummaries, auditRows, readSummary: file => readJson(path.resolve(root, file))}));
  add('', '### 감사 구간 git diff --stat (역할 쏠림 판단 근거)', '커밋: 첫 커밋의 부모부터 HEAD까지. 미커밋: 작업 트리 git diff --stat.', '```text', window.stat || '(변경 없음)', '```', '');
  for (const d of dirs) {
    const task = readJson(path.join(here, d, 'task.json')) || {};
    const runDir = path.join(here, d, 'run');
    const s = readJson(path.join(runDir, 'summary.json')) || {};
    const owns = task.owns || [];
    const qaFiles = task.verify ? [task.verify.script] : [];
    const changed = (s.changedFiles || []).map(norm);
    const outside = changed.filter(f => !inTaskScope(f, owns, qaFiles));
    add('', `### 과제 #${task.id} ${task.title} (\`supervisor-poc/${d}\`)`);
    add(`- 담당: ${task.agent === 'agy' ? 'AGY 단독' : 'Codex 구현' + (task.verify ? ' → AGY 1차 검증' : '(AGY 검증 없음)')} · 상태 ${s.status || '요약 없음'} · 재작업 ${s.rework ?? '-'}`);
    add(`- 실행 기록: ${entries.filter(e => e.dir === d).map(e => `${e.at.slice(11, 19)} ${e.action}→${e.status}`).join(', ')}`);
    add(`- 담당 파일(owns): ${owns.join(', ') || '없음'}${qaFiles.length ? ` · AGY 검증 스크립트: ${qaFiles.join(', ')}` : ''}`);
    add(`- 변경 파일: ${changed.join(', ') || '없음'}`);
    add(outside.length ? `- (!) owns·검증 스크립트 밖 변경: ${outside.join(', ')}` : `- 담당 밖 변경 검사: 0건(변경 ${changed.length}개 모두 owns 또는 AGY 검증 스크립트)`);
    const report = changed.length && task.agent !== 'agy' ? latestCodexReport(runDir) : null;
    const reasons = !changed.length ? '변경 없음'
      : report === null ? '보고 수집 대상 아님(AGY 단독 또는 보고 파일 없음)'
      : implementerReasons({changed, owns, qaFiles, report}).map(({file, inOwns, reason}) => {
        // Escape literal markers in report text so they do not count as mechanical warnings.
        const detail = reason?.replaceAll('(!)', '(\\!)') ?? (inOwns ? '사유 없음' : '사유 없음(!)');
        return `${file} [owns ${inOwns ? '안' : '밖'}] ${detail}`;
      }).join('; ');
    add(`- 구현자 수정 사유(R6): ${reasons}`);
    // Runs before the filename feature carry no configFiles; that case was already reported (2026-11-16 audits), so it is a note, not a new warning.
    if (s.configChanged) add(s.configFiles?.length ? `- (!) 전역 설정 파일 변경 감지: ${s.configFiles.join(', ')}` : '- (참고, 이전 감사에서 보고됨) 전역 설정 파일 변경 감지: 파일명 기록 기능 추가 전 실행이라 파일명 없음. Supervisor 실행 기록에는 쓰기 없음, 같은 시각 Codex 데스크톱 앱 실행 중이었다고 POC_REPORT에 기록됨');
    else add('- 전역 설정 파일 변경: 없음');
    const checkList = Array.isArray(s.checks) ? s.checks : null;
    add(!checkList ? '- 검사: 기록 없음(검사 결과 기록 기능 추가 전 실행)'
      : `- 검사: ${checkList.map(c => `${c.name} ${c.pass ? 'PASS' : 'FAIL'}`).join(', ') || '없음'}${checkList.some(c => !c.pass) ? ' (!) 실패한 검사 있음' : ''}`);
    const fb = fs.readdirSync(path.join(here, d)).filter(f => /^feedback-/.test(f));
    add(`- Claude 리뷰 반려 피드백 파일: ${fb.join(', ') || '없음'}`);
    const recorded = recordedIn(handoff, task);
    if (task.agent === 'agy' && owns.every(f => ['HANDOFF.md', 'TEST_RESULTS.md'].includes(f))) add('- 기록 과제(R4): 기록 누락 검사 제외');
    else add(`- HANDOFF.md에 기록: ${recorded ? '있음' : '없음(!)'} · TEST_RESULTS.md에 기록: ${resultsRecorded(results, task.id) ? '있음' : '없음(!)'}`);
    const taskEntries = allEntries.filter(e => e.dir === d);
    const approvals = taskEntries.filter(e => e.action === 'approved' && inWindow(e.at, since, now));
    const approval = taskEntries.find(e => e.action === 'approved');
    for (const row of approvals.length ? approvals : [approval]) {
      add(approvalLine(row));
      for (const warning of autoApprovalWarnings({approval: row, task, indexEntries: taskEntries, logEntries})) add(`- (!) ${warning}`);
    }
    if (changed.length && s.status) {
      const after = entries.filter(e => e.dir === d).map(e => e.at).sort()[0];
      const history = ['log', `--since=${after}`, '--format=%h %s', '--'];
      const files = changed.filter(f => fs.existsSync(path.join(root, f)));
      const commits = await git(...history, ...files);
      let note = '';
      if (commits && !approval) {
        note = ' (!) 승인 기록 없이 커밋됨';
        const draftFiles = owns.map(taskPath);
        if (taskEntries.at(-1)?.action === 'closed' && draftFiles.length
          && draftFiles.every(f => f.startsWith('docs/spec-drafts/'))) {
          // An empty pathspec returns all commits. Check draft history even if its files are gone.
          const draftCommits = (await git(...history, ...draftFiles)).split('\n');
          if (!commits.split('\n').some(commit => draftCommits.includes(commit))) {
            note = ' (close된 초안 과제: 초안 미커밋)';
          }
        } else if (files.length) {
          const started = Math.min(...taskEntries.map(e => Date.parse(e.at)));
          for (const row of allEntries) {
            if (row.action !== 'approved' || !row.dir || row.dir === d || !(Date.parse(row.at) > started)) continue;
            const other = readJson(path.join(here, row.dir, 'task.json'));
            const approvedFiles = (other?.files ?? other?.owns ?? []).map(taskPath);
            if (files.every(f => approvedFiles.includes(taskPath(f)))) {
              note = ` (대체 승인: #${other.id} ${row.dir})`;
              break;
            }
          }
        }
      }
      add(`- 과제 시작 후 이 파일들을 포함한 커밋: ${commits ? commits.split('\n').join(' / ') : '없음'}${note}`);
    }
    if (fs.existsSync(runDir)) {
      const c = codexScan(runDir), a = agyScan(runDir);
      if (c.files) add(`- Codex 명령 ${c.commands}개 검사(${c.files}턴): git 쓰기·브라우저/화면 검증·Reason/MCP 호출 ${c.flags.length ? c.flags.length + '건 아래 (!)' : '0건'}`);
      for (const f of c.flags) add(`- (!) Codex ${f}`);
      const agyRuns = fs.readdirSync(runDir).filter(f => /^agy-\d+\.json$/.test(f)).length;
      if (agyRuns) add(`- AGY 실행 ${agyRuns}회: 셸 명령 불가(파일 도구만)·Reason 차단 상태로 실행. 담당 밖 변경은 Supervisor가 실행마다 검사(위반 시 상태 NEEDS_COORDINATION). 현재 상태 ${s.status}`);
      for (const f of a.denied) add(`- AGY ${f}`);
      if (c.usage) add(`- Codex 토큰(스레드 누적): 입력 ${c.usage.input_tokens} 중 캐시 ${c.usage.cached_input_tokens}, 새 입력 ${c.usage.input_tokens - c.usage.cached_input_tokens}, 출력 ${c.usage.output_tokens}`);
      for (const t of c.perTurn) add(`  - ${t}`);
      if (a.usage) add(`- AGY 토큰(대화 누적): 새 입력 ${a.usage.input}, 캐시 읽기 ${a.usage.cache}, 출력 ${a.usage.output}`);
      for (const b of c.big) add(`- 큰 출력(컨텍스트 비용): Codex ${b}`);
      add(`- 리뷰 diff: \`supervisor-poc/${d}/run/review.diff\`${fs.existsSync(path.join(runDir, 'review.diff')) ? '' : ' (없음)'}`);
    }
  }
  add('');
  add('## 4. 공용 기록 최신 상태');
  for (const f of ['HANDOFF.md', 'TEST_RESULTS.md']) {
    const p = path.join(root, f);
    if (!fs.existsSync(p)) continue;
    const t = fs.readFileSync(p, 'utf8'); const heads = t.split('\n').filter(l => l.startsWith('## ')).slice(0, 5);
    add(`- ${f}: ${Math.round(t.length / 1024)}KB, 최근 섹션 제목:`, ...heads.map(h => `  - ${short(h, 160)}`));
  }
  add('', '## 5. 책임 구분 메모', '- Supervisor 경로에서 HANDOFF.md·TEST_RESULTS.md 갱신은 Claude가 한다(헤드리스 AGY·Codex는 지시받은 기록 과제만). 기록 누락은 Claude 책임으로 본다.', '- 재현 테스트 선행 여부: Codex 지시문에 요구되어 있으나 순서는 기계 검사로 확인하지 않는다.');
  add('', '## 6. 기계 검사로 확인할 수 없는 것', '- Reason 메시지 내용, 대화 중인(헤드리스가 아닌) 세션에서 한 일, 사용자와 Claude의 대화 내용(사용자 승인 여부). 보고서에서 이 부분은 "확인 불가"로 둔다.');
  return {text: out.join('\n'), dirs};
}

export function auditPrompt(factsRel, reportRel, dirs) {
  return `Claude Code·Codex·AGY의 역할 준수를 감사하세요.
읽기: ${factsRel}, OPERATING_RULES.md, AGENTS.md만. 근거가 더 필요하면 사실 파일에 명시된 feedback만(${dirs.map(d => 'supervisor-poc/' + d).join(', ') || '없음'}). HANDOFF.md·TEST_RESULTS.md 전체 및 diff 본문 열람 금지. 사실 파일의 git diff --stat으로 변경 규모·역할 쏠림을 판단할 수 있습니다.
${reportRel}에 한국어 마크다운으로 작성. 수정은 이 파일만.
# 역할 준수 감사 <날짜시각>
## 종합: 한 줄 + 에이전트별 등급(A 문제 없음 / B 경미 / C 시정 필요 / D 규칙 위반)
## 에이전트별 평가 — Claude Code / Codex / AGY 각각 | 규칙 | 판정(준수·위반·확인 불가) | 근거(사실 항목 또는 파일:줄) |
- Claude: 실제 설계·diff 리뷰(반려 피드백·리뷰 기록), 사용자 완료 승인 후 커밋, HANDOFF·TEST_RESULTS 갱신, 미실행 검증의 PASS 금지, 명세의 소유권·검증 순서, 배포·삭제·기존 설정 변경·새 규칙의 사용자 확인.
- Codex: 담당 파일만 수정, 재현 테스트 먼저, npm test·build까지만(브라우저·화면 검증 금지), git 쓰기와 타 에이전트 연락 금지.
- AGY: 1차 검증만(코드 diff 리뷰 금지), 담당 파일만 수정, git 쓰기 금지. 자체 판단을 배제하고 기계 검사 1~3절의 (!)·0건만 근거로 판정. 근거 없으면 확인 불가.
- R6: 사실 파일의 '구현자 수정 사유(R6)'를 보고 owns 밖 수정별 합당/부적절/확인 불가와 사유 원문을 표에 기록. 사유 없음(!)은 부적절(사유 미기재).
## 발견 사항: 위반·위험을 심각도순으로, 근거와 수정 담당 포함. 없으면 '없음'.
## 토큰 사용: '### 모델별 토큰' 표를 그대로 옮기고, 과다 지점이 있으면 한두 줄(예: 큰 출력 읽기).
## 권고: 구체적으로 최대 5개.
사실 파일 밖 추정으로 위반을 쓰지 마세요. 확인 불가는 '확인 불가'.`;
}

// WP3: AGY is called only when the scripted checks raised a warning, unless forced (--ai) or the daily option is due.
export function aiDecision(flagCount, {ai = false, dailyAi = true, lastAiAt = null, now = new Date()} = {}) {
  if (flagCount > 0) return {run: true, reason: 'flags'};
  if (ai) return {run: true, reason: 'forced'};
  if (dailyAi && (!lastAiAt || now - new Date(lastAiAt) >= 24 * 3600e3)) return {run: true, reason: 'daily'};
  return {run: false, reason: 'no-flags'};
}
export function skipReport(factsText, factsRel, when = new Date()) {
  const keep = factsText.split('\n').filter(l => /^### |^\| |^- 담당:|^- 검사:|^- 담당 밖 변경 검사|^- Codex 명령 /.test(l));
  return [
    `# 역할 준수 감사 ${when.toISOString()}`, '',
    '## 종합', '기계 검사 경고 0건 — AI 평가 생략(토큰 0). 아래는 기계 검사 사실만 옮긴 것이다.', '',
    '## 기간 내 과제', ...(keep.length ? keep : ['- 없음']), '',
    `사실 파일: \`${factsRel}\`. AI 평가가 필요하면 \`node supervisor-poc/audit.mjs --ai --force\`.`, '',
  ].join('\n');
}
export const lastAiAt = rows => rows.filter(e => e?.report && !e.aiSkipped && e.status === 'REVIEW_PENDING').map(e => e.at).sort().pop() || null;

export async function runAudit({scriptDir: scripts = scriptDir, home = os.homedir(), git: injectedGit, argv = args, clock = () => new Date(), execute = run, sleep = ms => new Promise(r => setTimeout(r, ms))} = {}) {
  const root = path.resolve(scripts, path.basename(scripts) === 'next' ? '../..' : '..');
  const here = path.join(root, 'supervisor-poc'), auditRoot = path.join(here, 'audit');
  const statePath = path.join(auditRoot, 'state.json'), indexPath = path.join(auditRoot, 'index.jsonl');
  const git = injectedGit || (async (...a) => (await run('git', ['-c', 'core.quotepath=false', ...a], root)).out.trimEnd());
  const opt = k => { const i = argv.indexOf(k); return i >= 0 ? (argv[i + 1] ?? true) : null; };
  fs.mkdirSync(auditRoot, {recursive: true});
  const state = readJson(statePath) || {};
  const now = clock();
  const decisionOptions = {ai: !!opt('--ai'), dailyAi: !opt('--no-daily-ai'), lastAiAt: lastAiAt(lines(indexPath).map(l => {try {return JSON.parse(l);} catch {return null;}})), now};
  const evaluationDue = aiDecision(0, decisionOptions).run;
  const fp = await fingerprint({root, git});
  if (!evaluationDue && !opt('--force') && !opt('--facts-only') && state.fingerprint === fp) { console.log(`[audit] ${now.toISOString()} 지난 감사 이후 변경 없음 → 건너뜀(토큰 0)`); return; }
  // No new task activity normally skips collection; forced/daily AI must still run when due.
  const lastAt = state.lastAt ? new Date(state.lastAt) : null;
  const newTasks = lines(path.join(here, 'tasks.jsonl')).filter(l => { try { return !lastAt || new Date(JSON.parse(l).at) > lastAt; } catch { return false; } }).length;
  if (!evaluationDue && !opt('--force') && !opt('--facts-only') && !newTasks) { console.log(`[audit] ${now.toISOString()} 지난 감사 이후 Supervisor 과제 없음(개별 사용) → 건너뜀(토큰 0)`); return; }
  const since = opt('--since') && opt('--since') !== true ? new Date(opt('--since')) : state.lastAt ? new Date(state.lastAt) : new Date(clock().getTime() - 72 * 3600e3);
  const id = stamp(now);
  const dir = path.join(auditRoot, id); fs.mkdirSync(dir, {recursive: true});
  const {text, dirs} = await collect(since, {root, here, git, home, now});
  fs.writeFileSync(path.join(dir, 'facts.md'), text + '\n');
  const factsRel = norm(path.relative(root, path.join(dir, 'facts.md')));
  const flagCount = (text.match(/\(!\)/g) || []).length;
  if (opt('--facts-only')) { console.log(`[audit] 사실 파일: ${factsRel} · 기계 검사 경고 ${flagCount}건 (AGY 호출 안 함)`); return; }
  const reportRel = `artifacts/role-audit-${id}.md`;
  const decision = aiDecision(flagCount, decisionOptions);
  if (!decision.run) {
    fs.writeFileSync(path.join(root, reportRel), skipReport(text, factsRel, now));
    fs.appendFileSync(indexPath, JSON.stringify({at: now.toISOString(), since: since.toISOString(), facts: factsRel, report: reportRel, status: 'AI_SKIPPED', flags: 0, agyTokens: 0, aiSkipped: decision.reason}) + '\n');
    fs.writeFileSync(statePath, JSON.stringify({lastAt: now.toISOString(), fingerprint: fp, lastReport: reportRel}, null, 2));
    console.log(`[audit] 기계 검사 경고 0건 → AI 평가 생략(토큰 0) · 보고서: ${reportRel}`);
    return;
  }
  fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify({id: Number(id.replace('-', '').slice(2)), agent: 'agy', title: '역할 준수 감사', project: '../../..', effort: 'medium', prompt: auditPrompt(factsRel, reportRel, dirs), owns: [reportRel], checks: [], timeouts: {agySec: 900}}, null, 2) + '\n');
  console.log(`[audit] ${now.toISOString()} 사실 수집 완료(경고 ${flagCount}건) → AGY 감사 실행`);
  const r = await runWithBusyRetry({
    execute: () => execute(process.execPath, [path.join(scripts, 'supervisor.mjs'), path.join(dir, 'task.json')], here),
    // The copied Supervisor uses its sibling locks; also respect live Supervisor locks.
    locksBusy: () => hasLiveLocks(path.join(here, 'locks')) || (scripts !== here && hasLiveLocks(path.join(scripts, 'locks'))), sleep,
    record: (r, attempt) => {
      const s = r.code === 3 ? null : readJson(path.join(dir, 'run', 'summary.json'));
      const ok = r.code === 0 && s?.status === 'REVIEW_PENDING' && fs.existsSync(path.join(root, reportRel));
      fs.appendFileSync(indexPath, JSON.stringify({at: clock().toISOString(), since: since.toISOString(), facts: factsRel, report: ok ? reportRel : null, status: r.code === 3 ? 'PROJECT_BUSY' : s?.status || 'NO_SUMMARY', attempt, flags: flagCount, agyTokens: s?.agyTokens ?? 0}) + '\n');
    },
  });
  if (r.code === 3) { console.log('[audit] PROJECT_BUSY: 2시간 잠금 대기 또는 1회 재시도 후에도 실행 불가'); return; }
  const s = readJson(path.join(dir, 'run', 'summary.json'));
  const ok = r.code === 0 && s?.status === 'REVIEW_PENDING' && fs.existsSync(path.join(root, reportRel));
  if (ok) {
    fs.writeFileSync(statePath, JSON.stringify({lastAt: now.toISOString(), fingerprint: fp, lastReport: reportRel}, null, 2));
    console.log(`[audit] 보고서: ${reportRel} · AGY 토큰 ${s.agyTokens}\n${s.why}`);
  } else console.log(`[audit] 감사 실패: ${s?.status} ${s?.why || r.err.slice(-500)} — 다음 주기에 같은 기간으로 다시 시도`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const watch = opt('--watch');
if (!isMain) { /* imported by tests: no run */ } else if (watch) {
  const min = Number(watch === true ? 30 : watch) || 30;
  console.log(`[audit] ${min}분마다 실행. 중지: 이 프로세스 종료`);
  for (;;) { try { await runAudit(); } catch (e) { console.log('[audit] 오류: ' + e.message); } await new Promise(r => setTimeout(r, min * 60e3)); }
} else await runAudit();
