import { createPostgresClient } from '../../src/core/lib/infra/postgres';
import {
  localPreviewAdminUrl,
  localPreviewArtifacts,
} from './local-application-preview';
import { sourceVerificationEnvironment } from './module-profile';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const execute = promisify(execFile);
const hash = (bytes: Uint8Array | string) =>
  createHash('sha256').update(bytes).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const fileSchema = z
  .object({
    path: z.string().min(1).max(2048),
    bytes: z
      .number()
      .int()
      .min(0)
      .max(64 * 1024 * 1024),
    sha256: digest,
  })
  .strict();
const bundleSchema = z
  .object({
    formatVersion: z.literal(1),
    kind: z.literal('synthetic-local-postgres-backup'),
    fixtureId: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
    dump: fileSchema.extend({
      bytes: z
        .number()
        .int()
        .min(1)
        .max(256 * 1024 * 1024),
    }),
    schemaSha256: digest,
    files: z.array(fileSchema).max(1000),
  })
  .strict();
type FileRecord = z.infer<typeof fileSchema>;
export interface DatabaseSnapshot {
  readonly tables: readonly {
    schema: string;
    name: string;
    rows: number;
    sha256: string;
  }[];
  readonly sequences: readonly {
    schema: string;
    name: string;
    state: string;
  }[];
}
export interface RestoreFixtureContext {
  readonly databaseUrl: string;
  readonly filesDirectory: string;
}
export interface LocalRestoreOptions {
  readonly adminUrl: string;
  readonly expectedDataDirectory: string;
  readonly artifacts: string;
  readonly dumpExecutable: { readonly path: string; readonly sha256: string };
  readonly restoreExecutable: {
    readonly path: string;
    readonly sha256: string;
  };
  readonly fixtureId: string;
  readonly prepareSource: (context: RestoreFixtureContext) => Promise<void>;
  readonly verifyRestored: (context: RestoreFixtureContext) => Promise<void>;
}

export function restoreFilePath(root: string, local: string): string {
  if (
    !local ||
    local.includes('\\') ||
    local.includes(':') ||
    /[\x00-\x1f]/.test(local) ||
    local
      .split('/')
      .some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          /[. ]$/.test(part) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
      )
  )
    throw new Error('Backup requires portable relative file paths');
  const target = resolve(root, local);
  if (!target.startsWith(resolve(root) + sep))
    throw new Error('Backup file leaves its root');
  return target;
}
function regularFile(path: string, maximum = 256 * 1024 * 1024): Buffer {
  assert.equal(realpathSync(path), resolve(path));
  assert.equal(lstatSync(path).isSymbolicLink(), false);
  assert.equal(lstatSync(path).isFile(), true);
  assert.ok(statSync(path).size <= maximum);
  return readFileSync(path);
}
function executable(
  input: { path: string; sha256: string },
  name: string
): string {
  digest.parse(input.sha256);
  assert.ok(isAbsolute(input.path));
  assert.ok([name, name + '.exe'].includes(basename(input.path)));
  const bytes = regularFile(input.path);
  assert.equal(hash(bytes), input.sha256);
  return resolve(input.path);
}
function privateFiles(root: string): FileRecord[] {
  assert.equal(realpathSync(root), resolve(root));
  const files: FileRecord[] = [];
  let bytes = 0;
  function visit(local: string) {
    const directory = local ? restoreFilePath(root, local) : root;
    assert.equal(lstatSync(directory).isSymbolicLink(), false);
    assert.equal(realpathSync(directory), resolve(directory));
    for (const name of readdirSync(directory).sort()) {
      const path = local ? local + '/' + name : name,
        absolute = restoreFilePath(root, path),
        stat = lstatSync(absolute);
      assert.equal(stat.isSymbolicLink(), false);
      if (stat.isDirectory()) visit(path);
      else {
        assert.ok(stat.isFile());
        assert.ok(files.length < 1000 && stat.size <= 64 * 1024 * 1024);
        bytes += stat.size;
        assert.ok(bytes <= 64 * 1024 * 1024);
        const payload = regularFile(absolute);
        files.push({ path, bytes: payload.length, sha256: hash(payload) });
      }
    }
  }
  visit('');
  return files;
}
export function verifyLocalRestoreBundle(
  root: string,
  expectedManifestSha256: string
): z.infer<typeof bundleSchema> {
  digest.parse(expectedManifestSha256);
  assert.equal(realpathSync(root), resolve(root));
  const manifestBytes = regularFile(join(root, 'manifest.json'), 1024 * 1024);
  assert.equal(
    hash(manifestBytes),
    expectedManifestSha256,
    'Backup manifest identity changed'
  );
  const manifest = bundleSchema.parse(JSON.parse(manifestBytes.toString()));
  assert.equal(manifest.dump.path, 'database.dump');
  const dump = regularFile(restoreFilePath(root, manifest.dump.path));
  assert.equal(dump.length, manifest.dump.bytes);
  assert.equal(hash(dump), manifest.dump.sha256);
  assert.equal(
    hash(regularFile(join(root, 'schema.sql'))),
    manifest.schemaSha256
  );
  const actual = privateFiles(join(root, 'files'));
  assert.deepEqual(actual, manifest.files);
  return manifest;
}
const identifier = (value: string) => '"' + value.replaceAll('"', '""') + '"';
async function snapshot(url: string): Promise<DatabaseSnapshot> {
  const db = createPostgresClient(url, { max: 1, onnotice: () => {} });
  try {
    const deadline = Date.now() + 5000;
    for (;;) {
      const clients = await db.unsafe<{ count: number }[]>(
        'SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND backend_type=$1 AND pid<>pg_backend_pid()',
        ['client backend']
      );
      if (clients[0]?.count === 0) break;
      assert.ok(
        Date.now() < deadline,
        'The synthetic database must be quiescent'
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return await db.begin(
      'isolation level repeatable read read only',
      async (tx) => {
        const writers = await tx.unsafe<{ count: number }[]>(
          'SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND backend_type=$1 AND pid<>pg_backend_pid()',
          ['client backend']
        );
        assert.equal(
          writers[0]?.count,
          0,
          'The synthetic database must be quiescent'
        );
        const tables = await tx.unsafe<{ schema: string; name: string }[]>(
          "SELECT n.nspname AS schema,c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p') AND n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema' ORDER BY n.nspname COLLATE \"C\",c.relname COLLATE \"C\" LIMIT 301"
        );
        assert.ok(tables.length <= 300);
        let total = 0;
        const result = [];
        let totalBytes = 0;
        for (const table of tables) {
          const size = await tx.unsafe<
            { rows: number; maximum: number; bytes: string }[]
          >(
            'SELECT count(*)::int AS rows,coalesce(max(octet_length(to_jsonb(t)::text)),0)::int AS maximum,coalesce(sum(octet_length(to_jsonb(t)::text)),0)::text AS bytes FROM ' +
              identifier(table.schema) +
              '.' +
              identifier(table.name) +
              ' t'
          );
          const limits = size[0];
          assert.ok(limits);
          assert.ok(limits.rows <= 5000 && limits.maximum <= 1024 * 1024);
          totalBytes += Number(limits.bytes);
          assert.ok(totalBytes <= 32 * 1024 * 1024);
          const rows = await tx.unsafe<{ row: string }[]>(
            'SELECT to_jsonb(t)::text AS row FROM ' +
              identifier(table.schema) +
              '.' +
              identifier(table.name) +
              ' t ORDER BY to_jsonb(t)::text COLLATE "C" LIMIT 5001'
          );
          assert.ok(rows.length <= 5000);
          total += rows.length;
          assert.ok(total <= 20000);
          result.push({
            ...table,
            rows: rows.length,
            sha256: hash(JSON.stringify(rows.map((row) => row.row))),
          });
        }
        const sequences = await tx.unsafe<{ schema: string; name: string }[]>(
          'SELECT n.nspname AS schema,c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind=\'S\' AND n.nspname NOT LIKE \'pg_%\' ORDER BY n.nspname COLLATE "C",c.relname COLLATE "C" LIMIT 301'
        );
        assert.ok(sequences.length <= 300);
        const states = [];
        for (const sequence of sequences) {
          const state = await tx.unsafe<{ row: string }[]>(
            "SELECT json_build_object('last_value',last_value::text,'is_called',is_called)::text AS row FROM " +
              identifier(sequence.schema) +
              '.' +
              identifier(sequence.name) +
              ' t LIMIT 1'
          );
          assert.equal(state.length, 1);
          const row = state[0];
          assert.ok(row);
          states.push({ ...sequence, state: row.row });
        }
        return { tables: result, sequences: states };
      }
    );
  } finally {
    await db.end({ timeout: 5 });
  }
}

/** Quiescent synthetic rehearsal only. It never reads or restores an existing application database. */
export async function rehearseLocalPostgresRestore(
  options: LocalRestoreOptions
) {
  const adminUrl = localPreviewAdminUrl(options.adminUrl),
    data = resolve(options.expectedDataDirectory);
  assert.ok(
    isAbsolute(options.expectedDataDirectory) &&
      data.split(sep).includes('.agent-tmp')
  );
  assert.equal(realpathSync(data), data);
  assert.equal(lstatSync(data).isSymbolicLink(), false);
  const fixtureId = bundleSchema.shape.fixtureId.parse(options.fixtureId),
    dumpBin = executable(options.dumpExecutable, 'pg_dump'),
    restoreBin = executable(options.restoreExecutable, 'pg_restore'),
    artifacts = localPreviewArtifacts(options.artifacts);
  const env = sourceVerificationEnvironment(process.env);
  env.PGPASSWORD = decodeURIComponent(adminUrl.password);
  env.PGOPTIONS = '-c timezone=UTC';
  env.PGSSLMODE = 'disable';
  const [dumpVersion, restoreVersion] = await Promise.all([
    execute(dumpBin, ['--version'], { env, windowsHide: true, timeout: 10000 }),
    execute(restoreBin, ['--version'], {
      env,
      windowsHide: true,
      timeout: 10000,
    }),
  ]);
  const version = /PostgreSQL\) (\d+)\./.exec(dumpVersion.stdout),
    restoredVersion = /PostgreSQL\) (\d+)\./.exec(restoreVersion.stdout);
  assert.ok(version?.[1]);
  assert.equal(version[1], restoredVersion?.[1]);
  assert.ok(
    Number(version[1]) >= 18,
    'This verifier requires matching PostgreSQL 18+ tools'
  );
  const nonce = randomBytes(16).toString('hex'),
    sourceName = 'indigo_restore_source_' + nonce,
    schemaName = 'indigo_restore_schema_' + nonce,
    targetName = 'indigo_restore_target_' + nonce,
    marker = 'indigo synthetic restore ' + nonce,
    names = [sourceName, schemaName, targetName],
    created = new Set<string>(),
    admin = createPostgresClient(adminUrl.href, { max: 1, onnotice: () => {} });
  const sourceUrl = new URL(adminUrl),
    targetUrl = new URL(adminUrl);
  sourceUrl.pathname = '/' + sourceName;
  targetUrl.pathname = '/' + targetName;
  const sourceFiles = join(artifacts, 'source-files'),
    targetFiles = join(artifacts, 'restored-files'),
    bundle = join(artifacts, 'backup');
  mkdirSync(sourceFiles);
  mkdirSync(targetFiles);
  mkdirSync(bundle);
  mkdirSync(join(bundle, 'files'));
  const args = (database: string) => [
    '--host',
    adminUrl.hostname.replace(/^\[|\]$/g, ''),
    '--port',
    adminUrl.port || '5432',
    '--username',
    decodeURIComponent(adminUrl.username || 'postgres'),
    '--dbname',
    database,
  ];
  const restrictKey = randomBytes(32).toString('hex');
  let stage = 'cluster-preflight',
    accepted = false;
  const progress = (next: string) => {
    stage = next;
    writeFileSync(
      join(artifacts, 'progress.json'),
      JSON.stringify({ stage }) + '\n'
    );
  };
  async function create(name: string) {
    assert.ok(names.includes(name));
    const existing = await admin.unsafe(
      'SELECT datname FROM pg_database WHERE datname=$1 LIMIT 1',
      [name]
    );
    assert.equal(existing.length, 0);
    await admin.unsafe('CREATE DATABASE ' + identifier(name));
    created.add(name);
    await admin.unsafe(
      'COMMENT ON DATABASE ' + identifier(name) + " IS '" + marker + "'"
    );
  }
  async function schema(database: string, path: string) {
    await execute(
      dumpBin,
      [
        ...args(database),
        '--schema-only',
        '--no-owner',
        '--no-acl',
        '--restrict-key=' + restrictKey,
        '--file',
        path,
      ],
      { env, windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024 }
    );
    return hash(regularFile(path));
  }
  try {
    const actual = await admin.unsafe<{ data: string; version: string }[]>(
      'SELECT current_setting($1) AS data,current_setting($2) AS version LIMIT 1',
      ['data_directory', 'server_version_num']
    );
    const server = actual[0];
    assert.ok(server);
    assert.equal(resolve(server.data), data);
    assert.equal(
      Math.floor(Number(server.version) / 10000),
      Number(version[1])
    );
    progress('prepare-source');
    await create(sourceName);
    await options.prepareSource({
      databaseUrl: sourceUrl.href,
      filesDirectory: sourceFiles,
    });
    progress('snapshot-source');
    const before = await snapshot(sourceUrl.href),
      files = privateFiles(sourceFiles),
      schemaSha256 = await schema(sourceName, join(bundle, 'schema.sql'));
    // Re-parsing DDL canonicalizes equivalent PostgreSQL expressions. Retain the full schema for comparison.
    progress('schema-reference');
    const schemaArchive = join(artifacts, 'reference-schema.dump');
    await execute(
      dumpBin,
      [
        ...args(sourceName),
        '--schema-only',
        '--format=custom',
        '--no-owner',
        '--no-acl',
        '--file',
        schemaArchive,
      ],
      { env, windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024 }
    );
    await create(schemaName);
    await execute(
      restoreBin,
      [
        ...args(schemaName),
        '--exit-on-error',
        '--no-owner',
        '--no-acl',
        schemaArchive,
      ],
      { env, windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024 }
    );
    const restoredSchemaSha256 = await schema(
      schemaName,
      join(artifacts, 'reference-schema.sql')
    );
    progress('dump');
    await execute(
      dumpBin,
      [
        ...args(sourceName),
        '--format=custom',
        '--no-owner',
        '--no-acl',
        '--file',
        join(bundle, 'database.dump'),
      ],
      { env, windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024 }
    );
    for (const file of files) {
      const target = restoreFilePath(join(bundle, 'files'), file.path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(
        restoreFilePath(sourceFiles, file.path),
        target,
        constants.COPYFILE_EXCL
      );
    }
    assert.deepEqual(await snapshot(sourceUrl.href), before);
    assert.deepEqual(privateFiles(sourceFiles), files);
    assert.equal(
      await schema(sourceName, join(artifacts, 'source-after-schema.sql')),
      schemaSha256
    );
    const dumpBytes = statSync(join(bundle, 'database.dump')).size;
    assert.ok(dumpBytes <= 256 * 1024 * 1024);
    const manifest = {
      formatVersion: 1,
      kind: 'synthetic-local-postgres-backup',
      fixtureId,
      dump: {
        path: 'database.dump',
        bytes: dumpBytes,
        sha256: hash(regularFile(join(bundle, 'database.dump'))),
      },
      schemaSha256,
      files,
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n'),
      manifestSha256 = hash(manifestBytes);
    writeFileSync(join(bundle, 'manifest.json'), manifestBytes, { flag: 'wx' });
    verifyLocalRestoreBundle(bundle, manifestSha256);
    progress('restore');
    await create(targetName);
    await execute(
      restoreBin,
      [
        ...args(targetName),
        '--exit-on-error',
        '--no-owner',
        '--no-acl',
        join(bundle, 'database.dump'),
      ],
      { env, windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024 }
    );
    for (const file of files) {
      const target = restoreFilePath(targetFiles, file.path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(
        restoreFilePath(join(bundle, 'files'), file.path),
        target,
        constants.COPYFILE_EXCL
      );
    }
    assert.equal(
      await schema(targetName, join(artifacts, 'restored-schema.sql')),
      restoredSchemaSha256
    );
    assert.deepEqual(await snapshot(targetUrl.href), before);
    assert.deepEqual(privateFiles(targetFiles), files);
    progress('application-verification');
    await options.verifyRestored({
      databaseUrl: targetUrl.href,
      filesDirectory: targetFiles,
    });
    assert.deepEqual(await snapshot(targetUrl.href), before);
    assert.deepEqual(privateFiles(targetFiles), files);
    assert.equal(
      await schema(targetName, join(artifacts, 'verified-schema.sql')),
      restoredSchemaSha256
    );
    accepted = true;
    const result = {
      fixtureId,
      accepted: true,
      sourceName,
      schemaName,
      targetName,
      schemaSha256,
      restoredSchemaSha256,
      snapshot: before,
      privateFiles: files,
      dumpSha256: manifest.dump.sha256,
      manifestSha256,
      serverMajor: Number(version[1]),
      existingApplicationDatabaseTouched: false,
      realDataOrServicesUsed: false,
    };
    writeFileSync(
      join(artifacts, 'acceptance.json'),
      JSON.stringify(result, null, 2) + '\n',
      { flag: 'wx' }
    );
    return result;
  } finally {
    const removed: string[] = [];
    try {
      for (const name of [...created].reverse()) {
        const rows = await admin.unsafe<{ marker: string }[]>(
          "SELECT shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=$1 LIMIT 1",
          [name]
        );
        assert.equal(
          rows[0]?.marker,
          marker,
          'Owned database marker changed; refuse cleanup'
        );
        await admin.unsafe(
          'DROP DATABASE ' + identifier(name) + ' WITH (FORCE)'
        );
        assert.equal(
          (
            await admin.unsafe(
              'SELECT datname FROM pg_database WHERE datname=$1 LIMIT 1',
              [name]
            )
          ).length,
          0
        );
        removed.push(name);
      }
    } finally {
      await admin.end({ timeout: 5 });
      writeFileSync(
        join(artifacts, 'cleanup.json'),
        JSON.stringify({
          accepted,
          stage,
          created: [...created],
          removed,
          allOwnedDatabasesRemoved: removed.length === created.size,
          existingDatabasesRemoved: false,
        }) + '\n',
        { flag: 'wx' }
      );
    }
  }
}
