import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export type SchemaCheck =
  | { ok: true }
  | { ok: false; reason: 'unavailable' | 'failed' | 'empty' | 'diagnostic' };

/** Local metadata only: never download a tool or use an unbounded shell subprocess. */
export function checkLocalDrizzleSchema(
  root: string,
  timeoutMs = 5000
): SchemaCheck {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000)
    throw new RangeError('Invalid schema-check deadline');
  const command = resolve(root, 'node_modules/drizzle-kit/bin.cjs');
  if (!existsSync(command)) return { ok: false, reason: 'unavailable' };
  try {
    const output = execFileSync('node', [command, 'check'], {
      cwd: root,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!output) return { ok: false, reason: 'empty' };
    if (/\berror\b/i.test(output)) return { ok: false, reason: 'diagnostic' };
    return { ok: true };
  } catch {
    return { ok: false, reason: 'failed' };
  }
}
