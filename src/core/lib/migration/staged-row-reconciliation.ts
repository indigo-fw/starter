import { TRPCError } from '@trpc/server';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

export type StagedRow = Readonly<Record<string, unknown>>;
export type StagedRowDecision =
  | { action: 'insert' | 'update' | 'unchanged' }
  | {
      action: 'hold';
      reason:
        | 'source_missing'
        | 'native_missing'
        | 'native_collision'
        | 'native_changed'
        | 'lineage_changed';
    };

/** Bounded canonical JSON encoding. Array order and string/number distinctions remain significant. */
export function stagedSnapshotJson(
  input: unknown,
  maximumBytes = 128 * 1024 * 1024
): string {
  const invalid = (): never => {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Bounded canonical JSON staging evidence required',
    });
  };
  try {
    z.number()
      .int()
      .min(1)
      .max(256 * 1024 * 1024)
      .parse(maximumBytes);
    const encoded = JSON.stringify(input, (_key, value: unknown) => {
      if (
        value === undefined ||
        typeof value === 'function' ||
        typeof value === 'symbol' ||
        typeof value === 'bigint' ||
        (typeof value === 'number' && !Number.isFinite(value))
      )
        invalid();
      if (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
      ) {
        if (![Object.prototype, null].includes(Object.getPrototypeOf(value)))
          invalid();
        return Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        );
      }
      return value;
    });
    if (!encoded || Buffer.byteLength(encoded) > maximumBytes) invalid();
    return encoded;
  } catch {
    return invalid();
  }
}

/** Fingerprints exactly the same bounded canonical JSON used for protected snapshot retention. */
export function stagedSnapshotDigest(
  input: unknown,
  maximumBytes = 128 * 1024 * 1024
): string {
  return createHash('sha256')
    .update(stagedSnapshotJson(input, maximumBytes))
    .digest('hex');
}

/** Exact, caller-normalized staging rows only. This is a decision, never write or ownership authority. */
export function reconcileStagedRow(input: {
  before: StagedRow | null;
  actual: StagedRow | null;
  after: StagedRow | null;
  immutable: readonly string[];
}): StagedRowDecision {
  const immutable = z
    .array(z.string().min(1).max(128))
    .min(1)
    .max(64)
    .parse(input.immutable);
  if (new Set(immutable).size !== immutable.length)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Unique immutable staging fields required',
    });
  for (const row of [input.before, input.actual, input.after]) {
    if (row === null) continue;
    if (
      Object.getPrototypeOf(row) !== Object.prototype ||
      Object.keys(row).length > 256 ||
      Buffer.byteLength(JSON.stringify(row)) > 2 * 1024 * 1024
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Bounded normalized staging rows required',
      });
    if (immutable.some((field) => !Object.hasOwn(row, field)))
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Complete immutable staging fields required',
      });
  }
  if (input.after === null) return { action: 'hold', reason: 'source_missing' };
  if (input.before === null)
    return input.actual === null
      ? { action: 'insert' }
      : { action: 'hold', reason: 'native_collision' };
  if (input.actual === null)
    return { action: 'hold', reason: 'native_missing' };
  if (
    immutable.some(
      (field) => !isDeepStrictEqual(input.before?.[field], input.after?.[field])
    )
  )
    return { action: 'hold', reason: 'lineage_changed' };
  if (!isDeepStrictEqual(input.before, input.actual))
    return { action: 'hold', reason: 'native_changed' };
  return {
    action: isDeepStrictEqual(input.before, input.after)
      ? 'unchanged'
      : 'update',
  };
}
