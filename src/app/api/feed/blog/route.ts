import { and, desc, eq, isNull } from 'drizzle-orm';
import type { NextRequest } from 'next/server';

import { siteConfig } from '@/config/site';
import { publicationDue } from '@/core/lib/content/publication-time';
import { createRssResponse, generateRssFeed } from '@/core/lib/content/rss';
import {
  preloadContentVars,
  resolveContentVars,
} from '@/core/lib/content/vars';
import { scopedBrand } from '@/core/lib/seo/metadata-site';
import { withSiteScope } from '@/core/lib/site/route-scope';
import { ContentStatus, PostType } from '@/core/types/cms';
import { getServerAppUrl } from '@/lib/app-url';
import { DEFAULT_LOCALE, LOCALES } from '@/lib/constants';
import type { Locale } from '@/lib/constants';
import { db } from '@/server/db';
import { cmsPosts } from '@/server/db/schema';

export async function GET(request: NextRequest) {
  return withSiteScope(request, () => readFeed(request));
}

async function readFeed(request: NextRequest) {
  try {
    const brand = scopedBrand(siteConfig);
    const langParam =
      request.nextUrl.searchParams.get('lang') ?? DEFAULT_LOCALE;
    const lang: Locale = LOCALES.includes(langParam as Locale)
      ? (langParam as Locale)
      : DEFAULT_LOCALE;

    const posts = await db
      .select({
        title: cmsPosts.title,
        slug: cmsPosts.slug,
        metaDescription: cmsPosts.metaDescription,
        publishedAt: cmsPosts.publishedAt,
      })
      .from(cmsPosts)
      .where(
        and(
          eq(cmsPosts.type, PostType.BLOG),
          eq(cmsPosts.lang, lang),
          eq(cmsPosts.status, ContentStatus.PUBLISHED),
          publicationDue(cmsPosts.publishedAt),
          isNull(cmsPosts.deletedAt)
        )
      )
      .orderBy(desc(cmsPosts.publishedAt))
      .limit(20);

    const linkPrefix = lang === DEFAULT_LOCALE ? '' : `/${lang}`;

    if (
      posts.some(
        (post) =>
          post.title.includes('%') || post.metaDescription?.includes('%')
      )
    ) {
      await preloadContentVars();
    }
    const appUrl = getServerAppUrl();
    const xml = generateRssFeed(
      {
        title: `Blog | ${brand.name}`,
        link: `${appUrl}${linkPrefix}/blog`,
        description: brand.primary
          ? siteConfig.description
          : `Blog | ${brand.name}`,
        language: lang,
        feedUrl: `${appUrl}/api/feed/blog${lang !== DEFAULT_LOCALE ? `?lang=${lang}` : ''}`,
      },
      posts.map((post) => ({
        title: resolveContentVars(post.title, lang),
        link: `${appUrl}${linkPrefix}/blog/${post.slug}`,
        description: post.metaDescription
          ? resolveContentVars(post.metaDescription, lang)
          : undefined,
        pubDate: post.publishedAt ?? undefined,
      }))
    );

    return createRssResponse(xml);
  } catch {
    return new Response('Internal Server Error', { status: 500 });
  }
}
