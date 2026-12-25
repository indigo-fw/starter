import { createOwnedImmutableSnapshots } from '../owned-immutable-snapshots';
import { expect, it } from 'vitest';

it('seals every owned JSON node and matches only this exact weak identity and context', () => {
  const registry = createOwnedImmutableSnapshots<object>();
  const shared = { nested: ['hello', null, 1, true] },
    value = { a: shared, b: shared };
  expect(registry.retainOwned(value, 'scope:1')).toBe(value);
  for (const node of [value, shared, shared.nested])
    expect(Object.isFrozen(node)).toBe(true);
  expect(Reflect.set(shared.nested, '0', 'changed')).toBe(false);
  expect(shared.nested[0]).toBe('hello');
  expect(registry.matches(value, 'scope:1')).toBe(true);
  expect(registry.matches(value, 'scope:2')).toBe(false);
  expect(registry.matches(Object.freeze({ ...value }), 'scope:1')).toBe(false);
  expect(createOwnedImmutableSnapshots().matches(value, 'scope:1')).toBe(false);
  expect(registry.retainOwned(value, 'scope:1')).toBe(value);
  expect(() => registry.retainOwned(value, 'scope:2')).toThrow(
    'context cannot change'
  );
});

it('declines getters, callbacks and proxies without invoking them or freezing part of the graph', () => {
  const registry = createOwnedImmutableSnapshots<object>();
  let calls = 0;
  for (const unsupported of [
    {
      get field() {
        calls++;
        return 1;
      },
    },
    {
      toJSON() {
        calls++;
        return {};
      },
    },
    new Proxy(
      {},
      {
        ownKeys() {
          calls++;
          return [];
        },
      }
    ),
  ]) {
    const child = { mutable: true },
      value = { child, unsupported };
    expect(registry.retainOwned(value, 'one')).toBe(value);
    expect(registry.matches(value, 'one')).toBe(false);
    expect(Object.isFrozen(value)).toBe(false);
    expect(Object.isFrozen(child)).toBe(false);
  }
  expect(calls).toBe(0);
});

it('leaves exotic, sparse, cyclic, symbol and hidden data to ordinary validation', () => {
  const registry = createOwnedImmutableSnapshots<object>();
  const cycle: { self?: object } = {};
  cycle.self = cycle;
  const hidden = {};
  Object.defineProperty(hidden, 'hidden', { value: 1 });
  const values = [
    Object.prototype,
    Array.prototype,
    new Date(),
    new Map(),
    Buffer.from('x'),
    Object.create({ inherited: 1 }) as object,
    [1, , 2],
    cycle,
    { [Symbol('private')]: 1 },
    hidden,
    { n: NaN },
    { n: Infinity },
    { missing: undefined },
    { n: BigInt(1) },
    { callback: () => 1 },
    Object.assign([1], { extra: 2 }),
  ];
  for (const value of values) {
    expect(registry.retainOwned(value, 'one')).toBe(value);
    expect(registry.matches(value, 'one')).toBe(false);
    expect(Object.isFrozen(value)).toBe(false);
  }
});

it('declines a complete over-budget graph before freezing any node', () => {
  for (const options of [
    { maximumNodes: 2 },
    { maximumProperties: 2 },
    { maximumDepth: 1 },
  ]) {
    const registry = createOwnedImmutableSnapshots<object>(options),
      value = { a: { b: { c: 1 } } };
    registry.retainOwned(value, 'one');
    expect(registry.matches(value, 'one')).toBe(false);
    expect(Object.isFrozen(value.a.b)).toBe(false);
  }
  for (const options of [
    { maximumNodes: 500001 },
    { maximumDepth: 129 },
    { maximumProperties: 10000001 },
  ])
    expect(() => createOwnedImmutableSnapshots(options)).toThrow();
});

it('accepts null-prototype JSON and never trusts an arbitrary already-frozen graph', () => {
  const registry = createOwnedImmutableSnapshots<object>(),
    value: object = Object.assign(Object.create(null), { value: [1, 2] });
  registry.retainOwned(value, 'one');
  expect(registry.matches(value, 'one')).toBe(true);
  expect(registry.matches(Object.freeze({ fake: true }), 'one')).toBe(false);
  for (const context of ['', 'x'.repeat(129)])
    expect(() => registry.retainOwned({}, context)).toThrow();
  for (const value of [null, 1, 'one', undefined])
    expect(registry.matches(value, 'one')).toBe(false);
});

it('declines prototype serializers without calling them and stops matching if one appears later', () => {
  const registry = createOwnedImmutableSnapshots<object>(),
    value = { value: [1] };
  registry.retainOwned(value, 'one');
  let calls = 0;
  try {
    Object.defineProperty(Object.prototype, 'toJSON', {
      value: () => {
        calls++;
        return {};
      },
      configurable: true,
    });
    expect(registry.matches(value, 'one')).toBe(false);
    const fresh = { value: [1] };
    registry.retainOwned(fresh, 'one');
    expect(Object.isFrozen(fresh)).toBe(false);
    expect(registry.matches(fresh, 'one')).toBe(false);
  } finally {
    Reflect.deleteProperty(Object.prototype, 'toJSON');
  }
  expect(calls).toBe(0);
  expect(registry.matches(value, 'one')).toBe(true);
});

it('disables retained validation when the JSON encoder changes without invoking the replacement', () => {
  const registry = createOwnedImmutableSnapshots<object>(),
    value = { list: [1, 2] };
  registry.retainOwned(value, 'one');
  const stringify = JSON.stringify;
  let calls = 0;
  try {
    JSON.stringify = () => {
      calls++;
      return '{}';
    };
    expect(registry.matches(value, 'one')).toBe(false);
    const fresh = { list: [1] };
    registry.retainOwned(fresh, 'one');
    expect(Object.isFrozen(fresh)).toBe(false);
  } finally {
    JSON.stringify = stringify;
  }
  expect(calls).toBe(0);
  expect(registry.matches(value, 'one')).toBe(true);
});
