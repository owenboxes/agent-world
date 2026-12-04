import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageSourceSnapshot } from './usage-limits.js';

export function pickFivehour(snapshot: Record<string, UsageSourceSnapshot>) {
  const codex = snapshot.codex?.fivehour;
  if (!codex || !('usedPercent' in codex)) return null;

  const agy = snapshot['agy-gemini']?.fivehour;
  if (!agy || !('usedPercent' in agy)) {
    return { usedPercent: codex.usedPercent, readAt: codex.readAt, sources: ['codex'] };
  }

  return {
    usedPercent: Math.max(codex.usedPercent, agy.usedPercent),
    readAt: Date.parse(codex.readAt) <= Date.parse(agy.readAt) ? codex.readAt : agy.readAt,
    sources: ['codex', 'agy-gemini'],
  };
}

export async function writeUsageSnapshot(
  supervisorDir: string,
  snapshot: Record<string, UsageSourceSnapshot>,
  now: number,
): Promise<boolean> {
  const picked = pickFivehour(snapshot);
  if (!picked) return false;

  const { sources, ...fivehour } = picked;
  const file = join(supervisorDir, 'usage-snapshot.json');
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify({
      fivehour, sources, writtenAt: new Date(now).toISOString(),
    }), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, file);
    return true;
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
    return false;
  }
}
