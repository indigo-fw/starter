import { buildImportInsert } from '../batch-insert';
import { describe, expect, it } from 'vitest';

describe('import insert statements', () => {
  it('keeps source values out of SQL and handles nulls and reordered columns', () => {
    const rows = [
      { id: 'first', name: "x');DROP TABLE users;--" },
      { name: null, id: 'second' },
    ];
    const result = buildImportInsert('users', rows, 'id');
    expect(result.query).toBe(
      'INSERT INTO "users" ("id","name") VALUES ($1,$2),($3,$4) ON CONFLICT ("id") DO NOTHING'
    );
    expect(result.values).toEqual(['first', rows[0]?.name, 'second', null]);
  });
  it.each(['users;DROP TABLE users', 'public.users', '"users"'])(
    'rejects unsafe identifiers %j',
    (table) => {
      expect(() => buildImportInsert(table, [{ id: 'one' }], 'id')).toThrow();
    }
  );
  it('rejects mismatched columns, missing conflict keys and unbounded batches', () => {
    expect(() => buildImportInsert('users', [], 'id')).toThrow();
    expect(() =>
      buildImportInsert('users', [{ id: 'one' }, { other: 'two' }], 'id')
    ).toThrow();
    expect(() =>
      buildImportInsert('users', [{ id: 'one' }], 'other')
    ).toThrow();
    expect(() =>
      buildImportInsert(
        'users',
        Array.from({ length: 1001 }, () => ({ id: 'one' })),
        'id'
      )
    ).toThrow();
  });
  it('casts serialized JSON through text to prevent driver double encoding', () => {
    const result = buildImportInsert(
      'profiles',
      [{ id: 'one', payload: '{"name":"test"}' }],
      'id',
      ['payload']
    );
    expect(result.query).toContain('$2::text::jsonb');
    expect(result.values[1]).toBe('{"name":"test"}');
    expect(() =>
      buildImportInsert(
        'profiles',
        [{ id: 'one', payload: 'bad json' }],
        'id',
        ['payload']
      )
    ).toThrow();
    expect(() =>
      buildImportInsert('profiles', [{ id: 'one' }], 'id', ['missing'])
    ).toThrow();
  });
  it('preserves timezone-free source timestamps without host-local Date conversion', () => {
    const result = buildImportInsert(
      'users',
      [{ id: 'one', created_at: '2020-07-01 12:34:56' }],
      'id',
      [],
      ['created_at']
    );
    expect(result.query).toContain('$2::text::timestamp');
    expect(result.values[1]).toBe('2020-07-01 12:34:56');
    expect(() =>
      buildImportInsert(
        'users',
        [{ id: 'one', created_at: 'bad' }],
        'id',
        [],
        ['created_at']
      )
    ).toThrow();
  });
});
