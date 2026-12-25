/** Fresh selected-schema proof. Writes only owned disposable local databases; never installs modules. */
import {
  createPostgresClient,
  utcPostgresUrl,
} from '../../src/core/lib/infra/postgres';
import {
  type ModuleDatabaseDefinition,
  prepareModuleDatabaseMigrations,
} from '../../src/core/lib/module/database-plan';
import { assertModuleDatabaseReady } from '../../src/core/lib/module/database-runner';
import { sourceVerificationEnvironment } from './module-profile';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

async function run(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  await new Promise<void>((accept, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: 'inherit',
      windowsHide: true,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 180000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error('Fresh database verification timed out'));
      else if (code === 0) accept();
      else reject(new Error('Fresh database verification failed: ' + code));
    });
  });
}

export async function verifyModuleDatabase(profileRoot: string): Promise<void> {
  const root = realpathSync(profileRoot),
    parent = dirname(root);
  if (
    dirname(parent) !== realpathSync(tmpdir()) ||
    !/^indigo-source-profile-[a-zA-Z0-9_-]+$/.test(basename(parent))
  )
    throw new Error(
      'Only an isolated temporary source profile can be verified'
    );
  if (existsSync(join(root, 'drizzle')))
    throw new Error(
      'Fresh profile must not contain existing migration history'
    );
  const address = new URL(
    process.env.TEST_DB_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres'
  );
  if (
    !['postgres:', 'postgresql:'].includes(address.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(address.hostname) ||
    address.pathname !== '/postgres'
  )
    throw new Error(
      'Fresh profile verification requires a local postgres admin database'
    );
  const generated: {
    MODULE_DATABASE_DEFINITIONS: readonly ModuleDatabaseDefinition[];
  } = await import(
    pathToFileURL(join(root, 'src/generated/module-database.ts')).href
  );
  const plan = prepareModuleDatabaseMigrations(
    root,
    generated.MODULE_DATABASE_DEFINITIONS
  );
  const name = 'indigo_test_profile_' + crypto.randomUUID().replaceAll('-', '');
  const admin = createPostgresClient(address.href, {
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
  });
  const database = new URL(address.href);
  database.pathname = '/' + name;
  const env = {
    ...sourceVerificationEnvironment(process.env),
    DATABASE_URL: utcPostgresUrl(database.href),
    MOCK_AI: 'true',
    EMAIL_DRY_RUN: '1',
  };
  let client: ReturnType<typeof createPostgresClient> | undefined;
  let created = false;
  try {
    await run(
      'node',
      [
        join(root, 'node_modules/drizzle-kit/bin.cjs'),
        'generate',
        '--config=drizzle.config.ts',
      ],
      root,
      env
    );
    await admin.unsafe('CREATE DATABASE "' + name + '"');
    created = true;
    client = createPostgresClient(database.href, {
      max: 1,
      onnotice: () => {},
    });
    let refused = false;
    try {
      await assertModuleDatabaseReady(client, plan);
    } catch {
      refused = true;
    }
    if (!refused)
      throw new Error('Empty database unexpectedly passed readiness');
    await run(
      process.execPath,
      ['--no-install', 'run', 'src/scripts/migrate.ts'],
      root,
      env
    );
    await assertModuleDatabaseReady(client, plan);
    await run(
      process.execPath,
      ['--no-install', 'run', 'src/scripts/migrate.ts'],
      root,
      env
    );
    const tests: string[] = [],
      deferred: string[] = [];
    function collect(directory: string): void {
      for (const item of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, item.name);
        if (item.isSymbolicLink())
          throw new Error('Unexpected profile source symlink');
        if (item.isDirectory()) collect(path);
        else if (item.isFile() && item.name.endsWith('.db.test.ts')) {
          if (/["']drizzle\/[0-9]/.test(readFileSync(path, 'utf8')))
            deferred.push(path);
          else tests.push(path);
        }
      }
    }
    collect(join(root, 'src'));
    if (!tests.length)
      throw new Error('Fresh profile has no database regressions');
    await run(
      'node',
      [
        join(root, 'node_modules/vitest/vitest.mjs'),
        'run',
        '--config',
        'vitest.db.config.ts',
        ...tests,
      ],
      root,
      env
    );
    await assertModuleDatabaseReady(client, plan);
    console.log(
      JSON.stringify({
        profile: basename(root),
        freshOrmSchema: true,
        ownedSqlReady: true,
        replay: true,
        databaseTestFiles: tests.length,
        legacyHistoryTestFilesDeferred: deferred.length,
        moduleBundles: plan.migrations.length,
      })
    );
  } finally {
    if (client) await client.end({ timeout: 5 });
    try {
      if (created)
        await admin.unsafe(
          'DROP DATABASE IF EXISTS "' + name + '" WITH (FORCE)'
        );
    } finally {
      await admin.end({ timeout: 5 });
    }
  }
}
