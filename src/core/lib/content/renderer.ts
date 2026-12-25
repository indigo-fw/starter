import { cache } from 'react';

import { type FileContent, findFileContent } from '@/core/lib/content/loader';
import { compileMdxPage } from '@/core/lib/markdown/mdx-compiler';
import { DEFAULT_LOCALE } from '@/lib/constants';

/**
 * React.cache()-wrapped file content lookup + MDX compilation.
 * Deduplicates within a single request (generateMetadata + page component).
 * Falls back to default locale if no locale-specific file exists.
 */
export const getCachedCompiledContent = cache(
  async (
    slug: string,
    locale: string
  ): Promise<{ html: string; content: FileContent } | null> => {
    const file = findFileContent(slug, locale, DEFAULT_LOCALE);
    if (!file) return null;

    const cacheKey = `content:${file.locale}:${slug}:${file.updatedAt.getTime()}`;
    const { title, description, seoTitle, imageAlt } = file.frontmatter;
    const { html, fields } = await compileMdxPage(
      file.content,
      { title, description, seoTitle, imageAlt },
      cacheKey,
      file.locale
    );
    return {
      html,
      content: { ...file, frontmatter: { ...file.frontmatter, ...fields } },
    };
  }
);
