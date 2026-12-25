import type { ModuleRegistryEntry } from './registry';

/**
 * Finds every database object of the paid modules: their tables, and also types, functions,
 * indexes and constraints that carry the leading word of such a table ("store_return_status").
 * A word that a free table uses too identifies nothing and is left out. `freeNames` are
 * columns of free tables, which may begin with such a word ("chat_session_id").
 */
export function paidDatabaseObject(
  tableOwners: ReadonlyMap<string, string>,
  registry: readonly Pick<ModuleRegistryEntry, 'id' | 'free'>[],
  freeNames: Iterable<string> = []
): RegExp | null {
  const free = new Set([
    'core',
    ...registry.filter((entry) => entry.free === true).map((entry) => entry.id),
  ]);
  const tables: string[] = [];
  const paidWords = new Set<string>();
  const freeWords = new Set<string>();
  for (const [table, owner] of tableOwners) {
    if (!/^[a-z_][a-z0-9_]{0,127}$/.test(table))
      throw new Error('Unclassified SQL table identity');
    const word = table.match(/^([a-z0-9]+)_/)?.[1];
    if (free.has(owner)) {
      if (word) freeWords.add(word);
      continue;
    }
    tables.push(table);
    if (word) paidWords.add(word);
  }
  if (!tables.length) return null;
  const words = [...paidWords].filter((word) => !freeWords.has(word));
  const names = [...tables];
  if (words.length) {
    const allowed = [...freeNames].filter(
      (name) => /^[a-z_][a-z0-9_]*$/.test(name) && !tables.includes(name)
    );
    const except = allowed.length
      ? '(?!(?:' + allowed.join('|') + ')(?![a-z0-9_]))'
      : '';
    names.push(except + '(?:indigo_)?(?:' + words.join('|') + ')_[a-z0-9_]+');
  }
  return new RegExp(
    '(?<![a-z0-9_])(?:' + names.join('|') + ')(?![a-z0-9_])',
    'i'
  );
}

/** Historical SQL and Drizzle snapshots are source too; removing a paid folder alone cannot authorize shipping them. */
export function assertFreeDatabaseFiles(
  files: readonly { path: string; content: string }[],
  tableOwners: ReadonlyMap<string, string>,
  registry: readonly Pick<ModuleRegistryEntry, 'id' | 'free'>[],
  freeNames: Iterable<string> = []
): void {
  const forbidden = paidDatabaseObject(tableOwners, registry, freeNames);
  let bytes = 0;
  if (files.length > 2048)
    throw new Error('Database distribution file limit exceeded');
  for (const file of files) {
    if (!/^drizzle\/(?:[^/]+\.sql|meta\/[^/]+\.json)$/.test(file.path))
      continue;
    const size = Buffer.byteLength(file.content);
    if (size > 8 * 1024 * 1024 || (bytes += size) > 64 * 1024 * 1024)
      throw new Error('Database distribution size limit exceeded');
    if (forbidden?.test(file.content))
      throw new Error(
        'Public starter database history contains paid module objects: ' +
          file.path +
          '. Prepare and verify a fresh free schema artifact; never rewrite an existing application history.'
      );
  }
}
