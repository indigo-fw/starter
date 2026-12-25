// @vitest-environment node
import { prepareModuleDatabaseMigrations } from '../module/database-plan';
import { splitModuleMigrationSql } from '../module/database-sql';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';

function fixture(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'indigo-module-sql-'));
  try {
    run(root);
  } finally {
    const target = resolve(root);
    if (
      dirname(target) !== resolve(tmpdir()) ||
      !basename(target).startsWith('indigo-module-sql-')
    )
      throw new Error('Invalid fixture cleanup path');
    rmSync(target, { recursive: true, force: true });
  }
}
function version(
  root: string,
  module = 'core-fixture',
  id = '0001_initial',
  sql = 'SELECT 1;'
) {
  const directory = join(root, 'src', module, 'database');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, id + '.sql'), sql);
  return {
    id,
    bytes: Buffer.byteLength(sql),
    sha256: createHash('sha256').update(sql).digest('hex'),
  };
}
it('captures immutable statements in dependency order with exact file provenance', () =>
  fixture((root) => {
    const first = version(root, 'core-base'),
      second = version(root);
    const plan = prepareModuleDatabaseMigrations(root, [
      { id: 'core-fixture', requires: ['core-base'], migrations: [second] },
      { id: 'core-base', requires: [], migrations: [first] },
    ]);
    expect(plan.modules.map((module) => module.id)).toEqual([
      'core-base',
      'core-fixture',
    ]);
    expect(plan.migrations[0]?.statements).toEqual(['SELECT 1;']);
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.modules[0]?.migrations)).toBe(true);
    expect(Object.isFrozen(plan.migrations[0]?.statements)).toBe(true);
  }));
it('refuses checksum drift, size drift and missing files before producing an executable plan', () =>
  fixture((root) => {
    const item = version(root);
    writeFileSync(
      join(root, 'src/core-fixture/database/0001_initial.sql'),
      'SELECT 2;'
    );
    expect(() =>
      prepareModuleDatabaseMigrations(root, [
        { id: 'core-fixture', requires: [], migrations: [item] },
      ])
    ).toThrow('checksum');
    writeFileSync(
      join(root, 'src/core-fixture/database/0001_initial.sql'),
      'SELECT 222;'
    );
    expect(() =>
      prepareModuleDatabaseMigrations(root, [
        { id: 'core-fixture', requires: [], migrations: [item] },
      ])
    ).toThrow('size');
    expect(() =>
      prepareModuleDatabaseMigrations(root, [
        {
          id: 'core-fixture',
          requires: [],
          migrations: [{ ...item, id: '0002_missing' }],
        },
      ])
    ).toThrow('read');
  }));
it('rejects cycles, missing dependencies, duplicate identities and non-increasing versions', () =>
  fixture((root) => {
    const item = version(root);
    for (const definitions of [
      [{ id: 'core-fixture', requires: ['core-missing'], migrations: [] }],
      [{ id: 'core-fixture', requires: ['core-fixture'], migrations: [] }],
      [
        { id: 'core-fixture', requires: [], migrations: [] },
        { id: 'core-fixture', requires: [], migrations: [] },
      ],
      [{ id: 'core-fixture', requires: [], migrations: [item, item] }],
    ])
      expect(() =>
        prepareModuleDatabaseMigrations(root, definitions)
      ).toThrow();
  }));
it.each([
  '../outside',
  '0001_../outside',
  '0001_initial.sql',
  'C:/secret',
  '0001_INITIAL',
])('rejects unsafe migration identity %s', (id) =>
  fixture((root) => {
    const item = version(root);
    expect(() =>
      prepareModuleDatabaseMigrations(root, [
        { id: 'core-fixture', requires: [], migrations: [{ ...item, id }] },
      ])
    ).toThrow('manifest');
  })
);
it('preserves semicolons inside function bodies, nested comments, strings and identifiers', () => {
  const sql = `/* outer /* inner ; */ done */ CREATE FUNCTION synthetic() RETURNS void LANGUAGE plpgsql AS $body$ BEGIN PERFORM 1; END; $body$;
-- next command
SELECT 'a;b', "column;name", 'can''t;';`;
  expect(splitModuleMigrationSql(sql)).toHaveLength(2);
});
it.each([
  'BEGIN;',
  '-- note\rCOMMIT;',
  '/* outer /* nested */ comment */ ROLLBACK;',
  'START /* note */ TRANSACTION;',
  'SAVEPOINT unsafe;',
  'RELEASE unsafe;',
  'END;',
  'PREPARE TRANSACTION unsafe;',
])('rejects enclosing transaction control %s', (sql) => {
  expect(() => splitModuleMigrationSql(sql)).toThrow('transaction');
});
it.each([
  "SELECT 'unterminated",
  'DO $body$ BEGIN END;',
  '/* unclosed',
  '-- comments only',
  'SELECT 1;\0COMMIT;',
])('refuses incomplete or empty SQL %s', (sql) => {
  expect(() => splitModuleMigrationSql(sql)).toThrow();
});

it('preserves escape strings and rejects orphan quoted fragments instead of dropping them', () => {
  expect(
    splitModuleMigrationSql(
      String.raw`SELECT E'escaped\'quote; stays', 'C:\folder'; SELECT 2;`
    )
  ).toHaveLength(2);
  for (const sql of ["'orphan'; SELECT 1;", '"orphan"; SELECT 1;'])
    expect(() => splitModuleMigrationSql(sql)).toThrow('no command');
});

it('refuses newline normalization of already hash-pinned SQL', () =>
  fixture((root) => {
    const item = version(
      root,
      'core-fixture',
      '0001_initial',
      'SELECT 1;\r\nSELECT 2;\r\n'
    );
    const definitions = [
      { id: 'core-fixture', requires: [], migrations: [item] },
    ];
    expect(
      prepareModuleDatabaseMigrations(root, definitions).migrations[0]?.sha256
    ).toBe(item.sha256);
    const path = join(root, 'src/core-fixture/database/0001_initial.sql');
    writeFileSync(path, 'SELECT 1;\nSELECT 2;\n');
    expect(() => prepareModuleDatabaseMigrations(root, definitions)).toThrow(
      'size'
    );
    expect(() =>
      prepareModuleDatabaseMigrations(root, [
        {
          ...definitions[0],
          id: 'core-fixture',
          requires: [],
          migrations: [
            { ...item, bytes: Buffer.byteLength('SELECT 1;\nSELECT 2;\n') },
          ],
        },
      ])
    ).toThrow('checksum');
  }));
