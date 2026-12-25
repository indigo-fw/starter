/**
 * Message chunks: public catalogue keys that only one area of the site uses
 * (for example chat) stay out of the catalogue every page ships, and the
 * area's own layout adds them back for its subtree with <MessageChunk>.
 *
 * A project opts in with locales/chunks.json, a map of chunk name to source
 * path prefixes. `bun scripts/i18n/po-to-json.mjs` (also part of `bun run i18n`) writes
 * locales/build/chunks.json from the PO source references; a key enters a
 * chunk only when nothing outside the chunk's prefixes references it. Without
 * the config the manifest is empty and nothing changes.
 *
 * Server rendering always sees the whole catalogue (i18n/request.ts); only
 * the messages handed to the browser are split. A client component outside
 * its chunk's boundary renders English, so wrap every surface that renders
 * chunk components before enabling a chunk.
 */
export type Catalog = Record<string, Record<string, string>>;
/** chunk name → namespace → keys */
export type ChunkManifest = Record<string, Record<string, string[]>>;

/** The public catalogue without any chunk's keys. */
export function omitChunks(
  messages: Catalog,
  manifest: ChunkManifest
): Catalog {
  const drop = new Map<string, Set<string>>();
  for (const chunk of Object.values(manifest)) {
    for (const [ns, keys] of Object.entries(chunk)) {
      const set = drop.get(ns) ?? new Set<string>();
      for (const k of keys) set.add(k);
      drop.set(ns, set);
    }
  }
  if (drop.size === 0) return messages;
  const out: Catalog = {};
  for (const [ns, entries] of Object.entries(messages)) {
    const set = drop.get(ns);
    out[ns] = set
      ? Object.fromEntries(Object.entries(entries).filter(([k]) => !set.has(k)))
      : entries;
  }
  return out;
}

/** Only the keys of one chunk (empty when the chunk is unknown or disabled). */
export function pickChunk(
  messages: Catalog,
  manifest: ChunkManifest,
  name: string
): Catalog {
  const chunk = manifest[name] ?? {};
  const out: Catalog = {};
  for (const [ns, keys] of Object.entries(chunk)) {
    const source = messages[ns] ?? {};
    const picked: Record<string, string> = {};
    for (const k of keys) if (k in source) picked[k] = source[k]!;
    if (Object.keys(picked).length) out[ns] = picked;
  }
  return out;
}

let cached: ChunkManifest | null = null;

/** locales/build/chunks.json, or an empty manifest when it is absent. */
export async function loadChunkManifest(): Promise<ChunkManifest> {
  if (cached && process.env.NODE_ENV !== 'development') return cached;
  let manifest: ChunkManifest = {};
  try {
    // Computed specifier: the build output is gitignored, so tsc must not
    // resolve it statically (same as i18n/request.ts).
    const file = 'chunks';
    manifest = (await import(`../../../../locales/build/${file}.json`))
      .default as ChunkManifest;
  } catch {
    manifest = {};
  }
  cached = manifest;
  return manifest;
}
