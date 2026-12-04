import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { SupervisorDashboardGrade, SupervisorDashboardId, SupervisorDashboardResponse } from '../shared/supervisor-dashboard.js';
import { claudeTokenRoot } from './pty-token-records.js';
import { record, tokenCount } from './supervisor-progress.js';

const KiB = 1024;
const MiB = 1024 * KiB;
const decoder = new TextDecoder('utf-8', {fatal: true});
const unavailable = Symbol();

export const localDate = (date: Date) =>
  [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');

export function addDayTokens(days: Map<string, number | null>, day: string, tokens: number) {
  if (days.get(day) === null) return;
  const total = (days.get(day) ?? 0) + tokens;
  days.set(day, tokenCount(total) ? total : null);
}

async function checkedPath(path: string, directory = false) {
  const info = await lstat(path, {bigint: true});
  if (!(directory ? info.isDirectory() : info.isFile()) || relative(path, await realpath(path))) throw unavailable;
  return info;
}

function sameFile(a: Awaited<ReturnType<typeof checkedPath>>, b: typeof a) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

async function readBounded(path: string, limit: number, prefixLines?: number) {
  const expected = await checkedPath(path);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat({bigint: true});
    if (!info.isFile() || !sameFile(expected, info) || !sameFile(info, await checkedPath(path))) throw unavailable;
    const capped = info.size > BigInt(limit);
    if (capped && prefixLines === undefined) throw unavailable;
    const buffer = Buffer.alloc(capped ? limit : Number(info.size));
    let offset = 0;
    while (offset < buffer.length) {
      const {bytesRead} = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw unavailable;
      offset += bytesRead;
    }
    const end = await handle.stat({bigint: true});
    if (end.size !== info.size || end.mtimeNs !== info.mtimeNs) throw unavailable;
    if (prefixLines === undefined) return buffer;
    let newline = -1;
    for (let line = 0; line < prefixLines; line++) {
      newline = buffer.indexOf(10, newline + 1);
      if (newline === -1) {
        if (capped) throw unavailable;
        return buffer;
      }
    }
    return buffer.subarray(0, newline + 1);
  } finally {
    await handle.close();
  }
}

function timestamp(value: unknown) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    ? Date.parse(value) : NaN;
}

type ClaudeMessage = {at: number; day: string; tokens: number};
type ClaudeFile = {
  info: Awaited<ReturnType<typeof checkedPath>>;
  offset: number;
  messages: Map<string, ClaudeMessage>;
};
type ClaudeProject = {start: number; asOf: number; files: Map<string, ClaudeFile>};
const claudeProjects = new Map<string, ClaudeProject>();

async function readClaudeBytes(path: string, expected: ClaudeFile['info'], offset: number, length: number) {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const check = (info: ClaudeFile['info']) => {
      // A writer may append while this request reads the previously observed prefix.
      if (!info.isFile() || !sameFile(expected, info) || info.size < expected.size ||
          (info.size === expected.size && info.mtimeNs !== expected.mtimeNs)) throw unavailable;
    };
    check(await handle.stat({bigint: true}));
    check(await checkedPath(path));
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const {bytesRead} = await handle.read(buffer, read, length - read, offset + read);
      if (!bytesRead) throw unavailable;
      read += bytesRead;
    }
    check(await handle.stat({bigint: true}));
    return buffer;
  } finally {
    await handle.close();
  }
}

function scanClaudeLines(buffer: Buffer, project: string, start: number, asOf: number, messages: Map<string, ClaudeMessage>) {
  let future = false;
  for (const line of decoder.decode(buffer).split('\n')) {
    if (!line.trim()) continue;
    const row: unknown = JSON.parse(line);
    if (!record(row)) throw unavailable;
    if (row.type !== 'assistant') continue;
    const message = row.message;
    if (!record(message) || message.model === '<synthetic>') continue;
    const {id, usage} = message;
    if (typeof id !== 'string' || !id || !record(usage)) continue;
    if (typeof row.cwd === 'string' && (!isAbsolute(row.cwd) || relative(project, row.cwd))) continue;
    const at = timestamp(row.timestamp);
    if (!Number.isFinite(at) || at < start) continue;
    const {input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens} = usage;
    if (!tokenCount(input_tokens) || !tokenCount(cache_creation_input_tokens) ||
        !tokenCount(cache_read_input_tokens) || !tokenCount(output_tokens)) continue;
    const tokens = input_tokens + cache_creation_input_tokens + cache_read_input_tokens + output_tokens;
    if (!tokenCount(tokens)) continue;
    if (at > asOf) {
      future = true;
      continue;
    }
    const previous = messages.get(id);
    if (!previous || previous.at <= at) messages.set(id, {at, day: localDate(new Date(at)), tokens});
  }
  return future;
}

export async function readClaudeTokenDays(
  projectRoot: string, dates: readonly string[], asOf: number, configRoot?: string, maxBytes = 256 * MiB,
) {
  const totals = new Map<string, number | null>();
  try {
    const config = configRoot ?? claudeTokenRoot(process.env);
    const start = Date.parse(dates[0] + 'T00:00:00');
    if (!config || !Number.isFinite(start)) throw unavailable;
    const project = resolve(projectRoot);
    const folder = join(config, 'projects', project.replace(/[^A-Za-z0-9]/g, '-'));
    await checkedPath(folder, true);
    const key = JSON.stringify([project, folder]);
    for (const [other, cached] of claudeProjects) {
      if (cached.asOf < start) claudeProjects.delete(other);
    }
    const cached = claudeProjects.get(key);
    const prior = cached && cached.start <= start && cached.asOf <= asOf ? cached : undefined;
    const files = new Map<string, ClaudeFile>();
    const messages = new Map<string, ClaudeMessage>();
    let remaining = maxBytes;
    let entries = 0;
    for await (const entry of await opendir(folder)) {
      if (++entries > 10_000) throw unavailable;
      if (!entry.name.endsWith('.jsonl')) continue;
      const path = join(folder, entry.name);
      const info = await checkedPath(path);
      if (info.mtimeMs < BigInt(start)) continue;
      const previous = prior?.files.get(path);
      const same = previous && sameFile(previous.info, info);
      const unchanged = same && previous.info.size === info.size && previous.info.mtimeNs === info.mtimeNs;
      const reuse = same && (unchanged || previous.info.size < info.size) ? previous : undefined;
      const retained = reuse?.messages;
      const pruned = retained && (prior?.start ?? start) < start
        ? new Map([...retained].filter(([, message]) => message.at >= start)) : retained;
      let current = pruned ?? new Map<string, ClaudeMessage>();
      let offset = reuse?.offset ?? 0;

      if (unchanged) {
        files.set(path, {info, offset, messages: current});
      } else {
        const length = Number(info.size - BigInt(offset));
        if (length > Math.min(32 * MiB, remaining)) throw unavailable;
        const buffer = await readClaudeBytes(path, info, offset, length);
        remaining -= length;
        const complete = buffer.lastIndexOf(10) + 1;
        if (pruned) current = new Map(pruned);
        const future = scanClaudeLines(buffer.subarray(0, complete), project, start, asOf, current);
        // Reuse the earlier prefix when a complete message falls after this request's asOf.
        if (future) {
          if (reuse) files.set(path, {...reuse, messages: pruned!});
        } else {
          offset += complete;
          files.set(path, {info, offset, messages: current});
        }
      }

      for (const [id, message] of current) {
        const previous = messages.get(id);
        if (!previous || previous.at <= message.at) messages.set(id, message);
      }
    }
    if ((claudeProjects.get(key)?.asOf ?? -Infinity) <= asOf) claudeProjects.set(key, {start, asOf, files});
    for (const {day, tokens} of messages.values()) addDayTokens(totals, day, tokens);
  } catch { return dates.map(() => null); }
  return dates.map(day => totals.get(day) ?? null);
}

type Queue = NonNullable<SupervisorDashboardResponse['queue']>;
const queueItem = /^( +)- (?:(\[완료\]) ([\p{L}\p{N}_-]+) +(.+)|([\p{L}\p{N}_-]+)\. +(.+))$/u;

export async function readDashboardQueue(projectRoot: string, running: readonly SupervisorDashboardId[]): Promise<Queue | null> {
  try {
    const text = decoder.decode(await readBounded(join(projectRoot, 'HANDOFF.md'), 256 * KiB));
    const [, section] = text.split(/^## +/m, 3);
    if (!section || !/^▶ 다음 세션 시작점(?:\s|$)/.test(section)) return null;
    const lines = section.split(/\r?\n/);
    const start = lines.findIndex(line => /^- (?:작업 )?대기열(?:[(:：\s]|$)/.test(line));
    if (start < 0) return null;

    const result: Queue = [];
    const keys = new Set<string>();
    let hasGroup = false;
    for (const line of lines.slice(start + 1)) {
      if (!line.trim()) continue;
      if (/^  - 묶음 밖: /.test(line)) break;
      if (/^- /.test(line)) {
        if (queueItem.test('  ' + line.trimEnd())) return null;
        break;
      }
      const match = queueItem.exec(line.trimEnd());
      if (!match) return null;
      const [, indent, completed, completedKey, completedTitle, itemKey, itemTitle] = match;
      const marker = /^\[완료 #[1-9]\d*\] +/.exec(itemTitle ?? '');
      const done = completed !== undefined || marker !== null;
      const key = completedKey ?? itemKey;
      const title = completedTitle ?? itemTitle.slice(marker?.[0].length ?? 0);
      if (/^\[완료/.test(title) || indent.length < 2 || (!done && indent.length !== 2) ||
          (indent.length > 2 && !hasGroup) || keys.has(key)) return null;
      if (indent.length === 2) hasGroup = !done;
      keys.add(key);
      result.push({key, title, status: done ? 'done' : running.some(id => String(id) === key) ? 'running' : 'queued'});
    }
    return result.length ? result : null;
  } catch { return null; }
}

type Audit = SupervisorDashboardResponse['audit'];
type AuditRow = {at: number; status: string; flags: number; report: string | null};
type Grades = Pick<NonNullable<Audit['recent']>[number], 'claude' | 'codex' | 'agy'>;
const reportPath = /^artifacts\/role-audit-\d{8}-\d{4}\.md$(?![\s\S])/;
const gradeEntry = /^(Claude(?: Code)?|Codex|AGY)(?: +— +|: +| +)(?:\*\*([A-D])\*\*|([A-D]))(?: +\([^)]*\))?$/;
const gradeHeading = /^### (Claude(?: Code)?|Codex|AGY) \(등급: ([A-D])(?: [^)]*)?\)$/;

async function readGrades(root: string, report: string | null): Promise<Grades> {
  const grades = {claude: new Set<SupervisorDashboardGrade>(), codex: new Set<SupervisorDashboardGrade>(), agy: new Set<SupervisorDashboardGrade>()};
  const add = (name: string, grade: string) => {
    const role = name.startsWith('Claude') ? 'claude' : name === 'Codex' ? 'codex' : 'agy';
    grades[role].add(grade as SupervisorDashboardGrade);
  };
  if (report && reportPath.test(report)) {
    try {
      const text = decoder.decode(await readBounded(join(root, report), 64 * KiB, 10));
      for (const line of text.split(/\r?\n/)) {
        const heading = gradeHeading.exec(line.trimEnd());
        if (heading) add(heading[1], heading[2]);
        const entries = /^## 종합\s*:/.test(line) && line.includes(' — ')
          ? line.split(' — ').at(-1)!.split(' / ')
          : [line.match(/^[-*] \*\*(.+?)\*\*(?:\s*$| *[—:])/u)?.[1] ?? ''];
        for (const entry of entries) {
          const match = gradeEntry.exec(entry.trim());
          if (match) add(match[1], match[2] ?? match[3]);
        }
      }
    } catch { /* The index still supplies the run timestamp and warning count. */ }
  }
  const grade = (role: keyof Grades) => grades[role].size === 1 ? [...grades[role]][0] : null;
  return {claude: grade('claude'), codex: grade('codex'), agy: grade('agy')};
}

export async function readDashboardAudit(projectRoot: string, supervisorDir: string, start: number, asOf: number): Promise<Audit> {
  const latest = new Map<number, AuditRow>();
  try {
    const text = decoder.decode(await readBounded(join(supervisorDir, 'audit', 'index.jsonl'), 2 * MiB));
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const row: unknown = JSON.parse(line);
      if (!record(row)) continue;
      const {status, flags, report} = row;
      const at = timestamp(row.at), since = timestamp(row.since);
      if (!Number.isFinite(at) || !Number.isFinite(since) || since > at || at > asOf ||
          typeof status !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(status) || !tokenCount(flags) ||
          (report !== null && typeof report !== 'string')) continue;
      const previous = latest.get(since);
      if (!previous || previous.at <= at) latest.set(since, {at, status, flags, report});
    }
  } catch { return {warnings7d: null, recent: null}; }
  const runs = [...latest.values()].sort((a, b) => b.at - a.at);
  const warnings = runs.reduce((total, row) => total + (row.at >= start ? row.flags : 0), 0);
  const recent = await Promise.all(runs.slice(0, 3).map(async row => ({
    at: new Date(row.at).toISOString(),
    ...await readGrades(projectRoot, row.status === 'AI_SKIPPED' ? null : row.report),
  })));
  return {warnings7d: tokenCount(warnings) ? warnings : null, recent};
}
