/**
 * Side-effect module — registers all content type renderers into the registry.
 *
 * Import once at the top of page.tsx (and generateMetadata) via:
 *   import './register-renderers';
 *
 * Post-backed types use their declared postType and urlPrefix automatically.
 * To add a non-post content type renderer:
 *   1. Create the renderer component in renderers/
 *   2. Call registerContentRenderer() here
 *   3. Await its cached read in `render`, so that the page can catch a missing record
 *      and send an old address to the current one
 */
import React from 'react';

import {
  getCachedCategory,
  getCachedPortfolio,
  getCachedShowcase,
  getCachedTag,
} from './data';
import { createPostContentRenderer } from './post-renderer';
import {
  getCategoryTranslationSiblings,
  getPortfolioTranslationSiblings,
  getShowcaseTranslationSiblings,
} from './queries';
import { registerContentRenderer } from './renderer-registry';
import { buildAlternates } from './resolve';

import '@/config/canonical-init';
import { CONTENT_TYPES } from '@/config/cms';
import { siteConfig } from '@/config/site';
import { buildCanonicalUrl } from '@/core/lib/seo/canonical';
import { applyFallbackMetadata } from '@/core/lib/seo/fallback-metadata';
import { currentSite } from '@/core/lib/site/registry';

// ── page / blog (post-backed) ─────────────────────────────────────────────────

for (const contentType of CONTENT_TYPES) {
  if (contentType.postType === undefined) continue;
  registerContentRenderer(
    contentType.id,
    createPostContentRenderer(contentType.postType, contentType.urlPrefix)
  );
}

// ── tag ───────────────────────────────────────────────────────────────────────

registerContentRenderer('tag', {
  async render({ slug, locale, currentPage }) {
    await getCachedTag(slug, locale);
    const { TagDetail } = await import('./renderers/TagDetail');
    return <TagDetail slug={slug} currentPage={currentPage} />;
  },
  async generateMetadata({ slug, locale, baseUrl: _baseUrl }) {
    const tag = await getCachedTag(slug, locale);
    return applyFallbackMetadata(
      {
        title: `${tag.name} | ${currentSite()?.name ?? siteConfig.name}`,
        description: `Browse all posts tagged with "${tag.name}".`,
        alternates: { canonical: buildCanonicalUrl(`/tag/${slug}`, locale) },
        openGraph: { locale },
      },
      (tag as { isFallback?: boolean }).isFallback,
      `/tag/${slug}`
    );
  },
});

// ── portfolio ─────────────────────────────────────────────────────────────────

registerContentRenderer('portfolio', {
  async render({ slug, locale, preview }) {
    await getCachedPortfolio(slug, locale, preview);
    const { PortfolioDetail } = await import('./renderers/PortfolioDetail');
    return <PortfolioDetail slug={slug} preview={preview} />;
  },
  async generateMetadata({ slug, locale, baseUrl }) {
    const item = await getCachedPortfolio(slug, locale);
    const siblings = item.noindex
      ? []
      : await getPortfolioTranslationSiblings(item.id, { indexableOnly: true });
    const languages = buildAlternates(
      baseUrl,
      siblings,
      locale as import('@/lib/constants').Locale,
      slug,
      '/portfolio/'
    );
    return applyFallbackMetadata(
      {
        title:
          item.seoTitle ||
          `${item.title} | ${currentSite()?.name ?? siteConfig.name}`,
        description: item.metaDescription ?? undefined,
        robots: item.noindex ? { index: false, follow: false } : undefined,
        alternates: {
          canonical: buildCanonicalUrl(`/portfolio/${slug}`, locale),
          ...(languages && { languages }),
        },
        openGraph: {
          type: 'article',
          locale,
          ...(item.featuredImage && {
            images: [
              {
                url: item.featuredImage,
                alt: item.featuredImageAlt ?? item.title,
              },
            ],
          }),
        },
      },
      (item as { isFallback?: boolean }).isFallback,
      `/portfolio/${slug}`
    );
  },
});

// ── showcase ─────────────────────────────────────────────────────────────────

registerContentRenderer('showcase', {
  async render({ slug, locale, preview }) {
    await getCachedShowcase(slug, locale, preview);
    const { ShowcaseDetail } = await import('./renderers/ShowcaseDetail');
    return <ShowcaseDetail slug={slug} preview={preview} />;
  },
  async generateMetadata({ slug, locale, baseUrl }) {
    const item = await getCachedShowcase(slug, locale);
    const siblings = item.noindex
      ? []
      : await getShowcaseTranslationSiblings(item.id, { indexableOnly: true });
    const languages = buildAlternates(
      baseUrl,
      siblings,
      locale as import('@/lib/constants').Locale,
      slug,
      '/showcase/'
    );
    return applyFallbackMetadata(
      {
        title:
          item.seoTitle ||
          `${item.title} | ${currentSite()?.name ?? siteConfig.name}`,
        description: item.metaDescription ?? undefined,
        robots: item.noindex ? { index: false, follow: false } : undefined,
        alternates: {
          canonical: buildCanonicalUrl(`/showcase/${slug}`, locale),
          ...(languages && { languages }),
        },
        openGraph: {
          type: 'article',
          locale,
          ...(item.thumbnailUrl && {
            images: [{ url: item.thumbnailUrl, alt: item.title }],
          }),
        },
      },
      (item as { isFallback?: boolean }).isFallback,
      `/showcase/${slug}`
    );
  },
});

// ── category ──────────────────────────────────────────────────────────────────

registerContentRenderer('category', {
  async render({ slug, locale }) {
    await getCachedCategory(slug, locale);
    const { CategoryDetail } = await import('./renderers/CategoryDetail');
    return <CategoryDetail slug={slug} />;
  },
  async generateMetadata({ slug, locale, baseUrl }) {
    const cat = await getCachedCategory(slug, locale);
    const siblings = cat.noindex
      ? []
      : await getCategoryTranslationSiblings(cat.id, { indexableOnly: true });
    const languages = buildAlternates(
      baseUrl,
      siblings,
      locale as import('@/lib/constants').Locale,
      slug,
      '/category/'
    );
    return applyFallbackMetadata(
      {
        title:
          cat.seoTitle ||
          `${cat.title} | ${currentSite()?.name ?? siteConfig.name}`,
        description: cat.metaDescription ?? undefined,
        robots: cat.noindex ? { index: false, follow: false } : undefined,
        alternates: {
          canonical: buildCanonicalUrl(`/category/${slug}`, locale),
          ...(languages && { languages }),
        },
        openGraph: { locale },
      },
      (cat as { isFallback?: boolean }).isFallback,
      `/category/${slug}`
    );
  },
});
