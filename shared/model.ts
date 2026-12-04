export type Status = 'RUNNING' | 'UNKNOWN' | 'OFFLINE';
export interface Session {
  id: string; address: string; name: string; machine: string; agent: string;
  cwd: string; doing: string; status: Status; rawStatus: string;
  since: string | null; tier: string; present: boolean;
}
export interface Snapshot {
  connection: 'connecting' | 'connected' | 'error';
}
function redactPatterns(text: string): string {
  return text
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}/g, '[REDACTED]')
    .replace(/\b(?:gh[pousr]_|github_pat_)[a-zA-Z0-9_]+/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|password|passwd|secret|token|authorization)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]');
}

export function redact(value: unknown): string {
  return redactPatterns((typeof value === 'string' ? value : '').slice(0, 2000));
}

const secretKey = 'api[_-]?key|password|passwd|secret|token|authorization';
const quotedSecret = String.raw`"(?:[^"\\]|\\[\s\S])*(?:"|\\?$(?![\s\S]))|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$(?![\s\S]))`;
const quotedValue = new RegExp(String.raw`(\b(?:${secretKey})\s*[=:]\s*)(?:${quotedSecret})`, 'gi');
const quotedKey = new RegExp(
  String.raw`((?:"(?:${secretKey})"|'(?:${secretKey})')\s*[=:]\s*)(?:${quotedSecret}|(?:Bearer\s+)?[^"'\s,;}\]]+)`, 'gi');

export function redactSecrets(text: string): string {
  return redactPatterns(text
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .replace(/-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$(?![\s\S]))/g, '[REDACTED]')
    .replace(quotedKey, '$1[REDACTED]')
    .replace(quotedValue, '$1[REDACTED]'));
}
