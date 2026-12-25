import { stagedSnapshotDigest } from './staged-row-reconciliation';
import { TRPCError } from '@trpc/server';
import { createHash } from 'node:crypto';
import { isProxy } from 'node:util/types';
import { z } from 'zod';

const legacyEncodingRequired = Symbol('legacyEncodingRequired');
const maximum = z
  .number()
  .int()
  .min(1)
  .max(256 * 1024 * 1024);

function arrayIndex(key: string): number | null {
  const index = Number(key);
  return Number.isInteger(index) &&
    index >= 0 &&
    index < 4294967295 &&
    String(index) === key
    ? index
    : null;
}

function canonicalKeys(value: object): string[] {
  // JSON enumeration places array-index keys first, even after a lexical sort.
  return Object.keys(value).sort((a, b) => {
    const left = arrayIndex(a),
      right = arrayIndex(b);
    if (left !== null) return right === null ? -1 : left - right;
    if (right !== null) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function requiresLegacyToJson(value: object): boolean {
  let current: object | null = value;
  while (current !== null) {
    if (isProxy(current)) return true;
    const descriptor = Object.getOwnPropertyDescriptor(current, 'toJSON');
    if (descriptor)
      return (
        !Object.hasOwn(descriptor, 'value') ||
        typeof descriptor.value === 'function'
      );
    current = Object.getPrototypeOf(current) as object | null;
  }
  return false;
}

/**
 * Hashes the exact stagedSnapshotJson bytes in bounded fragments for inert JSON
 * data. Callback-bearing, proxy, sparse and deep inputs use the original encoder,
 * without first invoking their callbacks. This does not change retained JSON.
 */
export function incrementalStagedSnapshotDigest(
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
    maximum.parse(maximumBytes);
    const hash = createHash('sha256'),
      ancestors = new Set<object>();
    let pending = '',
      pendingBytes = 0,
      bytes = 0;
    function emit(token: string) {
      const size = Buffer.byteLength(token);
      bytes += size;
      // Preserve legacy callback behavior even when a later property exceeds the bound.
      if (bytes > maximumBytes) throw legacyEncodingRequired;
      pending += token;
      pendingBytes += size;
      if (pendingBytes >= 64 * 1024) {
        hash.update(pending);
        pending = '';
        pendingBytes = 0;
      }
    }
    function visit(value: unknown, depth: number): void {
      if (
        value === null ||
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value))
      ) {
        emit(JSON.stringify(value));
        return;
      }
      if (
        typeof value !== 'object' ||
        isProxy(value) ||
        depth > 128 ||
        ancestors.has(value) ||
        requiresLegacyToJson(value)
      )
        throw legacyEncodingRequired;
      const array = Array.isArray(value);
      if (
        !array &&
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))
      )
        throw legacyEncodingRequired;
      ancestors.add(value);
      try {
        if (array) {
          const length = Object.getOwnPropertyDescriptor(value, 'length');
          if (!length || !Object.hasOwn(length, 'value'))
            throw legacyEncodingRequired;
          const count: unknown = length.value;
          if (typeof count !== 'number') throw legacyEncodingRequired;
          emit('[');
          for (let index = 0; index < count; index++) {
            const item = Object.getOwnPropertyDescriptor(value, String(index));
            if (!item || !Object.hasOwn(item, 'value'))
              throw legacyEncodingRequired;
            if (index > 0) emit(',');
            visit(item.value as unknown, depth + 1);
          }
          emit(']');
        } else {
          emit('{');
          let first = true;
          for (const key of canonicalKeys(value)) {
            const item = Object.getOwnPropertyDescriptor(value, key);
            if (!item || !Object.hasOwn(item, 'value'))
              throw legacyEncodingRequired;
            if (!first) emit(',');
            first = false;
            emit(JSON.stringify(key));
            emit(':');
            visit(item.value as unknown, depth + 1);
          }
          emit('}');
        }
      } finally {
        ancestors.delete(value);
      }
    }
    visit(input, 0);
    hash.update(pending);
    return hash.digest('hex');
  } catch (error) {
    if (error === legacyEncodingRequired)
      return stagedSnapshotDigest(input, maximumBytes);
    return invalid();
  }
}
