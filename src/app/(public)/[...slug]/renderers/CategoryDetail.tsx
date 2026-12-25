import { getCachedCategory, getCachedTRPC } from '../data';
import { getCategoryTranslationSiblings } from '../queries';

import { CONTENT_TYPES } from '@/config/cms';
import { SHORTCODE_COMPONENTS } from '@/config/shortcodes';
import { PostCard } from '@/core/components/PostCard';
import { ShortcodeRenderer } from '@/core/components/content/ShortcodeRenderer';
import { PageLanguages } from '@/core/components/i18n/PageLanguages';
import { PostType } from '@/core/types/cms';
import { localePath } from '@/lib/locale';
import { getLocale } from '@/lib/locale-server';
import { getServerTranslations } from '@/lib/translations-server';

interface Props {
  slug: string;
}

export async function CategoryDetail({ slug }: Props) {
  const locale = await getLocale();
  const __ = await getServerTranslations();
  const cat = await getCachedCategory(slug, locale);
  const prefix = CONTENT_TYPES.find((c) => c.id === 'category')?.urlPrefix;
  const siblings = cat.translationGroup
    ? getCategoryTranslationSiblings(cat.id)
    : Promise.resolve([]);

  // Sequential: listPublished needs cat.id from getBySlug above
  const api = await getCachedTRPC();
  const posts = await api.cms.listPublished({
    type: PostType.BLOG,
    lang: locale,
    categoryId: cat.id,
    pageSize: 20,
  });

  return (
    <div className="mx-auto max-w-3xl px-4 py-12">
      {prefix && (
        <PageLanguages
          slug={slug}
          prefix={prefix}
          siblings={[{ lang: cat.lang, slug }, ...(await siblings)]}
        />
      )}
      <h1 className="text-3xl font-bold text-(--text-primary) sm:text-4xl">
        {cat.title}
      </h1>

      {cat.content && (
        <div className="prose mt-6 max-w-none prose-gray dark:prose-invert">
          <ShortcodeRenderer
            content={cat.content}
            components={SHORTCODE_COMPONENTS}
          />
        </div>
      )}

      {posts.results.length > 0 && (
        <div className="mt-10">
          <h2 className="text-xl font-semibold text-(--text-primary)">
            {__('Posts in this category')}
          </h2>
          <div className="mt-4 space-y-6">
            {posts.results.map((post) => (
              <PostCard
                key={post.id}
                title={post.title}
                href={localePath(`/blog/${post.slug}`, locale)}
                metaDescription={post.metaDescription}
                publishedAt={post.publishedAt}
                tags={post.tags}
                locale={locale}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
