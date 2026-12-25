import { incrementalStagedSnapshotDigest } from './incremental-snapshot-digest';
import { constants } from 'node:buffer';
import { isProxy } from 'node:util/types';

const nativeRequired = Symbol('nativeJsonRequired');
const nativeStringify = JSON.stringify;
const fastMaximum = Number.isSafeInteger(constants.MAX_STRING_LENGTH)
  ? Math.min(256 * 1024 * 1024, constants.MAX_STRING_LENGTH)
  : 0;

function hasSerializer(value: object): boolean {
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

function inertJsonByteLength(input: unknown): number {
  const ancestors = new Set<object>();
  let bytes = 0;
  function add(size: number) {
    bytes += size;
    // Fallback keeps native length-limit errors and later callback behavior.
    if (bytes > fastMaximum) throw nativeRequired;
  }
  function visit(value: unknown, depth: number): void {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    ) {
      add(Buffer.byteLength(JSON.stringify(value)));
      return;
    }
    if (
      typeof value !== 'object' ||
      isProxy(value) ||
      depth > 128 ||
      ancestors.has(value) ||
      hasSerializer(value)
    )
      throw nativeRequired;
    const array = Array.isArray(value);
    if (
      !array &&
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    )
      throw nativeRequired;
    ancestors.add(value);
    try {
      if (array) {
        const descriptor = Object.getOwnPropertyDescriptor(value, 'length');
        if (!descriptor || !Object.hasOwn(descriptor, 'value'))
          throw nativeRequired;
        const length: unknown = descriptor.value;
        if (typeof length !== 'number') throw nativeRequired;
        add(2);
        for (let index = 0; index < length; index++) {
          const item = Object.getOwnPropertyDescriptor(value, String(index));
          if (!item || !Object.hasOwn(item, 'value')) throw nativeRequired;
          if (index) add(1);
          visit(item.value as unknown, depth + 1);
        }
      } else {
        add(2);
        let first = true;
        for (const key of Object.keys(value)) {
          const item = Object.getOwnPropertyDescriptor(value, key);
          if (!item || !Object.hasOwn(item, 'value')) throw nativeRequired;
          if (!first) add(1);
          first = false;
          add(Buffer.byteLength(JSON.stringify(key)) + 1);
          visit(item.value as unknown, depth + 1);
        }
      }
    } finally {
      ancestors.delete(value);
    }
  }
  visit(input, 0);
  return bytes;
}

/** Exact compact JSON.stringify UTF8 size. Inert JSON avoids a complete encoded string; native fallback preserves callbacks and errors. */
export function incrementalJsonByteLength(input: unknown): number {
  const native = () => Buffer.byteLength(JSON.stringify(input));
  if (JSON.stringify !== nativeStringify) return native();
  try {
    return inertJsonByteLength(input);
  } catch (error) {
    if (error !== nativeRequired) throw error;
    return native();
  }
}

/** Canonical digest after native JSON normalization, avoiding the round-trip copy only for inert JSON. No retained format or authority changes. */
export function incrementalJsonSnapshotDigest(
  input: unknown,
  maximumBytes = 128 * 1024 * 1024
): string {
  const native = () =>
    incrementalStagedSnapshotDigest(
      JSON.parse(JSON.stringify(input)) as unknown,
      maximumBytes
    );
  if (JSON.stringify !== nativeStringify) return native();
  let bytes: number;
  try {
    bytes = inertJsonByteLength(input);
  } catch (error) {
    if (error !== nativeRequired) throw error;
    return native();
  }
  // An over-bound canonical fallback must see normalized arrays, never an
  // original array's custom map/species behavior that native JSON would omit.
  if (
    !Number.isSafeInteger(maximumBytes) ||
    maximumBytes < 1 ||
    maximumBytes > 256 * 1024 * 1024 ||
    bytes > maximumBytes
  )
    return native();
  return incrementalStagedSnapshotDigest(input, maximumBytes);
}
