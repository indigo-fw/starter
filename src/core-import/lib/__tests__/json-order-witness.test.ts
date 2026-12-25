import { jsonOrderWitness } from '../json-order-witness';
import { describe, expect, it } from 'vitest';

describe('JSON source-order witness', () => {
  it('changes object order recursively while preserving values and array chronology', () => {
    const value = { a: 1, z: { a: 2, z: 3 }, list: [{ a: 4, z: 5 }, 9] };
    const witness = { z: { z: 0, a: 0 }, list: [{ z: 0, a: 0 }, 0], a: 0 };
    const result = jsonOrderWitness(value, witness);
    expect(result).toEqual(value);
    expect(JSON.stringify(result)).toBe(
      '{"z":{"z":3,"a":2},"list":[{"z":5,"a":4},9],"a":1}'
    );
    expect(Object.keys(value)).toEqual(['a', 'z', 'list']);
  });
  it('preserves unmatched old keys and never copies witness values', () => {
    expect(
      JSON.stringify(
        jsonOrderWitness(
          { old: 'retained', a: 'before' },
          { a: 'after', added: 'not copied' }
        )
      )
    ).toBe('{"a":"before","old":"retained"}');
  });
  it('keeps string BIGINTs exact and null/primitive type changes separate', () => {
    expect(
      jsonOrderWitness(
        { id: '9007199254740993', old: null },
        { old: 'new', id: 1 }
      )
    ).toEqual({ id: '9007199254740993', old: null });
  });
  it('handles an own __proto__ property without modifying prototypes', () => {
    const raw: unknown = JSON.parse('{"__proto__":{"safe":true},"x":1}');
    const result = jsonOrderWitness(raw, raw);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(JSON.stringify(result)).toBe('{"__proto__":{"safe":true},"x":1}');
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  });
  it.each([NaN, Infinity, undefined, new Date(), new Map(), () => 0])(
    'refuses a non-JSON value %#',
    (value) => {
      expect(() => jsonOrderWitness(value, null)).toThrow();
      expect(() => jsonOrderWitness(null, value)).toThrow();
    }
  );
  it('refuses accessors without invoking them', () => {
    let calls = 0;
    const value = {
      get secret() {
        calls++;
        return 'never';
      },
    };
    expect(() => jsonOrderWitness(value, {})).toThrow('data properties');
    expect(calls).toBe(0);
  });
  it('refuses array accessors and holes without evaluating an accessor', () => {
    let calls = 0;
    const value: unknown[] = [];
    Object.defineProperty(value, '0', {
      get() {
        calls++;
        return 'never';
      },
    });
    expect(() => jsonOrderWitness(value, [])).toThrow('array data properties');
    expect(calls).toBe(0);
    expect(() => jsonOrderWitness(Array(2), [])).toThrow(
      'array data properties'
    );
  });
  it('refuses cyclic or excessively deep records', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => jsonOrderWitness(cycle, {})).toThrow('structural bounds');
  });
  it('refuses oversized records and bytes', () => {
    expect(() =>
      jsonOrderWitness(
        Object.fromEntries(
          Array.from({ length: 10001 }, (_, i) => ['key' + i, 0])
        ),
        {}
      )
    ).toThrow('structural bound');
    expect(() =>
      jsonOrderWitness('x'.repeat(4 * 1024 * 1024 + 1), null)
    ).toThrow('byte bound');
  });
});
