import { z } from 'zod';

const journalSchema = z
  .object({
    version: z.literal('7'),
    dialect: z.literal('postgresql'),
    entries: z
      .array(
        z
          .object({
            idx: z.number().int().min(0).max(9999),
            tag: z
              .string()
              .max(256)
              .regex(/^[0-9]{4}_[A-Za-z0-9][A-Za-z0-9_-]*$/),
            when: z.number().int().positive(),
            version: z.literal('7'),
            breakpoints: z.boolean(),
          })
          .strict()
      )
      .min(1)
      .max(10000),
  })
  .strict();

/** Drizzle uses the last timestamp as a watermark. Reordered or unlisted SQL cannot be shipped. */
export function expectedOrmHistory(
  journal: Uint8Array,
  files: readonly { path: string; sha256: string }[]
) {
  if (journal.byteLength > 4 * 1024 * 1024)
    throw new Error('Migration journal exceeds limit');
  const { entries } = journalSchema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(journal))
  );
  const sql = files.filter(
    (f) => f.path.startsWith('drizzle/') && f.path.endsWith('.sql')
  );
  const byPath = new Map(sql.map((f) => [f.path, f.sha256]));
  if (byPath.size !== sql.length || sql.length !== entries.length)
    throw new Error('Migration SQL inventory differs from journal');
  return entries.map((entry, i) => {
    const hash = byPath.get('drizzle/' + entry.tag + '.sql');
    if (
      !hash ||
      entry.idx !== i ||
      entry.tag.slice(0, 4) !== String(i).padStart(4, '0') ||
      entry.when <= (entries[i - 1]?.when ?? 0)
    )
      throw new Error('Migration SQL order or identity differs from journal');
    return { id: i + 1, hash, created_at: String(entry.when) };
  });
}

export function checkMigrationHistory(
  orm: ReturnType<typeof expectedOrmHistory>,
  modules: readonly {
    id: string;
    migrations: readonly { id: string; sha256: string }[];
  }[],
  actual: {
    orm: readonly Record<string, unknown>[];
    moduleSql: readonly Record<string, unknown>[];
  }
) {
  if (
    orm.length !== actual.orm.length ||
    orm.some((row, i) => {
      const found = actual.orm[i];
      return (
        !found ||
        found.id !== row.id ||
        found.hash !== row.hash ||
        String(found.created_at) !== row.created_at
      );
    })
  )
    throw new Error('Applied Drizzle history differs from captured SQL');
  const remaining = new Map<string, string>();
  for (const definition of modules)
    for (const version of definition.migrations) {
      const key = definition.id + ':' + version.id;
      if (remaining.has(key)) throw new Error('Duplicate module migration');
      remaining.set(key, version.sha256);
    }
  for (const row of actual.moduleSql) {
    const key = String(row.module_id) + ':' + String(row.migration_id);
    if (!remaining.has(key) || remaining.get(key) !== row.sha256)
      throw new Error('Unexpected module migration receipt');
    remaining.delete(key);
  }
  if (remaining.size) throw new Error('Missing module migration receipt');
}
