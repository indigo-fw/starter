import { splitModuleMigrationSql } from './database-sql';
import type { ModuleDatabaseMigration } from './module-config';
import { TRPCError } from '@trpc/server';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { z } from 'zod';

export interface ModuleDatabaseDefinition {
  id: string;
  requires: readonly string[];
  migrations: readonly ModuleDatabaseMigration[];
}
export interface PreparedModuleDatabaseMigration {
  readonly moduleId: string;
  readonly id: string;
  readonly sha256: string;
  readonly statements: readonly string[];
}
export interface PreparedModuleDatabasePlan {
  readonly modules: readonly Readonly<ModuleDatabaseDefinition>[];
  readonly migrations: readonly PreparedModuleDatabaseMigration[];
}
const moduleId = z
  .string()
  .max(80)
  .regex(/^core(?:-[a-z0-9]+)*$/);
const version = z
  .object({
    id: z
      .string()
      .max(80)
      .regex(/^[0-9]{4}_[a-z][a-z0-9_]*$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z
      .number()
      .int()
      .min(1)
      .max(2 * 1024 * 1024),
  })
  .strict();
export const moduleDatabaseDefinitionSchema = z
  .object({
    id: moduleId,
    requires: z.array(moduleId).max(128),
    migrations: z.array(version).max(64),
  })
  .strict();
function invalid(message: string, cause?: unknown): never {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message, cause });
}
function readSql(
  root: string,
  entry: string,
  migration: ModuleDatabaseMigration
): string {
  const moduleRoot = join(root, 'src', entry),
    directory = join(moduleRoot, 'database');
  const path = join(directory, migration.id + '.sql');
  let fd: number | undefined;
  try {
    for (const folder of [moduleRoot, directory]) {
      const info = lstatSync(folder);
      if (!info.isDirectory() || info.isSymbolicLink())
        invalid('Module migration directory is not an owned regular directory');
    }
    const initial = lstatSync(path);
    if (
      !initial.isFile() ||
      initial.isSymbolicLink() ||
      initial.size !== migration.bytes ||
      !realpathSync(path).startsWith(moduleRoot + sep)
    )
      invalid('Module migration path or size does not match its declaration');
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.size !== migration.bytes ||
      opened.ino !== initial.ino ||
      opened.dev !== initial.dev
    )
      invalid('Module migration changed while opening');
    const bytes = Buffer.alloc(migration.bytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (!count) break;
      length += count;
    }
    if (length !== migration.bytes)
      invalid('Module migration size changed while reading');
    const content = bytes.subarray(0, length);
    if (createHash('sha256').update(content).digest('hex') !== migration.sha256)
      invalid('Module migration checksum does not match its declaration');
    return new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch (cause) {
    if (cause instanceof TRPCError) throw cause;
    return invalid(
      'Module migration file could not be read: ' + entry + '/' + migration.id,
      cause
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
/** Preflight every file and dependency before the caller opens a migration transaction. */
export function prepareModuleDatabaseMigrations(
  root: string,
  raw: readonly ModuleDatabaseDefinition[]
): PreparedModuleDatabasePlan {
  const checked = z
    .array(moduleDatabaseDefinitionSchema)
    .max(128)
    .safeParse(raw);
  if (!checked.success) invalid('Invalid module database manifest');
  const byId = new Map(checked.data.map((entry) => [entry.id, entry]));
  if (byId.size !== checked.data.length)
    invalid('Duplicate module database identity');
  let bytes = 0,
    count = 0;
  for (const entry of checked.data) {
    if (new Set(entry.requires).size !== entry.requires.length)
      invalid('Duplicate module database dependency');
    for (let index = 0; index < entry.migrations.length; index++) {
      const current = entry.migrations[index],
        previous = entry.migrations[index - 1];
      if (!current || (previous && previous.id >= current.id))
        invalid('Module database versions must be strictly increasing');
      bytes += current.bytes;
      count++;
      if (bytes > 16 * 1024 * 1024 || count > 1024)
        invalid('Module database manifest size limit exceeded');
    }
  }
  const active = new Set<string>(),
    complete = new Set<string>();
  const ordered: ModuleDatabaseDefinition[] = [];
  function visit(id: string): void {
    if (complete.has(id)) return;
    if (active.has(id)) invalid('Cyclic module database dependency');
    const entry = byId.get(id);
    if (!entry) invalid('Missing module database dependency: ' + id);
    active.add(id);
    for (const required of [...entry.requires].sort()) visit(required);
    active.delete(id);
    complete.add(id);
    ordered.push(
      Object.freeze({
        id: entry.id,
        requires: Object.freeze([...entry.requires]),
        migrations: Object.freeze(
          entry.migrations.map((item) => Object.freeze({ ...item }))
        ),
      })
    );
  }
  for (const id of [...byId.keys()].sort()) visit(id);
  const sourceRoot = realpathSync(root);
  const migrations = ordered.flatMap((entry) =>
    entry.migrations.map((migration) =>
      Object.freeze({
        moduleId: entry.id,
        id: migration.id,
        sha256: migration.sha256,
        statements: splitModuleMigrationSql(
          readSql(sourceRoot, entry.id, migration)
        ),
      })
    )
  );
  return Object.freeze({
    modules: Object.freeze(ordered),
    migrations: Object.freeze(migrations),
  });
}
