import { incrementalJsonByteLength } from '../incremental-json-byte-length';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

const native = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

it('matches compact native byte sizes, escaping and exact byte-bound decisions', () => {
  const values: unknown[] = [
    null,
    true,
    false,
    0,
    -0,
    1e30,
    1e-8,
    '',
    '\u0000\n"\\😀\ud800\udfff',
    {
      '10': 'ten',
      '2': 'two',
      '01': 'one',
      '4294967295': 'ordinary',
      '4294967294': 'index',
      a: ['😀', null],
    },
    Object.assign(Object.create(null) as Record<string, unknown>, {
      z: 2,
      a: 1,
    }),
    JSON.parse('{"__proto__":{"x":1},"constructor":"own"}') as unknown,
  ];
  for (const value of values) {
    const expected = native(value);
    expect(incrementalJsonByteLength(value)).toBe(expected);
    for (const maximum of [expected - 1, expected, expected + 1])
      expect(incrementalJsonByteLength(value) > maximum).toBe(
        expected > maximum
      );
  }
});

it('matches deterministic nested graphs and repeated references without mutation', () => {
  let state = 7319;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  function value(depth: number): unknown {
    const choice = random() % (depth > 4 ? 4 : 6);
    if (choice === 0) return null;
    if (choice === 1) return random() / 13;
    if (choice === 2) return '😀\ud800\\' + random();
    if (choice === 3) return random() % 2 === 0;
    const children = Array.from({ length: random() % 7 }, () =>
      value(depth + 1)
    );
    return choice === 4
      ? children
      : Object.fromEntries(
          children.map((item, index) => [String(index) + random(), item])
        );
  }
  for (let index = 0; index < 300; index++) {
    const raw = value(0),
      before = JSON.stringify(raw);
    expect(incrementalJsonByteLength(raw)).toBe(native(raw));
    expect(JSON.stringify(raw)).toBe(before);
  }
  const shared = { text: 'same 😀', nested: [1, 2] };
  expect(incrementalJsonByteLength([shared, shared])).toBe(
    native([shared, shared])
  );
});

it('preserves native omissions, sparse arrays, nonfinite values and exotic serialization', () => {
  const sparse = Array(4) as unknown[];
  sparse[2] = 'value';
  const values: unknown[] = [
    NaN,
    Infinity,
    -Infinity,
    { value: undefined, fn: () => 1, symbol: Symbol('x') },
    [undefined, () => 1, Symbol('x')],
    sparse,
    new Date('2026-11-07T00:00:00Z'),
    Buffer.from('😀'),
    new String('text'),
    new Number(5),
    new Boolean(false),
    new Uint8Array([1, 2]),
    runInNewContext('({a:1,b:[2,3]})') as unknown,
    runInNewContext('[1,2,3]') as unknown,
  ];
  for (const value of values)
    expect(incrementalJsonByteLength(value)).toBe(native(value));
});

it('invokes getters and serializers exactly once through native fallback, in native order', () => {
  function scenario() {
    const calls: string[] = [];
    const input = {
      first: 'inert',
      get later() {
        calls.push('get');
        return {
          toJSON(key: string) {
            calls.push('json:' + key);
            return ['😀', 3];
          },
        };
      },
      last: 'tail',
    };
    return { input, calls };
  }
  const left = scenario(),
    right = scenario();
  expect(incrementalJsonByteLength(left.input)).toBe(native(right.input));
  expect(left.calls).toEqual(right.calls);
  expect(left.calls).toEqual(['get', 'json:later']);
  const thrown = new TypeError('Synthetic getter refusal');
  let count = 0;
  const input = {
    get value() {
      count++;
      throw thrown;
    },
  };
  expect(() => incrementalJsonByteLength(input)).toThrow(thrown);
  expect(count).toBe(1);
});

it('preserves proxy operations and inherited toJSON behavior without pre-invoking traps', () => {
  function scenario() {
    const calls: string[] = [];
    const input = new Proxy(
      { a: 1 },
      {
        get(target, key, receiver) {
          calls.push('get:' + String(key));
          return Reflect.get(target, key, receiver);
        },
        ownKeys(target) {
          calls.push('keys');
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, key) {
          calls.push('descriptor:' + String(key));
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      }
    );
    return { input, calls };
  }
  const left = scenario(),
    right = scenario();
  expect(incrementalJsonByteLength(left.input)).toBe(native(right.input));
  expect(left.calls).toEqual(right.calls);
  let calls = 0;
  const input = Object.assign(
    Object.create({
      toJSON() {
        calls++;
        return 'inherited';
      },
    }) as Record<string, unknown>,
    { a: 1 }
  );
  expect(incrementalJsonByteLength(input)).toBe(native('inherited'));
  expect(calls).toBe(1);
});

it('preserves native errors for cycles, bigint, undefined roots and revoked proxies', () => {
  const cycle: { self?: unknown } = {};
  cycle.self = cycle;
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const value of [
    undefined,
    () => 1,
    Symbol('x'),
    BigInt(1),
    { a: BigInt(1) },
    cycle,
    revoked.proxy,
  ]) {
    let expected: unknown;
    try {
      native(value);
    } catch (error) {
      expected = error;
    }
    expect(expected).toBeInstanceOf(Error);
    try {
      incrementalJsonByteLength(value);
      throw new Error('Expected native refusal');
    } catch (error) {
      expect(error).toBeInstanceOf((expected as Error).constructor);
      expect((error as Error).message).toBe((expected as Error).message);
    }
  }
});

it('falls back for deep graphs and counts a complete multi-megabyte graph exactly', () => {
  let deep: unknown = { end: true };
  for (let index = 0; index < 200; index++) deep = { child: deep };
  expect(incrementalJsonByteLength(deep)).toBe(native(deep));
  const graph = Array.from({ length: 6000 }, (_, index) => ({
    id: index,
    body: ('😀\\\n' + index).repeat(50),
    nested: { a: true, b: null },
  }));
  expect(native(graph)).toBeGreaterThan(1024 * 1024);
  expect(incrementalJsonByteLength(graph)).toBe(native(graph));
});
