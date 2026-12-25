import { TRPCError } from '@trpc/server';
import { isProxy } from 'node:util/types';
import { z } from 'zod';

const limitsSchema = z
  .object({
    maximumNodes: z.number().int().min(1).max(500000),
    maximumProperties: z.number().int().min(1).max(10000000),
    maximumDepth: z.number().int().min(1).max(128),
  })
  .strict();
const contextSchema = z.string().min(1).max(128);
const unsupported = Symbol('unsupportedOwnedSnapshot');
const nativeStringify = JSON.stringify;

function plainPrototypes() {
  return (
    JSON.stringify === nativeStringify &&
    Object.getPrototypeOf(Object.prototype) === null &&
    Object.getPrototypeOf(Array.prototype) === Object.prototype &&
    !Object.hasOwn(Object.prototype, 'toJSON') &&
    !Object.hasOwn(Array.prototype, 'toJSON')
  );
}

/** Trusted loaders may seal their exclusively owned, already validated JSON graphs. Weak identities cannot validate a fresh graph or authorize database work. */
export function createOwnedImmutableSnapshots<Snapshot extends object>(
  options: Partial<z.infer<typeof limitsSchema>> = {}
) {
  const limits = limitsSchema.parse({
    maximumNodes: 500000,
    maximumProperties: 10000000,
    maximumDepth: 128,
    ...options,
  });
  // Weak keys do not extend the graph lifetime or keep a process-wide row cache.
  const identities = new WeakMap<object, string>();
  return Object.freeze({
    matches(value: unknown, context: string): value is Snapshot {
      return (
        typeof value === 'object' &&
        value !== null &&
        identities.get(value) === context &&
        plainPrototypes()
      );
    },
    retainOwned(value: Snapshot, context: string): Snapshot {
      contextSchema.parse(context);
      const prior = identities.get(value);
      if (prior !== undefined) {
        if (prior !== context)
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Owned immutable snapshot context cannot change',
          });
        return value;
      }
      const nodes: object[] = [],
        seen = new WeakSet<object>(),
        active = new WeakSet<object>();
      let properties = 0;
      function visit(input: unknown, depth: number): void {
        if (
          input === null ||
          typeof input === 'string' ||
          typeof input === 'boolean' ||
          (typeof input === 'number' && Number.isFinite(input))
        )
          return;
        if (
          typeof input !== 'object' ||
          isProxy(input) ||
          input === Object.prototype ||
          input === Array.prototype ||
          depth > limits.maximumDepth ||
          active.has(input)
        )
          throw unsupported;
        if (seen.has(input)) return;
        const array = Array.isArray(input),
          prototype: unknown = Object.getPrototypeOf(input);
        if (
          (array && prototype !== Array.prototype) ||
          (!array && prototype !== Object.prototype && prototype !== null)
        )
          throw unsupported;
        if (Object.getOwnPropertySymbols(input).length) throw unsupported;
        if (nodes.length >= limits.maximumNodes) throw unsupported;
        seen.add(input);
        active.add(input);
        nodes.push(input);
        const keys = Object.getOwnPropertyNames(input);
        properties += keys.length;
        if (properties > limits.maximumProperties) throw unsupported;
        if (array) {
          const descriptor = Object.getOwnPropertyDescriptor(input, 'length');
          const length: unknown = descriptor?.value;
          if (
            !descriptor ||
            !Object.hasOwn(descriptor, 'value') ||
            typeof length !== 'number' ||
            keys.length !== length + 1
          )
            throw unsupported;
          for (let index = 0; index < length; index++) {
            const item = Object.getOwnPropertyDescriptor(input, String(index));
            if (!item || !Object.hasOwn(item, 'value') || !item.enumerable)
              throw unsupported;
            visit(item.value as unknown, depth + 1);
          }
        } else {
          for (const key of keys) {
            const item = Object.getOwnPropertyDescriptor(input, key);
            if (!item || !Object.hasOwn(item, 'value') || !item.enumerable)
              throw unsupported;
            visit(item.value as unknown, depth + 1);
          }
        }
        active.delete(input);
      }
      try {
        if (!plainPrototypes()) return value;
        visit(value, 0);
      } catch (error) {
        if (error !== unsupported) throw error;
        return value;
      }
      // Inspect the complete graph before freezing any node, so unsupported data
      // keeps the caller's ordinary validation and mutation behavior.
      for (let index = nodes.length - 1; index >= 0; index--) {
        const node = nodes[index];
        if (node) Object.freeze(node);
      }
      identities.set(value, context);
      return value;
    },
  });
}
