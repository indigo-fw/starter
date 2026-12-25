import { CONTENT_TYPES } from '@/config/cms';
import {
  createCmsSitemapFetchers,
  resolveCmsStaticPageLocales,
} from '@/core/lib/seo/cms-sitemap';
import { withMetadataSite } from '@/core/lib/seo/metadata-site';
import {
  type SitemapStaticPage,
  generateSitemap,
} from '@/core/lib/seo/sitemap';
import { MODULE_SITEMAP_FETCHERS } from '@/generated/module-sitemap';
import { getServerAppUrl } from '@/lib/app-url';
import { DEFAULT_LOCALE, IS_MULTILINGUAL, LOCALES } from '@/lib/constants';
import { canonicalLocalePath } from '@/lib/locale';
import { db } from '@/server/db';

export const dynamic = 'force-dynamic';

const STATIC_PAGES: SitemapStaticPage[] = [
  {
    path: '/',
    changeFrequency: 'daily',
    priority: 0.9,
    defaultLocalePriority: 1,
  },
  {
    path: '/blog',
    changeFrequency: 'daily',
    priority: 0.7,
    defaultLocalePriority: 0.8,
  },
  {
    path: '/portfolio',
    changeFrequency: 'weekly',
    priority: 0.6,
    defaultLocalePriority: 0.7,
  },
  {
    path: '/showcase',
    changeFrequency: 'weekly',
    priority: 0.6,
    defaultLocalePriority: 0.7,
  },
  {
    path: '/pricing',
    changeFrequency: 'monthly',
    priority: 0.7,
    defaultLocalePriority: 0.8,
  },
];

export default async function sitemap() {
  return withMetadataSite(renderSitemap);
}

async function renderSitemap() {
  const pages = await resolveCmsStaticPageLocales(db, STATIC_PAGES, LOCALES);
  return generateSitemap(
    {
      siteUrl: getServerAppUrl(),
      locales: LOCALES,
      defaultLocale: DEFAULT_LOCALE,
      isMultilingual: IS_MULTILINGUAL,
      localePath: canonicalLocalePath,
    },
    pages,
    [...createCmsSitemapFetchers(db, CONTENT_TYPES), ...MODULE_SITEMAP_FETCHERS]
  );
}
