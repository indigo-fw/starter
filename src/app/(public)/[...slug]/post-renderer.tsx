import { publishedByline } from './byline';
import { getCachedPost } from './data';
import { getPostTranslationSiblings } from './queries';
import type { ContentRendererConfig } from './renderer-registry';
import { buildAlternates } from './resolve';

import '@/config/canonical-init';
import { siteConfig } from '@/config/site';
import { buildCanonicalUrl } from '@/core/lib/seo/canonical';
import { applyFallbackMetadata } from '@/core/lib/seo/fallback-metadata';
import { currentSite } from '@/core/lib/site/registry';
import type { Locale } from '@/lib/constants';

export function createPostContentRenderer(
  postType: number,
  urlPrefix: string
): ContentRendererConfig {
  return {
    async render({ slug, locale, preview }) {
      // Read here, not first in the component: only then can the page catch a missing
      // record and look for a redirect. The component reuses the same cached read.
      await getCachedPost(slug, postType, locale, preview);
      const { PostDetail } = await import('./renderers/PostDetail');
      return <PostDetail slug={slug} postType={postType} preview={preview} />;
    },
    async generateMetadata({ slug, locale, baseUrl }) {
      const post = await getCachedPost(slug, postType, locale);
      const [siblings, byline] = await Promise.all([
        post.noindex
          ? []
          : getPostTranslationSiblings(post.id, { indexableOnly: true }),
        post.noindex || (post as { isFallback?: boolean }).isFallback
          ? []
          : publishedByline(post.id, postType),
      ]);
      const languages = buildAlternates(
        baseUrl,
        siblings,
        locale as Locale,
        slug,
        urlPrefix
      );

      return applyFallbackMetadata(
        {
          title:
            post.seoTitle ||
            `${post.title} | ${currentSite()?.name ?? siteConfig.name}`,
          description: post.metaDescription ?? undefined,
          ...(byline.length && {
            authors: byline.map(({ name, url }) => ({ name, url })),
          }),
          robots: post.noindex ? { index: false, follow: false } : undefined,
          alternates: {
            canonical: buildCanonicalUrl(urlPrefix + slug, locale),
            ...(languages && { languages }),
          },
          openGraph: {
            type: 'article',
            ...(byline.length && { authors: byline.map(({ url }) => url) }),
            locale,
            ...(post.publishedAt && {
              publishedTime: new Date(post.publishedAt).toISOString(),
            }),
            ...(post.updatedAt && {
              modifiedTime: new Date(post.updatedAt).toISOString(),
            }),
            ...(post.featuredImage && {
              images: [
                {
                  url: post.featuredImage,
                  alt: post.featuredImageAlt ?? post.title,
                },
              ],
            }),
          },
        },
        (post as { isFallback?: boolean }).isFallback,
        urlPrefix + slug
      );
    },
  };
}
