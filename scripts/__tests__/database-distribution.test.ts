import { assertFreeDatabaseFiles } from '../indigo/database-distribution';
import { expect, it } from 'vitest';

const owners = new Map([
  ['public_records', 'core'],
  ['free_records', 'core-free'],
  ['paid_records', 'core-paid'],
]);
const registry = [
  { id: 'core-free', free: true },
  { id: 'core-paid', free: false },
];
it('refuses paid historical SQL or snapshots even after source folders are removed', () => {
  for (const file of [
    {
      path: 'drizzle/0000_initial.sql',
      content: 'CREATE TABLE "paid_records" (id uuid);',
    },
    {
      path: 'drizzle/0001_removed.sql',
      content: "SELECT register_table('paid_records');",
    },
    {
      path: 'drizzle/meta/0000_snapshot.json',
      content: '{"tables":{"public.paid_records":{}}}',
    },
  ])
    expect(() => assertFreeDatabaseFiles([file], owners, registry)).toThrow(
      'paid module objects'
    );
});
it('accepts selected free schema without substring false positives', () => {
  expect(() =>
    assertFreeDatabaseFiles(
      [
        {
          path: 'drizzle/0000_initial.sql',
          content:
            'CREATE TABLE public_records (id uuid); CREATE TABLE free_records (id uuid); -- unpaid_records',
        },
      ],
      owners,
      registry
    )
  ).not.toThrow();
});
