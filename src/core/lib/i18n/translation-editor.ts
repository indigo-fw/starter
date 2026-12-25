import {
  type Catalog,
  forgetTranslationOverrides,
  translationOption,
  translationOverrides,
} from './translation-overrides';
import { CONTEXT_SEPARATOR } from './translation-shared';
import { TRPCError } from '@trpc/server';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { LOCALES } from '@/lib/constants';
import type { DrizzleDB } from '@/server/db';
import { cmsAuditLog } from '@/server/db/schema/audit';
import { cmsOptions } from '@/server/db/schema/cms';

const PAGE = 30;
/** Every page of the site loads them, so the list stays short. */
const MAX_CHANGES = 1000;
const locale = z.enum(LOCALES);
export const translationList = z.strictObject({
  locale,
  search: z.string().trim().max(200).default(''),
  changed: z.boolean().default(false),
  page: z.number().int().min(1).max(1000).default(1),
});
export const translationChange = z.strictObject({
  locale,
  namespace: z.string().min(1).max(100),
  key: z.string().min(1).max(5000),
  /** The text staff saw, so two editors never overwrite each other. */
  expected: z.string().max(10000),
  /** Null brings back the text the site was built with. */
  text: z.string().trim().min(1).max(5000).nullable(),
});

/** What the build shipped. The editor changes only texts which exist there. */
async function catalogue(name: string): Promise<Catalog> {
  try {
    return (await import(`../../../../locales/build/${name}.json`))
      .default as Catalog;
  } catch {
    return {};
  }
}
const english = (key: string) =>
  key.replace(/@@@/g, '.').split(CONTEXT_SEPARATOR)[0] ?? key;
const parts = (text: string) =>
  [...(text.match(/<[^<>]*>|\{\w+/g) ?? [])].sort().join(' ');

export async function listTranslations(
  input: z.output<typeof translationList>
) {
  const [built, saved] = await Promise.all([
    catalogue(input.locale),
    translationOverrides(input.locale),
  ]);
  const term = input.search.toLowerCase();
  const found: {
    namespace: string;
    key: string;
    english: string;
    built: string;
    text: string;
    changed: boolean;
  }[] = [];
  let changes = 0;
  for (const [namespace, entries] of Object.entries(built))
    for (const [key, original] of Object.entries(entries)) {
      const own = saved[namespace]?.[key];
      if (own !== undefined) changes++;
      if (input.changed && own === undefined) continue;
      const source = english(key);
      const text = own ?? original;
      if (
        term &&
        !source.toLowerCase().includes(term) &&
        !text.toLowerCase().includes(term)
      )
        continue;
      found.push({
        namespace,
        key,
        english: source,
        built: original,
        text,
        changed: own !== undefined,
      });
    }
  const from = (input.page - 1) * PAGE;
  return {
    total: found.length,
    changes,
    more: found.length > from + PAGE,
    items: found.slice(from, from + PAGE),
  };
}

/** The old text stays in the audit log, which is also the history of the entry. */
export async function changeTranslation(
  db: DrizzleDB,
  actorId: string,
  input: z.output<typeof translationChange>
) {
  const original = (await catalogue(input.locale))[input.namespace]?.[
    input.key
  ];
  if (original === undefined)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Text not found' });
  if (input.text !== null && parts(input.text) !== parts(original))
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'Keep the names in curly brackets and the tags exactly as they are.',
    });
  const option = translationOption(input.locale);
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${option},0))`
    );
    const [row] = await tx
      .select({ value: cmsOptions.value })
      .from(cmsOptions)
      .where(eq(cmsOptions.key, option))
      .limit(1);
    const saved = structuredClone((row?.value ?? {}) as Catalog);
    const entries = (saved[input.namespace] ??= {});
    const before = entries[input.key] ?? original;
    if (before !== input.expected)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Somebody changed this text in the meantime. Read it again.',
      });
    if (input.text === null || input.text === original)
      delete entries[input.key];
    else entries[input.key] = input.text;
    const count = Object.values(saved).reduce(
      (sum, texts) => sum + Object.keys(texts).length,
      0
    );
    if (count > MAX_CHANGES)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Too many changed texts. Ask for a new translation file.',
      });
    await tx
      .insert(cmsOptions)
      .values({ key: option, value: saved })
      .onConflictDoUpdate({
        target: cmsOptions.key,
        set: { value: saved, updatedAt: new Date() },
      });
    await tx.insert(cmsAuditLog).values({
      userId: actorId,
      action: 'translation.change',
      entityType: 'translation',
      entityId: input.locale,
      metadata: {
        namespace: input.namespace,
        key: english(input.key).slice(0, 300),
        before,
        after: input.text ?? original,
      },
    });
  });
  forgetTranslationOverrides(input.locale);
}
