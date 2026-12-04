import { timingSafeEqual } from 'node:crypto';

export function tokenEquals(supplied: unknown, token: string): boolean {
  if (typeof supplied !== 'string') return false;
  const suppliedBytes = Buffer.from(supplied);
  const tokenBytes = Buffer.from(token);
  return suppliedBytes.length === tokenBytes.length && timingSafeEqual(suppliedBytes, tokenBytes);
}
