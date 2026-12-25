import { incrementalJsonSnapshotDigest } from '../incremental-json-byte-length';
import { incrementalStagedSnapshotDigest } from '../incremental-snapshot-digest';
import { expect, it } from 'vitest';

const previous = (value: unknown, maximumBytes = 128 * 1024 * 1024) =>
  incrementalStagedSnapshotDigest(
    JSON.parse(JSON.stringify(value)) as unknown,
    maximumBytes
  );

it('preserves the complete normalized canonical digest and exact byte bounds', () => {
  const values: unknown[] = [
    null,
    true,
    0,
    -0,
    1e30,
    '😀\ud800\\\n',
    { '10': 10, '2': 2, z: ['😀', null], a: { b: true } },
    { value: undefined, ignored: () => 1, nan: NaN, inf: Infinity },
    [undefined, NaN, () => 1],
    new Date('2026-11-07T00:00:00Z'),
    Buffer.from('😀'),
  ];
  for (const value of values) {
    const normalized = JSON.parse(JSON.stringify(value)) as unknown;
    const size = Buffer.byteLength(JSON.stringify(normalized));
    expect(incrementalJsonSnapshotDigest(value)).toBe(previous(value));
    expect(incrementalJsonSnapshotDigest(value, size)).toBe(
      previous(value, size)
    );
    if (size > 1)
      expect(() => incrementalJsonSnapshotDigest(value, size - 1)).toThrow();
  }
});

it('matches deterministic JSON graphs and leaves repeated references unchanged', () => {
  const shared = { body: 'Synthetic 😀\\\n', nested: [1, null] };
  for (let index = 0; index < 100; index++) {
    const input = {
      z: [shared, shared],
      sequence: index,
      a: Array.from({ length: index % 9 }, (_, i) => ({
        value: i / 13,
        '2': false,
      })),
    };
    const before = JSON.stringify(input);
    expect(incrementalJsonSnapshotDigest(input)).toBe(previous(input));
    expect(JSON.stringify(input)).toBe(before);
  }
});

it('preserves getter and toJSON key/order/count behavior through a single native normalization', () => {
  function scenario() {
    const calls: string[] = [];
    const input = {
      a: 1,
      get later() {
        calls.push('getter');
        return {
          toJSON(key: string) {
            calls.push('json:' + key);
            return { z: undefined, a: '😀' };
          },
        };
      },
    };
    return { input, calls };
  }
  for (const maximum of [1, 1000]) {
    const left = scenario(),
      right = scenario();
    function result(run: () => string) {
      try {
        return run();
      } catch (error) {
        return {
          name: (error as Error).name,
          message: (error as Error).message,
        };
      }
    }
    expect(
      result(() => incrementalJsonSnapshotDigest(left.input, maximum))
    ).toEqual(result(() => previous(right.input, maximum)));
    expect(left.calls).toEqual(right.calls);
    expect(left.calls).toEqual(['getter', 'json:later']);
  }
});

it('keeps native failures before digest validation and propagates the same callback error', () => {
  const failure = new TypeError('Synthetic serializer refusal');
  let calls = 0;
  const input = {
    toJSON() {
      calls++;
      throw failure;
    },
  };
  expect(() => incrementalJsonSnapshotDigest(input, 0)).toThrow(failure);
  expect(calls).toBe(1);
  const cycle: { self?: unknown } = {};
  cycle.self = cycle;
  for (const value of [undefined, BigInt(1), cycle]) {
    function error(run: () => string) {
      try {
        run();
        return null;
      } catch (caught) {
        return {
          name: (caught as Error).name,
          message: (caught as Error).message,
        };
      }
    }
    expect(error(() => incrementalJsonSnapshotDigest(value, 0))).toEqual(
      error(() => previous(value, 0))
    );
  }
});

it('preserves a complete multi-megabyte source fingerprint', () => {
  const input = {
    messages: Array.from({ length: 6000 }, (_, id) => ({
      id,
      text: ('Synthetic 😀\\' + id).repeat(30),
      nullable: null,
    })),
    owner: { id: '7' },
  };
  expect(Buffer.byteLength(JSON.stringify(input))).toBeGreaterThan(1024 * 1024);
  expect(incrementalJsonSnapshotDigest(input)).toBe(previous(input));
});

it('does not expose ignored array map/species hooks on canonical bound failures', () => {
  let mapCalls = 0;
  const input = Object.assign(['inert', '😀'], {
    map() {
      mapCalls++;
      throw new TypeError('Ignored array map');
    },
  });
  expect(incrementalJsonSnapshotDigest(input)).toBe(previous(input));
  for (const maximum of [1, 0, NaN]) {
    function error(run: () => string) {
      try {
        run();
        return null;
      } catch (caught) {
        return {
          name: (caught as Error).name,
          message: (caught as Error).message,
        };
      }
    }
    expect(error(() => incrementalJsonSnapshotDigest(input, maximum))).toEqual(
      error(() => previous(input, maximum))
    );
  }
  expect(mapCalls).toBe(0);
});
