import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export type ErrorLog = (kind: string, detail: string) => void;

export function errorClass(error: unknown): string {
  try {
    if (error !== null && typeof error === 'object') {
      const { code } = error as { code?: unknown };
      if (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
      if (error instanceof Error) {
        const { name } = error;
        if (typeof name === 'string') return name.slice(0, 40);
      }
    }
  } catch {
    // Error properties can be getters or come from a proxy.
  }
  return 'unknown';
}

export function limitedErrorLog(record: (kind: string, detail: unknown) => void, maxPerKind = 5): ErrorLog {
  const counts = new Map<string, number>();
  return (kind, detail) => {
    const count = counts.get(kind) ?? 0;
    if (count >= maxPerKind) return;
    counts.set(kind, count + 1);
    try {
      record(kind, detail);
    } catch {
      // Logging failures must never interrupt the caller.
    }
  };
}

const detailFields = ['reason', 'exitCode', 'type', 'name', 'serviceName'] as const;
const credentials = /(\b(?:token=[ \t]*["']?|(?:x-agent-world-token|authorization)["']?(?:[ \t]*[:=][ \t]*|[ \t]+)["']?(?:(?:bearer|basic)[ \t]+)?|bearer[ \t]+))[^\s&"']+/gi;

function redact(value: string): string {
  return value.replace(credentials, '$1[REDACTED]');
}

export function createCrashLog({ file, maxBytes = 1_000_000, now = () => new Date() }: {
  file: string;
  maxBytes?: number;
  now?: () => Date;
}): { record(kind: string, detail: unknown): void } {
  return {
    record(kind, detail) {
      try {
        const error = detail instanceof Error ? detail : undefined;
        const message = error ? redact(error.message) : redact(String(detail)).slice(0, 1000);
        const stack = error?.stack;
        const entry = {
          at: now().toISOString(),
          kind,
          message,
          ...(typeof stack === 'string' && { stack: redact(stack).split(/\r?\n/, 20).join('\n').slice(0, 4000) }),
        };
        const extra: Record<string, string | number> = {};
        if (detail !== null && typeof detail === 'object') {
          const prototype = Object.getPrototypeOf(detail);
          if (prototype === Object.prototype || prototype === null) {
            for (const field of detailFields) {
              const value: unknown = Object.getOwnPropertyDescriptor(detail, field)?.value;
              if (typeof value === 'string') extra[field] = redact(value);
              if (typeof value === 'number') extra[field] = value;
            }
          }
        }
        const line = JSON.stringify({ ...entry, ...extra }) + '\n';
        mkdirSync(dirname(file), { recursive: true });
        const current = statSync(file, { throwIfNoEntry: false });
        if (current?.isFile() && current.size >= maxBytes) renameSync(file, file + '.1');
        appendFileSync(file, line, { mode: 0o600 });
      } catch {
        // Crash logging must never interrupt the app.
      }
    },
  };
}
