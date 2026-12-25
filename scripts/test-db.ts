#!/usr/bin/env bun
/**
 * Integration-test harness: runs every `*.db.test.ts` against a real Postgres.
 *
 * Flow:
 *   1. Create a template database and run the locked UTC migration runner on it. A second one
 *      also has the SQL of optional module features, for the suites of those features.
 *   2. Give each suite its own copy of that template, so no suite sees the rows of another,
 *      and run a few suites at a time (`vitest.db.config.ts`).
 *   3. Drop every database it created, also after a failure.
 *
 *   bun run test:db                       all suites
 *   bun run test:db voice-lifecycle mfa   suites whose path contains one of the words
 *
 * Overrides (env):
 *   TEST_DB_URL    admin postgres URL (default: postgres://postgres@127.0.0.1:5432/postgres)
 *   TEST_DB_JOBS   suites at the same time (default: half of the processors, at most 4)
 *   TEST_DB_KEEP=1 keep the databases of failed suites (debugging)
 */
import {
  createPostgresClient,
  utcPostgresUrl,
} from '../src/core/lib/infra/postgres';
import { prepareModuleDatabaseMigrations } from '../src/core/lib/module/database-plan';
import { applyModuleDatabaseMigrations } from '../src/core/lib/module/database-runner';
import { MODULE_DATABASE_DEFINITIONS } from '../src/generated/module-database';
import {
  FEATURE_TABLES,
  completeDefinitions,
  fixtureOf,
  needsOptional,
  withDatabase,
} from './indigo/database-suites';
import { Glob } from 'bun';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { type Server, connect, createServer } from 'node:net';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ADMIN_URL =
  process.env.TEST_DB_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
/** Some suites accept only this port, so they can never touch a configured database. */
const FIXTURE_PORT = 51886;
const ARCHIVE_SUITE = '/authenticated-postgres-archive.';
const jobs = Math.max(
  1,
  Number(process.env.TEST_DB_JOBS) ||
    Math.min(4, Math.floor(availableParallelism() / 2))
);
const RUN = randomUUID().replaceAll('-', '');
const TEMPLATE = 'indigo_test_template_' + RUN;
/** The same with the SQL of optional features. Only for the suites of those features. */
const OPTIONAL_TEMPLATE = 'indigo_test_optional_' + RUN;

const maskPassword = (url: string) =>
  url.replace(/:\/\/([^:@]+):([^@]+)@/, '://$1:***@');

function run(command: string, args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number; output: string }>((done) => {
    const child = spawn(command, args, { env, windowsHide: true });
    let output = '';
    child.stdout.on('data', (part) => (output += part));
    child.stderr.on('data', (part) => (output += part));
    child.on('error', (error) => done({ code: 1, output: error.message }));
    child.on('close', (code) => done({ code: code ?? 1, output }));
  });
}

/** Forwards the fixture port to the real server. */
async function openFixturePort(url: string): Promise<Server> {
  const { hostname, port } = new URL(url);
  const server = createServer((client) => {
    const upstream = connect(Number(port || 5432), hostname);
    client.pipe(upstream).pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  await new Promise<void>((ready, failed) => {
    server.once('error', failed);
    server.listen(FIXTURE_PORT, '127.0.0.1', ready);
  });
  return server;
}

const words = process.argv.slice(2);
let suites = [...new Glob('src/**/__tests__/**/*.db.test.ts').scanSync('.')]
  .map((file) => file.replaceAll('\\', '/'))
  .filter((file) => !words.length || words.some((word) => file.includes(word)))
  .sort();
if (!suites.length) {
  console.error('[test-db] ✗ no suite matches');
  process.exit(1);
}

console.log(`[test-db] admin → ${maskPassword(ADMIN_URL)}`);
const admin = createPostgresClient(ADMIN_URL, {
  max: 1,
  onnotice: () => {},
  connect_timeout: 5,
});

// Preflight: a friendly message beats a cryptic ECONNREFUSED stack trace.
try {
  await admin.unsafe('SELECT 1');
} catch (error) {
  console.error(
    `[test-db] ✗ cannot reach Postgres at ${maskPassword(ADMIN_URL)}: ${error instanceof Error ? error.message : String(error)}`
  );
  console.error(
    '[test-db]   Start the local Postgres, or set TEST_DB_URL=postgres://user:pass@host:5432/postgres'
  );
  await admin.end({ timeout: 2 });
  process.exit(1);
}

async function drop(database: string) {
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  } catch (error) {
    console.warn(
      `[test-db] ⚠ failed to drop ${database}:`,
      error instanceof Error ? error.message : String(error)
    );
  }
}

const failed: string[] = [];
const skipped: string[] = [];
let port: Server | undefined;
const scratch = mkdtempSync(join(tmpdir(), 'indigo-test-db-'));
// Some suites keep their files here. A fresh checkout does not have the folder.
mkdirSync('.agent-tmp', { recursive: true });
try {
  port = await openFixturePort(ADMIN_URL);
  await admin.unsafe(`CREATE DATABASE "${TEMPLATE}"`);
  const migrated = await run('bun', ['run', 'src/scripts/migrate.ts'], {
    ...process.env,
    DATABASE_URL: utcPostgresUrl(withDatabase(ADMIN_URL, TEMPLATE)),
  });
  if (migrated.code) throw new Error('Migration failed\n' + migrated.output);
  await admin.unsafe(
    `CREATE DATABASE "${OPTIONAL_TEMPLATE}" TEMPLATE "${TEMPLATE}"`
  );
  const template = createPostgresClient(
    utcPostgresUrl(withDatabase(ADMIN_URL, OPTIONAL_TEMPLATE)),
    { max: 1, onnotice: () => {} }
  );
  try {
    await applyModuleDatabaseMigrations(
      template,
      prepareModuleDatabaseMigrations(
        process.cwd(),
        completeDefinitions(process.cwd(), MODULE_DATABASE_DEFINITIONS)
      )
    );
    for (const [prefix, table] of Object.entries(FEATURE_TABLES)) {
      const [row] = await template.unsafe('SELECT to_regclass($1) AS found', [
        'public.' + table,
      ]);
      if (row?.found) continue;
      const off = suites.filter((file) => file.startsWith(prefix));
      skipped.push(...off);
      suites = suites.filter((file) => !off.includes(file));
    }
  } finally {
    await template.end({ timeout: 5 });
  }
  // This suite runs pg_dump and pg_restore of the same version as the server.
  const [config] = await admin.unsafe(
    "SELECT setting FROM pg_config() WHERE name='BINDIR'"
  );
  const binaries = String(config?.setting ?? '');
  if (existsSync(binaries)) process.env.POSTGRES_TEST_BIN ??= resolve(binaries);
  if (!process.env.POSTGRES_TEST_BIN) {
    const off = suites.filter((file) => file.includes(ARCHIVE_SUITE));
    skipped.push(...off);
    suites = suites.filter((file) => !off.includes(file));
  }
  for (const file of skipped)
    console.log(
      `[test-db] - ${file} skipped: its ${file.includes(ARCHIVE_SUITE) ? 'PostgreSQL programs are not on this computer' : 'feature is not turned on here'}`
    );
  console.log(
    `[test-db] ✓ template ready, ${suites.length} suites, ${jobs} at a time`
  );

  const queue = [...suites];
  const worker = async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      const started = Date.now();
      const { database, env } = fixtureOf(
        file,
        randomUUID().replaceAll('-', ''),
        scratch
      );
      await admin.unsafe(
        `CREATE DATABASE "${database}" TEMPLATE "${needsOptional(file) ? OPTIONAL_TEMPLATE : TEMPLATE}"`
      );
      const url = new URL(utcPostgresUrl(withDatabase(ADMIN_URL, database)));
      if (readFileSync(file, 'utf8').includes(String(FIXTURE_PORT))) {
        url.hostname = '127.0.0.1';
        url.port = String(FIXTURE_PORT);
      }
      const { code, output } = await run(
        process.execPath,
        ['x', 'vitest', 'run', '--config', 'vitest.db.config.ts', file],
        { ...process.env, ...env, DATABASE_URL: url.href }
      );
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      if (code) {
        failed.push(file);
        console.log(`[test-db] ✗ ${file} (${seconds} s)\n${output}`);
      } else console.log(`[test-db] ✓ ${file} (${seconds} s)`);
      if (code && process.env.TEST_DB_KEEP === '1')
        console.log(`[test-db] ⓘ kept ${database}`);
      else await drop(database);
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
} catch (error) {
  failed.push('setup');
  console.error('[test-db] ✗', error instanceof Error ? error.message : error);
} finally {
  await drop(OPTIONAL_TEMPLATE);
  await drop(TEMPLATE);
  await admin.end({ timeout: 2 });
  port?.close();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(
  failed.length
    ? `[test-db] ✗ ${failed.length} of ${suites.length} failed:\n  ${failed.join('\n  ')}`
    : `[test-db] ✓ ${suites.length} suites passed, ${skipped.length} skipped`
);
process.exit(failed.length ? 1 : 0);
