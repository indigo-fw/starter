import { cache } from 'react';

import { and, asc, eq, isNull } from 'drizzle-orm';
import 'server-only';

import { publicationDue } from '@/core/lib/content/publication-time';
import { ContentStatus, PostType } from '@/core/types/cms';
import type { DbClient } from '@/server/db';
import { db } from '@/server/db';
import { cmsPosts } from '@/server/db/schema/cms';

type PageLocaleDatabase = Pick<DbClient, 'select'>;

/** Exact coded-route overrides, not translation siblings of arbitrary CMS slugs. */
export function publishedPageLocalesQuery(
  database: PageLocaleDatabase,
  slug: string
) {
  return database
    .select({ lang: cmsPosts.lang })
    .from(cmsPosts)
    .where(
      and(
        eq(cmsPosts.type, PostType.PAGE),
        eq(cmsPosts.slug, slug),
        eq(cmsPosts.status, ContentStatus.PUBLISHED),
        publicationDue(cmsPosts.publishedAt),
        eq(cmsPosts.noindex, false),
        isNull(cmsPosts.deletedAt)
      )
    )
    .orderBy(asc(cmsPosts.lang))
    .limit(100);
}

export const getPublishedPageLocales = cache(
  async (database: PageLocaleDatabase, slug: string): Promise<string[]> => {
    const rows = await publishedPageLocalesQuery(database, slug);
    return [...new Set(rows.map((row) => row.lang))];
  }
);

/** A failed read must not advertise translations whose availability is unknown. */
export async function getPageCmsLocales(slug: string): Promise<string[]> {
  try {
    return await getPublishedPageLocales(db, slug);
  } catch {
    return [];
  }
}
