import type { ModuleDatabaseDefinition } from '../../src/core/lib/module/database-plan';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Replace the database name of a postgres URL. The query string stays. */
export function withDatabase(url: string, database: string): string {
  const next = new URL(url);
  next.pathname = '/' + database;
  return next.href;
}

/** SQL of optional features that needs no further tables. `*` is every file of the module. */
const OPTIONAL: Readonly<Record<string, readonly string[]>> = {
  'core-chat': [
    '0025_member_active_days',
    '0026_catalogue_placements',
    '0040_response_alerts',
    '0044_home_cards',
    '0046_card_previews',
  ],
  'core-mfa': ['*'],
  'core-reward-calendar': ['*'],
};

/**
 * Suites of features whose tables exist only where a project turns the feature on in its
 * `indigo.config.ts`. They are reported as skipped while the named table is missing.
 */
export const FEATURE_TABLES: Readonly<Record<string, string>> = {
  'src/core-chat/__tests__/character-builder-': 'chat_character_builder_drafts',
  'src/core-chat/__tests__/private-character-custody.':
    'chat_character_builder_drafts',
};

const OPTIONAL_SUITES = [
  'src/core-chat/__tests__/catalogue-admin-selection.',
  'src/core-chat/__tests__/character-access.',
  'src/core-chat/__tests__/member-retention.',
  'src/core-chat/__tests__/response-alerts.',
  'src/core-mfa/',
  'src/core-reward-calendar/__tests__/reward-reminders.',
  'src/scripts/__tests__/provision-user.',
];
export const needsOptional = (file: string) =>
  OPTIONAL_SUITES.some((prefix) => file.startsWith(prefix));

/** The definitions of the installed modules plus the optional SQL that suites test. */
export function completeDefinitions(
  root: string,
  installed: readonly ModuleDatabaseDefinition[]
): ModuleDatabaseDefinition[] {
  const known = new Set(installed.map((entry) => entry.id));
  const missing = Object.keys(OPTIONAL)
    .filter((id) => !known.has(id))
    .filter((id) => existsSync(join(root, 'src', id, 'database')))
    .map((id) => ({ id, requires: ['core'], migrations: [] }));
  return [...installed, ...missing].map((entry) => {
    const wanted = OPTIONAL[entry.id];
    if (!wanted) return entry;
    const present = new Set(entry.migrations.map((migration) => migration.id));
    const folder = join(root, 'src', entry.id, 'database');
    const added = readdirSync(folder)
      .filter((file) => file.endsWith('.sql'))
      .map((file) => file.slice(0, -'.sql'.length))
      .filter((id) => !present.has(id))
      .filter((id) => wanted.includes('*') || wanted.includes(id))
      .sort()
      .map((id) => {
        const sql = readFileSync(join(folder, id + '.sql'));
        return {
          id,
          sha256: createHash('sha256').update(sql).digest('hex'),
          bytes: sql.length,
        };
      });
    return { ...entry, migrations: [...entry.migrations, ...added] };
  });
}

/** Suites that accept only a database with their own name. All others accept `media`. */
const PREFIXES: Readonly<Record<string, string>> = {
  'src/core-chat/__tests__/text-omission.db.test.ts': 'omission',
  'src/core-support/routers/__tests__/form-receipt.db.test.ts':
    'support_privacy',
};

/** The owned database and the switches that let a suite write to it. */
export function fixtureOf(file: string, id: string, scratch: string) {
  const files = join(
    scratch,
    '.agent-tmp',
    'native-media-' + id,
    'builder-preview-files'
  );
  mkdirSync(files, { recursive: true });
  return {
    database: `indigo_test_${PREFIXES[file] ?? 'media'}_${id}`,
    env: {
      TZ: 'UTC',
      NODE_ENV: 'test' as const,
      MOCK_AI: 'true',
      EMAIL_DRY_RUN: '1',
      BETTER_AUTH_SECRET: 'synthetic-secret-of-the-database-tests-' + id,
      BETTER_AUTH_URL: 'http://localhost:3000',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
      INDIGO_BUILDER_PREVIEW_FIXTURE_ROOT: files,
      INDIGO_CHAT_MEDIA_EXPORT_FIXTURE: '1',
      INDIGO_PRIVATE_CHARACTER_FIXTURE: 'true',
      INDIGO_PURCHASE_ANALYTICS_FIXTURE: 'true',
      INDIGO_PURCHASE_ATTRIBUTION_INSTALLED_FIXTURE: 'true',
      INDIGO_PURCHASE_EVIDENCE_FIXTURE: 'true',
    },
  };
}
