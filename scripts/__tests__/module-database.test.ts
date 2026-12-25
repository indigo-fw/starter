import { prepareModuleDatabaseMigrations } from '../../src/core/lib/module/database-plan';
import { MODULE_DATABASE_DEFINITIONS } from '../../src/generated/module-database';
import {
  moduleDatabaseDefinitions,
  renderModuleDatabaseDefinitions,
} from '../indigo/module-database';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('selected module database metadata', () => {
  it('keeps core and every selected dependency without importing omitted modules', () => {
    const definitions = moduleDatabaseDefinitions(
      [{ id: 'core-fixture' }, { id: 'core-dependent' }],
      [
        { id: 'core-fixture' },
        { id: 'core-dependent', requires: ['core-fixture'] },
        { id: 'core-omitted' },
      ]
    );
    expect(definitions.map((entry) => entry.id)).toEqual([
      'core',
      'core-fixture',
      'core-dependent',
    ]);
    expect(definitions[2]?.requires).toEqual(['core', 'core-fixture']);
    const plan = prepareModuleDatabaseMigrations(process.cwd(), definitions);
    expect(
      plan.migrations.map(({ moduleId, id }) => ({ moduleId, id }))
    ).toEqual([
      { moduleId: 'core', id: '0001_invariants' },
      { moduleId: 'core', id: '0002_user_lifecycle' },
      { moduleId: 'core', id: '0003_social_subjects' },
      { moduleId: 'core', id: '0004_account_revocations' },
      { moduleId: 'core', id: '0005_age_rechecks' },
    ]);
    const rendered = renderModuleDatabaseDefinitions(definitions);
    expect(rendered).not.toContain('core-omitted');
    expect(rendered).toContain('MODULE_DATABASE_DEFINITIONS');
  });
  it('rejects unavailable identities and omitted prerequisites before generating output', () => {
    expect(() =>
      moduleDatabaseDefinitions([{ id: 'core-unknown' }], [])
    ).toThrow('Unknown database module');
    const definitions = moduleDatabaseDefinitions(
      [{ id: 'core-dependent' }],
      [{ id: 'core-dependent', requires: ['core-missing'] }]
    );
    expect(() =>
      prepareModuleDatabaseMigrations(process.cwd(), definitions)
    ).toThrow('Missing module database dependency');
  });
});

// Applied before the LF policy: changing even its newlines invalidates receipts.
const historicalSql = {
  path: 'src/core-chat/database/0002_prerecorded_references.sql',
  sha256: 'bdaeb37e185116afdcd8b79d84c4498e377767e176dcbe0131ae92e3d6cf4897',
  bytes: 1244,
} as const;

it('preserves exact applied SQL bytes and requires LF for other migrations', () => {
  const plan = prepareModuleDatabaseMigrations(
    process.cwd(),
    MODULE_DATABASE_DEFINITIONS
  );
  expect(plan.migrations.length).toBeGreaterThan(0);
  for (const migration of plan.migrations) {
    const path = [
      'src',
      migration.moduleId,
      'database',
      migration.id + '.sql',
    ].join('/');
    const bytes = readFileSync(join(process.cwd(), path));
    if (path === historicalSql.path) {
      expect(bytes.length, path).toBe(historicalSql.bytes);
      expect(createHash('sha256').update(bytes).digest('hex'), path).toBe(
        historicalSql.sha256
      );
      expect(migration.sha256).toBe(historicalSql.sha256);
    } else {
      expect(bytes.includes(13), path).toBe(false);
    }
  }
});

it('protects immutable SQL and schema snapshots from Git newline conversion', () => {
  const attributes = readFileSync(
    join(process.cwd(), '.gitattributes'),
    'utf8'
  );
  const rules = attributes.split(/\r?\n/).map((line) => line.trim());
  expect(rules).toContain('* text=auto eol=lf');
  expect(rules).toContain('drizzle/*.sql -text');
  expect(rules).toContain('drizzle/meta/*.json -text');
  expect(rules).toContain('src/core*/database/*.sql -text');
});
