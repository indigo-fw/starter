import type { ModuleConfig } from '../../src/core/lib/module/module-config';
import { getTableColumns, getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Import schema declarations only. Never connects to a database or imports application initialization. */
export async function moduleTables(
  root: string,
  modules: readonly Pick<ModuleConfig, 'id' | 'schema'>[]
): Promise<ReadonlyMap<string, { owner: string; columns: string[] }>> {
  const tables = new Map<string, { owner: string; columns: string[] }>();
  async function read(
    owner: string,
    path: string,
    fallback = false
  ): Promise<void> {
    const file = existsSync(path + '.ts')
      ? path + '.ts'
      : join(path, 'index.ts');
    const declarations: Record<string, unknown> = await import(
      pathToFileURL(file).href
    );
    for (const value of Object.values(declarations)) {
      if (!is(value, PgTable)) continue;
      const table = getTableName(value),
        existing = tables.get(table)?.owner;
      if (fallback && existing) continue;
      if (existing && existing !== owner)
        throw new Error('Conflicting schema ownership: ' + table);
      tables.set(table, {
        owner,
        columns: Object.values(getTableColumns(value)).map(({ name }) => name),
      });
    }
  }
  if (modules.length > 128) throw new Error('Schema module limit exceeded');
  for (const entry of modules)
    for (const reference of entry.schema) {
      if (
        !reference.startsWith('@/' + entry.id + '/') ||
        reference.includes('..') ||
        !/^@[a-zA-Z0-9_/-]+$/.test(reference)
      )
        throw new Error('Schema reference is not owned by its module');
      await read(entry.id, resolve(root, 'src', reference.slice(2)));
    }
  const core = join(root, 'src/server/db/schema');
  for (const file of readdirSync(core).sort())
    if (file.endsWith('.ts') && file !== 'index.ts')
      await read('core', join(core, file.slice(0, -3)), true);
  return tables;
}

/** The module that owns each table. */
export async function moduleTableOwners(
  root: string,
  modules: readonly Pick<ModuleConfig, 'id' | 'schema'>[]
): Promise<ReadonlyMap<string, string>> {
  return new Map(
    [...(await moduleTables(root, modules))].map(([table, { owner }]) => [
      table,
      owner,
    ])
  );
}
