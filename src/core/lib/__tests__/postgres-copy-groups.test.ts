import {
  PostgresCopyGroups,
  type PostgresCopyLimits,
  PostgresCopySelection,
} from '../migration/postgres-copy';
import { expect, it, vi } from 'vitest';

const limits: PostgresCopyLimits = {
  tables: ['public.example', 'public.empty'],
  maximumSqlBytes: 65536,
  maximumRowBytes: 4096,
  maximumRowsPerTable: 100,
  maximumSelectedRows: 10,
  maximumSelectedBytes: 65536,
};
const copy = (rows = '1\tŽofia🙂\\tline\n2\tsecond\n3\tshared\n') =>
  'COPY public.example (id, payload) FROM stdin;\n' +
  rows +
  '\\.\nCOPY public.empty (id) FROM stdin;\n\\.\n';
const select = (
  _table: string,
  row: Readonly<Record<string, string | null>>
) =>
  row.id === '3'
    ? ['first', 'second']
    : row.id === '1'
      ? ['first']
      : ['second'];

it('supports the complete 64-group bound without omitting empty scopes', () => {
  const keys = Array.from({ length: 64 }, (_, i) => 'scope-' + i);
  const parser = new PostgresCopyGroups(
    { ...limits, maximumSelectedRows: 64 },
    keys,
    () => keys
  );
  parser.push(Buffer.from(copy('3\tshared\n')));
  const value = parser.finish();
  expect(Object.keys(value.groups)).toEqual(keys);
  expect(value.selectedRows).toBe(64);
  expect(
    Object.values(value.groups).every((group) => group.selectedRows === 1)
  ).toBe(true);
});

it('captures caller limits and group names before decoding', () => {
  const input = { ...limits, tables: [...limits.tables] },
    keys = ['first'];
  const parser = new PostgresCopyGroups(input, keys, () => ['first']);
  input.maximumSelectedRows = 1;
  input.tables.length = 0;
  keys[0] = 'other';
  parser.push(Buffer.from(copy()));
  const value = parser.finish();
  expect(Object.keys(value.groups)).toEqual(['first']);
  expect(value.groups.first?.selectedRows).toBe(3);
});

it('parses once and returns exactly the independent immutable selections across UTF-8 chunk boundaries', () => {
  const route = vi.fn(select);
  const grouped = new PostgresCopyGroups(
    limits,
    ['first', 'second', 'empty'],
    route
  );
  for (const byte of Buffer.from(copy())) grouped.push(Uint8Array.of(byte));
  const value = grouped.finish();
  expect(route).toHaveBeenCalledTimes(3);
  for (const key of ['first', 'second', 'empty']) {
    const single = new PostgresCopySelection(limits, (table, row) =>
      select(table, row).includes(key)
    );
    single.push(Buffer.from(copy()));
    const expected = single.finish();
    expect(value.groups[key]).toEqual({
      tables: expected.tables,
      selectedRows: expected.selectedRows,
      selectedBytes: expected.selectedBytes,
    });
  }
  expect(value.selectedRows).toBe(4);
  expect(value.counts).toEqual({ 'public.example': 3, 'public.empty': 0 });
  const first = value.groups.first?.tables['public.example'];
  expect(Object.isFrozen(first)).toBe(true);
  expect(first?.[1]).toBe(value.groups.second?.tables['public.example']?.[1]);
  expect(Object.isFrozen(value.groups)).toBe(true);
  expect(Object.isFrozen(value.groups.first)).toBe(true);
  expect(() => grouped.finish()).toThrow('malformed');
  expect(first).toHaveLength(2);
});

it.each([
  { groups: [] },
  { groups: ['same', 'same'] },
  { groups: Array.from({ length: 65 }, (_, i) => String(i)) },
  { groups: ['bad/key'] },
  { groups: [''] },
])('refuses invalid or duplicate group identifiers %j', ({ groups }) => {
  expect(() => new PostgresCopyGroups(limits, groups, () => [])).toThrow();
});

it.each([{ targets: ['unknown'] }, { targets: ['first', 'first'] }])(
  'poisons the whole selection for invalid routing %j',
  ({ targets }) => {
    const parser = new PostgresCopyGroups(
      limits,
      ['first', 'second'],
      () => targets
    );
    expect(() => parser.push(Buffer.from(copy()))).toThrow('malformed');
    expect(() => parser.finish()).toThrow('malformed');
  }
);

it.each(['rows', 'bytes'] as const)(
  'counts shared rows against the aggregate %s bound',
  (kind) => {
    const row = { id: '3', payload: 'shared' };
    const parser = new PostgresCopyGroups(
      {
        ...limits,
        ...(kind === 'rows'
          ? { maximumSelectedRows: 1 }
          : { maximumSelectedBytes: Buffer.byteLength(JSON.stringify(row)) }),
      },
      ['first', 'second'],
      select
    );
    expect(() => parser.push(Buffer.from(copy('3\tshared\n')))).toThrow(
      'bounds'
    );
    expect(() => parser.finish()).toThrow('bounds');
  }
);

it.each([
  'COPY public.example (id, payload) FROM stdin;\n1\tx\n\\.\n',
  copy() + copy(),
  'COPY public.foreign (id) FROM stdin;\n\\.\n',
])('keeps complete-table, duplicate and foreign-table validation', (sql) => {
  const parser = new PostgresCopyGroups(limits, ['first'], () => ['first']);
  expect(() => {
    parser.push(Buffer.from(sql));
    parser.finish();
  }).toThrow('malformed');
});

it('redacts callback errors and never exposes a partial group', () => {
  const parser = new PostgresCopyGroups(limits, ['first'], () => {
    throw new Error('private payload');
  });
  expect(() => parser.push(Buffer.from(copy()))).toThrow('malformed');
  expect(() => parser.finish()).toThrow('malformed');
});

it('keeps null and empty values distinct while counting a shared Unicode row twice', () => {
  const parser = new PostgresCopyGroups(
    limits,
    ['first', 'second', 'empty'],
    select
  );
  parser.push(Buffer.from(copy('1\t\\N\n2\t\n3\tŽofia🙂\\t\\000\n')));
  const result = parser.finish(),
    first = result.groups.first?.tables['public.example'],
    second = result.groups.second?.tables['public.example'];
  expect(first).toEqual([
    { id: '1', payload: null },
    { id: '3', payload: 'Žofia🙂\t\0' },
  ]);
  expect(second).toEqual([
    { id: '2', payload: '' },
    { id: '3', payload: 'Žofia🙂\t\0' },
  ]);
  expect(first?.[1]).toBe(second?.[1]);
  expect(result.groups.empty?.selectedRows).toBe(0);
  expect(result.selectedBytes).toBe(
    [...(first ?? []), ...(second ?? [])].reduce(
      (bytes, row) => bytes + Buffer.byteLength(JSON.stringify(row)),
      0
    )
  );
});
