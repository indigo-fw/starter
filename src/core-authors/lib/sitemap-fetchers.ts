import { isPublicAuthorSlug } from './public-author';

import { cmsAuthors } from '@/core-authors/schema/authors';
import type { SitemapFetcher } from '@/core/lib/seo/sitemap';
import { DEFAULT_LOCALE } from '@/lib/constants';
import { db } from '@/server/db';

/** Author profile pages — contributed to the sitemap via module config. */
export const authorsSitemapFetcher: SitemapFetcher = {
  urlPrefix: '/author/',
  priority: 0.5,
  changeFrequency: 'monthly',
  fetch: async (locale) => {
    if (locale !== DEFAULT_LOCALE) return [];
    const rows = await db
      .select({ slug: cmsAuthors.slug, updatedAt: cmsAuthors.updatedAt })
      .from(cmsAuthors)
      .orderBy(cmsAuthors.name)
      .limit(500);
    return rows
      .filter(({ slug }) => isPublicAuthorSlug(slug))
      .map((row) => ({ ...row, slug: encodeURIComponent(row.slug) }));
  },
};
