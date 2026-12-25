import { and, desc, eq, isNull } from 'drizzle-orm';
import type { NextRequest } from 'next/server';

import { siteConfig } from '@/config/site';
import { publicationDue } from '@/core/lib/content/publication-time';
import { createRssResponse, generateRssFeed } from '@/core/lib/content/rss';
import {
  preloadContentVars,
  resolveContentVars,
} from '@/core/lib/content/vars';
import { currentSite } from '@/core/lib/site/registry';
import { withSiteScope } from '@/core/lib/site/route-scope';
import { ContentStatus, PostType } from '@/core/types/cms';
import { getServerAppUrl } from '@/lib/app-url';
import { DEFAULT_LOCALE, LOCALES } from '@/lib/constants';
import type { Locale } from '@/lib/constants';
import { db } from '@/server/db';
import { cmsPosts, cmsTermRelationships, cmsTerms } from '@/server/db/schema';

interface RouteParams {
  params: Promise<{ slug: string }>;
}

export async function GET(request: NextRequest, context: RouteParams) {
  return withSiteScope(request, () => readFeed(request, context));
}

async function readFeed(request: NextRequest, { params }: RouteParams) {
  try {
    const { slug } = await params;
    const langParam =
      request.nextUrl.searchParams.get('lang') ?? DEFAULT_LOCALE;
    const lang: Locale = LOCALES.includes(langParam as Locale)
      ? (langParam as Locale)
      : DEFAULT_LOCALE;

    const [tag] = await db
      .select({ id: cmsTerms.id, name: cmsTerms.name })
      .from(cmsTerms)
      .where(
        and(
          eq(cmsTerms.taxonomyId, 'tag'),
          eq(cmsTerms.slug, slug),
          eq(cmsTerms.lang, lang),
          eq(cmsTerms.status, ContentStatus.PUBLISHED),
          isNull(cmsTerms.deletedAt)
        )
      )
      .limit(1);

    if (!tag) {
      return new Response('Tag not found', { status: 404 });
    }

    const posts = await db
      .select({
        title: cmsPosts.title,
        slug: cmsPosts.slug,
        type: cmsPosts.type,
        metaDescription: cmsPosts.metaDescription,
        publishedAt: cmsPosts.publishedAt,
      })
      .from(cmsPosts)
      .innerJoin(
        cmsTermRelationships,
        and(
          eq(cmsPosts.id, cmsTermRelationships.objectId),
          eq(cmsTermRelationships.taxonomyId, 'tag'),
          eq(cmsTermRelationships.termId, tag.id)
        )
      )
      .where(
        and(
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
        title: `Posts tagged "${tag.name}" | ${currentSite()?.name ?? siteConfig.name}`,
        link: `${appUrl}${linkPrefix}/tag/${slug}`,
        description: `Posts tagged with "${tag.name}"`,
        language: lang,
        feedUrl: `${appUrl}/api/feed/tag/${slug}${lang !== DEFAULT_LOCALE ? `?lang=${lang}` : ''}`,
      },
      posts.map((post) => ({
        title: resolveContentVars(post.title, lang),
        link:
          post.type === PostType.BLOG
            ? `${appUrl}${linkPrefix}/blog/${post.slug}`
            : `${appUrl}${linkPrefix}/${post.slug}`,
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
