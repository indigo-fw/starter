import {
  type PostgresCopyLimits,
  PostgresCopySelection,
  decodePostgresCopyField,
} from '../migration/postgres-copy';
import { expect, it } from 'vitest';

const limits: PostgresCopyLimits = {
  tables: ['public.user'],
  maximumSqlBytes: 1024 * 1024,
  maximumRowBytes: 4096,
  maximumRowsPerTable: 100,
  maximumSelectedRows: 10,
  maximumSelectedBytes: 65536,
};
const copy = (rows: string) =>
  'COPY public."user" (id, payload) FROM stdin;\n' + rows + '\\.\n';
it.each([
  ['\\N', null],
  ['\\\\N', '\\N'],
  ['hello\\tworld\\nline', 'hello\tworld\nline'],
  ['\\344\\275\\240', '你'],
  ['\\x41\\101', 'AA'],
  ['Žofia🙂', 'Žofia🙂'],
  ['\\\\.', '\\.'],
  ['', ''],
])('decodes the exact COPY field %j', (raw, expected) => {
  expect(decodePostgresCopyField(String(raw))).toBe(expected);
});
it.each(['\\', '\\q', '\\x', '\\400', '\\xff', '\\303x', '\ud800'])(
  'refuses malformed or invalid UTF-8 escapes %j',
  (raw) => {
    expect(() => decodePostgresCopyField(raw)).toThrow('malformed');
  }
);
it('selects immutable lossless rows across arbitrary byte boundaries and counts omitted rows', () => {
  const parser = new PostgresCopySelection(
    limits,
    (_table, row) => row.id === '9223372036854775807'
  );
  for (const byte of Buffer.from(
    copy('1\tprivate-unselected\n9223372036854775807\tŽofia🙂\\tline\n')
  ))
    parser.push(Uint8Array.of(byte));
  const value = parser.finish();
  expect(value.counts).toEqual({ 'public.user': 2 });
  expect(value.selectedRows).toBe(1);
  expect(value.tables['public.user']).toEqual([
    { id: '9223372036854775807', payload: 'Žofia🙂\tline' },
  ]);
  expect(Object.isFrozen(value.tables['public.user'])).toBe(true);
  expect(Object.isFrozen(value.tables['public.user']?.[0])).toBe(true);
});
it('requires empty requested tables even when no rows are retained', () => {
  const parser = new PostgresCopySelection(
    { ...limits, tables: ['public.user', 'public.account'] },
    () => false
  );
  parser.push(
    Buffer.from(
      copy('1\tignored\n') + 'COPY public.account (id) FROM stdin;\n\\.\n'
    )
  );
  expect(parser.finish()).toMatchObject({
    selectedRows: 0,
    counts: { 'public.user': 1, 'public.account': 0 },
  });
});
it.each([
  'COPY foreign.user (id, payload) FROM stdin;\n1\tx\n\\.\n',
  'COPY public."user (id, payload) FROM stdin;\n1\tx\n\\.\n',
  'COPY public.user ("id, payload) FROM stdin;\n1\tx\n\\.\n',
  'COPY public.user (id, id) FROM stdin;\n1\tx\n\\.\n',
  copy('1\tx\n') + copy('2\ty\n'),
  copy('1\tx\textra\n'),
  'COPY public.user (id, payload) FROM stdin;\n1\tx\n',
  '-- only a comment\n',
])('refuses malformed, duplicate, missing or foreign COPY data %j', (text) => {
  const parser = new PostgresCopySelection(limits, () => true);
  expect(() => {
    parser.push(Buffer.from(text));
    parser.finish();
  }).toThrow('malformed');
});
it.each([
  { maximumSqlBytes: 10 },
  { maximumRowBytes: 16 },
  { maximumRowsPerTable: 1 },
  { maximumSelectedRows: 1 },
  { maximumSelectedBytes: 10 },
])('enforces the reviewed bound %j', (change) => {
  const parser = new PostgresCopySelection(
    { ...limits, ...change },
    () => true
  );
  expect(() => {
    parser.push(Buffer.from(copy('1\tx\n2\ty\n')));
    parser.finish();
  }).toThrow('bounds');
});
it('validates omitted row counts and escaping instead of skipping their proof', () => {
  const parser = new PostgresCopySelection(
    { ...limits, maximumRowsPerTable: 1 },
    () => false
  );
  expect(() => parser.push(Buffer.from(copy('1\tx\n2\ty\n')))).toThrow(
    'bounds'
  );
  const invalid = new PostgresCopySelection(limits, () => false);
  expect(() => invalid.push(Buffer.from(copy('1\t\\q\n')))).toThrow(
    'malformed'
  );
});
it('poisons a failed parser and refuses continuation or repeated finalization', () => {
  const parser = new PostgresCopySelection(limits, () => true);
  expect(() => parser.push(Buffer.from(copy('1\t\\q\n')))).toThrow();
  expect(() => parser.finish()).toThrow();
  expect(() => parser.push(Buffer.from(copy('2\tx\n')))).toThrow();
  const complete = new PostgresCopySelection(limits, () => true);
  complete.push(Buffer.from(copy('1\tx\n')));
  complete.finish();
  expect(() => complete.finish()).toThrow();
  expect(() => complete.push(Buffer.from(''))).toThrow();
});
it('sanitizes a selection callback failure', () => {
  const parser = new PostgresCopySelection(limits, () => {
    throw new Error('private-synthetic@example.invalid');
  });
  expect(() => parser.push(Buffer.from(copy('1\tx\n')))).toThrow('malformed');
  try {
    parser.finish();
  } catch (error: unknown) {
    expect(String(error)).not.toContain('private-synthetic');
  }
});
it('streams a large omitted prefix while retaining only the explicitly selected row', () => {
  const selection = new PostgresCopySelection(
    {
      ...limits,
      maximumSqlBytes: 32 * 1024 * 1024,
      maximumRowsPerTable: 100001,
      maximumSelectedRows: 1,
      maximumSelectedBytes: 128,
    },
    (_table, row) => row.id === '100001'
  );
  selection.push(Buffer.from('COPY public.user (id, payload) FROM stdin;\n'));
  for (let offset = 0; offset < 100000; offset += 500)
    selection.push(
      Buffer.from(
        Array.from(
          { length: 500 },
          (_, index) => String(offset + index + 1) + '\tsynthetic-omitted\n'
        ).join('')
      )
    );
  selection.push(Buffer.from('100001\tselected\n\\.\n'));
  const result = selection.finish();
  expect(result.counts['public.user']).toBe(100001);
  expect(result.tables['public.user']).toEqual([
    { id: '100001', payload: 'selected' },
  ]);
  expect(result.selectedBytes).toBeLessThan(128);
});
it('handles CRLF and a final delimiter without a newline without evaluating surrounding SQL', () => {
  const parser = new PostgresCopySelection(limits, () => true);
  parser.push(
    Buffer.from(
      'SELECT pg_sleep(999);\r\nCOPY "public"."user" ("id", payload) FROM stdin;\r\n1\tx\r\n\\.'
    )
  );
  expect(parser.finish().tables['public.user']).toEqual([
    { id: '1', payload: 'x' },
  ]);
});

it('retains null, empty and escaped Unicode fields without changing their byte accounting', () => {
  const parser = new PostgresCopySelection(limits, () => true);
  parser.push(Buffer.from(copy('1\t\\N\n2\t\n3\tŽofia🙂\\t\\000\n')));
  const result = parser.finish(),
    expected = [
      { id: '1', payload: null },
      { id: '2', payload: '' },
      { id: '3', payload: 'Žofia🙂\t\0' },
    ];
  expect(result.tables['public.user']).toEqual(expected);
  expect(result.selectedBytes).toBe(
    expected.reduce(
      (bytes, row) => bytes + Buffer.byteLength(JSON.stringify(row)),
      0
    )
  );
  expect(result.tables['public.user']?.every(Object.isFrozen)).toBe(true);
});
