/**
 * Interface texts staff corrected in the dashboard, on top of the catalogue of the build.
 * Stored in one option per language, so a correction needs no new build.
 */
import { eq } from 'drizzle-orm';

import { registerMemoryStat } from '@/core/lib/infra/memory-stats';
import { db } from '@/server/db';
import { cmsOptions } from '@/server/db/schema/cms';

export type Catalog = Record<string, Record<string, string>>;
/** How long another server process may still show the earlier text. */
const FRESH_MS = 60_000;
export const translationOption = (locale: string) =>
  'site.translations.' + locale;

type Entry = { until: number; raw: string; texts: Catalog; merged?: Catalog };
const key = Symbol.for('indigo.translation-overrides');
const cache = ((
  globalThis as typeof globalThis & { [key]?: Map<string, Entry> }
)[key] ??= new Map<string, Entry>());
// One entry per language, so nothing has to be evicted.
registerMemoryStat('i18n.correctedCatalogs', () => cache.size);

export const forgetTranslationOverrides = (locale: string) =>
  void cache.delete(locale);

async function read(locale: string): Promise<Entry> {
  const known = cache.get(locale);
  if (known && known.until > Date.now()) return known;
  const until = Date.now() + FRESH_MS;
  try {
    const [row] = await db
      .select({ value: cmsOptions.value })
      .from(cmsOptions)
      .where(eq(cmsOptions.key, translationOption(locale)))
      .limit(1);
    const raw = JSON.stringify(row?.value ?? {});
    // The same object as before keeps one catalogue in memory, see i18n/request.ts.
    const entry =
      known?.raw === raw
        ? { ...known, until }
        : { until, raw, texts: JSON.parse(raw) as Catalog };
    cache.set(locale, entry);
    return entry;
  } catch {
    // A page never fails because of a corrected word.
    const entry = known ? { ...known, until } : { until, raw: '{}', texts: {} };
    cache.set(locale, entry);
    return entry;
  }
}

/** Only the corrections, for the editor. */
export const translationOverrides = async (locale: string) =>
  (await read(locale)).texts;

/** The catalogue of the build with those corrections on top. */
export async function withTranslationOverrides(
  locale: string,
  built: Catalog
): Promise<Catalog> {
  const entry = await read(locale);
  if (entry.raw === '{}') return built;
  if (entry.merged) return entry.merged;
  const merged = { ...built };
  for (const [namespace, texts] of Object.entries(entry.texts))
    merged[namespace] = { ...built[namespace], ...texts };
  entry.merged = merged;
  return merged;
}
