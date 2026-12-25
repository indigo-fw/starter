import { incrementalStagedSnapshotDigest } from '../incremental-snapshot-digest';
import {
  stagedSnapshotDigest,
  stagedSnapshotJson,
} from '../staged-row-reconciliation';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

it('preserves numeric key enumeration, Unicode escaping and exact UTF8 byte bounds', () => {
  const values: unknown[] = [
    null,
    true,
    false,
    0,
    -0,
    1e30,
    1e-8,
    '\u0000\n"\\😀\ud800\udfff',
    {
      '10': 'ten',
      '2': 'two',
      '01': 'one',
      '-0': 0,
      '4294967295': 'ordinary',
      '4294967294': 'index',
      a: ['😀', null],
    },
    Object.assign(Object.create(null) as Record<string, unknown>, {
      z: 2,
      a: 1,
    }),
    JSON.parse('{"__proto__":{"z":1},"constructor":"own"}') as unknown,
  ];
  for (const value of values) {
    const encoded = stagedSnapshotJson(value),
      size = Buffer.byteLength(encoded);
    expect(incrementalStagedSnapshotDigest(value, size)).toBe(
      createHash('sha256').update(encoded).digest('hex')
    );
    if (size > 1)
      expect(() => incrementalStagedSnapshotDigest(value, size - 1)).toThrow();
  }
});

it('matches canonical digests across deterministic nested data and repeated references', () => {
  let state = 275921;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  function value(depth: number): unknown {
    const choice = random() % (depth > 4 ? 4 : 6);
    if (choice === 0) return null;
    if (choice === 1) return random() / 13;
    if (choice === 2) return '😀\ud800\\' + random();
    if (choice === 3) return random() % 2 === 0;
    const values = Array.from({ length: random() % 7 }, () => value(depth + 1));
    return choice === 4
      ? values
      : Object.fromEntries(
          values.map((item, index) => [
            String(random() % 20) + ':' + index,
            item,
          ])
        );
  }
  for (let index = 0; index < 1000; index++) {
    const input = value(0);
    expect(incrementalStagedSnapshotDigest(input)).toBe(
      stagedSnapshotDigest(input)
    );
  }
  const shared = { z: 1, a: ['same'] };
  expect(incrementalStagedSnapshotDigest([shared, shared])).toBe(
    stagedSnapshotDigest([shared, shared])
  );
});

it('uses the legacy callback behavior exactly once, including keys and getter ordering', () => {
  const factories: Array<(calls: string[]) => unknown> = [
    (calls) => ({
      get z() {
        calls.push('get-z');
        return 1;
      },
      get a() {
        calls.push('get-a');
        return {
          toJSON(key: string) {
            calls.push('json-' + key);
            return 'ok';
          },
        };
      },
    }),
    (calls) => ({
      x: {
        toJSON(key: string) {
          calls.push('json-' + key);
          return { z: 1, a: 2 };
        },
      },
    }),
    (calls) =>
      Object.defineProperty({ x: 1 }, 'toJSON', {
        get() {
          calls.push('get-json');
          return (key: string) => {
            calls.push('json-' + key);
            return [3];
          };
        },
      }),
    (calls) =>
      new Proxy(
        { z: 1, a: 2 },
        {
          get(target, key, receiver) {
            calls.push('get-' + String(key));
            return Reflect.get(target, key, receiver);
          },
          ownKeys(target) {
            calls.push('keys');
            return Reflect.ownKeys(target);
          },
        }
      ),
    (calls) => {
      const input = [1, 2];
      Object.defineProperty(input, '1', {
        get() {
          calls.push('array-get');
          return 4;
        },
      });
      return input;
    },
    (calls) =>
      Object.assign(() => 1, {
        toJSON(key: string) {
          calls.push('function-' + key);
          return 'callable';
        },
      }),
  ];
  for (const factory of factories) {
    const originalCalls: string[] = [],
      incrementalCalls: string[] = [];
    expect(incrementalStagedSnapshotDigest(factory(incrementalCalls))).toBe(
      stagedSnapshotDigest(factory(originalCalls))
    );
    expect(incrementalCalls).toEqual(originalCalls);
  }
});

it('preserves callback evaluation on over-budget input without admitting extra bytes', () => {
  const factories: Array<(calls: string[]) => unknown> = [
    (calls) => ({
      a: 'large'.repeat(50),
      get z() {
        calls.push('late-get');
        return 1;
      },
    }),
    (calls) => ({
      a: 'large'.repeat(50),
      z: {
        toJSON(key: string) {
          calls.push(key);
          return 'late';
        },
      },
    }),
  ];
  for (const factory of factories) {
    const originalCalls: string[] = [],
      incrementalCalls: string[] = [];
    expect(() => stagedSnapshotDigest(factory(originalCalls), 16)).toThrow();
    expect(() =>
      incrementalStagedSnapshotDigest(factory(incrementalCalls), 16)
    ).toThrow();
    expect(incrementalCalls).toEqual(originalCalls);
  }
});

it('retains existing treatment of native serializers, cross-realm arrays and deep data', () => {
  let deep: unknown = 'leaf';
  for (let index = 0; index < 180; index++) deep = { nested: deep };
  const values: unknown[] = [
    new Date('2020-01-01T00:00:00Z'),
    Buffer.from([0, 2, 255]),
    runInNewContext('[1, ["unicode", 3]]') as unknown,
    deep,
  ];
  class Rows extends Array<unknown> {}
  values.push(new Rows(1, { z: 2, a: 3 }));
  for (const value of values)
    expect(incrementalStagedSnapshotDigest(value)).toBe(
      stagedSnapshotDigest(value)
    );
});

it('refuses cycles, holes, invalid values and invalid bounds without changing the error contract', () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const bad: unknown[] = [
    cyclic,
    new Array(2),
    { x: undefined },
    NaN,
    Infinity,
    BigInt(2),
    Symbol('bad'),
    () => 1,
    new Map(),
    { x: new Set() },
  ];
  for (const value of bad) {
    expect(() => stagedSnapshotDigest(value)).toThrow(
      'Bounded canonical JSON staging evidence required'
    );
    expect(() => incrementalStagedSnapshotDigest(value)).toThrow(
      'Bounded canonical JSON staging evidence required'
    );
  }
  for (const limit of [0, -1, 1.5, NaN, Infinity, 256 * 1024 ** 2 + 1])
    expect(() => incrementalStagedSnapshotDigest(null, limit)).toThrow();
});

it('hashes a large complete graph across many fragment boundaries', () => {
  const rows = Array.from({ length: 15000 }, (_, index) => ({
    id: String(index),
    source_payload: {
      text: 'synthetic😀'.repeat(40),
      timestamp: '2020-01-01 00:00:00.123456',
    },
    owner: 'unchanged',
  }));
  expect(incrementalStagedSnapshotDigest(rows)).toBe(
    stagedSnapshotDigest(rows)
  );
});
