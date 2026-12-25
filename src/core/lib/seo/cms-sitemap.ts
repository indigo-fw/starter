import { and, desc, eq, inArray, isNull } from 'drizzle-orm';

import type { ContentTypeDeclaration } from '@/core/config/content-types';
import { publicationDue } from '@/core/lib/content/publication-time';
import type { SitemapFetcher, SitemapStaticPage } from '@/core/lib/seo/sitemap';
import { ContentStatus, PostType } from '@/core/types/cms';
import type { DbClient } from '@/server/db';
import {
  cmsCategories,
  cmsPortfolio,
  cmsPosts,
  cmsShowcase,
  cmsTerms,
} from '@/server/db/schema';

type Database = Pick<DbClient, 'select'>;
type Declaration = Pick<
  ContentTypeDeclaration,
  'id' | 'postType' | 'urlPrefix' | 'sitemapSlug' | 'sitemapConfig'
>;

/** CMS-backed coded routes follow the explicitly published editorial locale set. */
export async function resolveCmsStaticPageLocales(
  database: Database,
  pages: readonly SitemapStaticPage[],
  locales: readonly string[]
): Promise<SitemapStaticPage[]> {
  if (!pages.length) return [];
  if (!locales.length) return pages.map((page) => ({ ...page, locales: [] }));
  const slug = (page: SitemapStaticPage) =>
    page.path === '/' ? '' : page.path.replace(/^\//, '');
  const slugs = [...new Set(pages.map(slug))];
  const supported = [...new Set(locales)];
  const rows = await database
    .select({
      slug: cmsPosts.slug,
      lang: cmsPosts.lang,
      status: cmsPosts.status,
      publishedAt: cmsPosts.publishedAt,
      noindex: cmsPosts.noindex,
    })
    .from(cmsPosts)
    .where(
      and(
        eq(cmsPosts.type, PostType.PAGE),
        inArray(cmsPosts.slug, slugs),
        inArray(cmsPosts.lang, supported),
        isNull(cmsPosts.deletedAt)
      )
    )
    .limit(slugs.length * supported.length);
  const now = Date.now();
  return pages.map((page) => {
    const overrides = rows.filter((row) => row.slug === slug(page));
    if (!overrides.length) return page;
    return {
      ...page,
      locales: supported.filter(
        (locale) =>
          (page.locales === undefined || page.locales.includes(locale)) &&
          overrides.some(
            (row) =>
              row.lang === locale &&
              row.status === ContentStatus.PUBLISHED &&
              (row.publishedAt == null || row.publishedAt.getTime() <= now) &&
              !row.noindex
          )
      ),
    };
  });
}

/** Only declared public CMS types contribute; optional modules keep their own fetchers. */
export function createCmsSitemapFetchers(
  database: Database,
  declarations: readonly Declaration[]
): SitemapFetcher[] {
  const fetchers: SitemapFetcher[] = [];
  for (const declaration of declarations) {
    if (!declaration.sitemapSlug) continue;
    if (declaration.sitemapConfig) {
      fetchers.push({
        urlPrefix: declaration.urlPrefix,
        priority: declaration.sitemapConfig.priority,
        changeFrequency: declaration.sitemapConfig.changeFrequency,
        fetch: declaration.sitemapConfig.fetchEntries,
      });
      continue;
    }
    const postType = declaration.postType;
    if (postType !== undefined) {
      fetchers.push({
        urlPrefix: declaration.urlPrefix,
        priority: postType === PostType.PAGE ? 0.7 : 0.6,
        changeFrequency: 'weekly',
        fetch: (locale) =>
          database
            .select({
              slug: cmsPosts.slug,
              updatedAt: cmsPosts.updatedAt,
              translationGroup: cmsPosts.translationGroup,
            })
            .from(cmsPosts)
            .where(
              and(
                eq(cmsPosts.type, postType),
                eq(cmsPosts.status, ContentStatus.PUBLISHED),
                publicationDue(cmsPosts.publishedAt),
                eq(cmsPosts.lang, locale),
                eq(cmsPosts.noindex, false),
                isNull(cmsPosts.deletedAt)
              )
            )
            .orderBy(desc(cmsPosts.publishedAt))
            .limit(1000),
      });
    } else if (declaration.id === 'category') {
      fetchers.push({
        urlPrefix: declaration.urlPrefix,
        priority: 0.5,
        changeFrequency: 'monthly',
        fetch: (locale) =>
          database
            .select({
              slug: cmsCategories.slug,
              updatedAt: cmsCategories.updatedAt,
              translationGroup: cmsCategories.translationGroup,
            })
            .from(cmsCategories)
            .where(
              and(
                eq(cmsCategories.status, ContentStatus.PUBLISHED),
                publicationDue(cmsCategories.publishedAt),
                eq(cmsCategories.lang, locale),
                eq(cmsCategories.noindex, false),
                isNull(cmsCategories.deletedAt)
              )
            )
            .orderBy(desc(cmsCategories.publishedAt))
            .limit(500),
      });
    } else if (declaration.id === 'portfolio') {
      fetchers.push({
        urlPrefix: declaration.urlPrefix,
        priority: 0.6,
        changeFrequency: 'monthly',
        fetch: (locale) =>
          database
            .select({
              slug: cmsPortfolio.slug,
              updatedAt: cmsPortfolio.updatedAt,
              translationGroup: cmsPortfolio.translationGroup,
            })
            .from(cmsPortfolio)
            .where(
              and(
                eq(cmsPortfolio.status, ContentStatus.PUBLISHED),
                publicationDue(cmsPortfolio.publishedAt),
                eq(cmsPortfolio.lang, locale),
                eq(cmsPortfolio.noindex, false),
                isNull(cmsPortfolio.deletedAt)
              )
            )
            .orderBy(desc(cmsPortfolio.completedAt))
            .limit(500),
      });
    } else if (declaration.id === 'showcase') {
      fetchers.push({
        urlPrefix: declaration.urlPrefix,
        priority: 0.5,
        changeFrequency: 'monthly',
        fetch: (locale) =>
          database
            .select({
              slug: cmsShowcase.slug,
              updatedAt: cmsShowcase.updatedAt,
              translationGroup: cmsShowcase.translationGroup,
            })
            .from(cmsShowcase)
            .where(
              and(
                eq(cmsShowcase.status, ContentStatus.PUBLISHED),
                publicationDue(cmsShowcase.publishedAt),
                eq(cmsShowcase.lang, locale),
                eq(cmsShowcase.noindex, false),
                isNull(cmsShowcase.deletedAt)
              )
            )
            .orderBy(desc(cmsShowcase.createdAt))
            .limit(500),
      });
    } else if (declaration.id === 'tag') {
      fetchers.push({
        urlPrefix: declaration.urlPrefix,
        priority: 0.4,
        changeFrequency: 'monthly',
        fetch: (locale) =>
          database
            .select({ slug: cmsTerms.slug, updatedAt: cmsTerms.updatedAt })
            .from(cmsTerms)
            .where(
              and(
                eq(cmsTerms.taxonomyId, 'tag'),
                eq(cmsTerms.status, ContentStatus.PUBLISHED),
                eq(cmsTerms.lang, locale),
                isNull(cmsTerms.deletedAt)
              )
            )
            .orderBy(desc(cmsTerms.createdAt))
            .limit(500),
      });
    }
  }
  return fetchers;
}
