import { publishedByline } from '../byline';
import { getCachedPost, getCachedTRPC } from '../data';
import { getAncestors, getPostTranslationSiblings } from '../queries';
import Image from 'next/image';

import { Link } from '@/components/Link';
import { CONTENT_TYPES } from '@/config/cms';
import { SHORTCODE_COMPONENTS } from '@/config/shortcodes';
import { siteConfig } from '@/config/site';
import { PostCard } from '@/core/components/PostCard';
import { ShortcodeRenderer } from '@/core/components/content/ShortcodeRenderer';
import { PageLanguages } from '@/core/components/i18n/PageLanguages';
import {
  SafeJsonLd,
  StructuredData,
} from '@/core/components/seo/StructuredData';
import { buildCanonicalUrl } from '@/core/lib/seo/canonical';
import {
  buildArticleJsonLd,
  buildBreadcrumbJsonLd,
} from '@/core/lib/seo/json-ld';
import { withMetadataSite } from '@/core/lib/seo/metadata-site';
import { currentSite } from '@/core/lib/site/registry';
import { PostType } from '@/core/types/cms';
import { CONTENT_SLOTS, ContentSlot } from '@/generated/content-slots';
import type { Locale } from '@/lib/constants';
import { localePath } from '@/lib/locale';
import { getLocale } from '@/lib/locale-server';
import { getServerTranslations } from '@/lib/translations-server';

interface Props {
  slug: string;
  postType: number;
  preview?: string;
}

export async function PostDetail(props: Props) {
  return withMetadataSite((origin) =>
    renderPostDetail(props, origin ?? siteConfig.url)
  );
}

type Api = Awaited<ReturnType<typeof getCachedTRPC>>;
/** Articles with the same tags, or the newest ones when an article shares none. */
async function readRelatedPosts(api: Api, postId: string, lang: Locale) {
  const tagged = await api.cms.getRelatedPosts({ postId, lang, limit: 4 });
  if (tagged.length) return tagged;
  const { results } = await api.cms.listPublished({
    type: PostType.BLOG,
    lang,
    pageSize: 5,
  });
  return results.filter((item) => item.id !== postId).slice(0, 4);
}

async function renderPostDetail(
  { slug, postType, preview }: Props,
  siteUrl: string
) {
  const locale = await getLocale();
  const __ = await getServerTranslations();
  const post = await getCachedPost(slug, postType, locale, preview);
  const api = await getCachedTRPC();

  const isBlog = postType === PostType.BLOG;
  const isPage = postType === PostType.PAGE;
  const contentType = CONTENT_TYPES.find((type) => type.postType === postType);
  const urlPrefix = contentType?.urlPrefix ?? '/';
  // Parallel: tags + related posts + ancestors + author name
  const [postTags, relatedPosts, ancestors, editorialAuthors, siblings] =
    await Promise.all([
      api.tags
        .getForObject({ objectId: post.id })
        .catch(() => [] as { id: string; name: string; slug: string }[]),
      isBlog
        ? readRelatedPosts(api, post.id, locale).catch(() => [])
        : Promise.resolve([]),
      isPage && post.parentId
        ? getAncestors(post.id).catch(() => [])
        : Promise.resolve([]),
      publishedByline(post.id, postType),
      preview === undefined && post.translationGroup
        ? getPostTranslationSiblings(post.id)
        : [],
    ]);
  const hasByline = editorialAuthors.length > 0;
  const authorProfiles = contentType?.authorInJsonLd
    ? editorialAuthors
    : undefined;

  return (
    <article className="mx-auto max-w-3xl px-4 py-12">
      <PageLanguages
        slug={slug}
        prefix={urlPrefix}
        siblings={
          preview === undefined ? [{ lang: post.lang, slug }, ...siblings] : []
        }
      />
      {preview && (
        <div className="mb-6 rounded-md border border-yellow-200 bg-yellow-50 px-4 py-2 text-sm text-yellow-800 dark:border-yellow-500/30 dark:bg-yellow-500/15 dark:text-yellow-300">
          {__('Preview mode — this content is not yet published.')}
        </div>
      )}

      {/* Breadcrumb for hierarchical pages */}
      {ancestors.length > 0 && (
        <nav className="mb-6 text-sm text-(--text-muted)">
          {ancestors.map((a, i) => (
            <span key={a.slug}>
              <Link
                href={{ pathname: '/[slug]', params: { slug: a.slug } }}
                className="hover:text-(--text-secondary) hover:underline"
              >
                {a.title}
              </Link>
              {i < ancestors.length && <span className="mx-1.5">/</span>}
            </span>
          ))}
          <span className="text-(--text-secondary)">{post.title}</span>
        </nav>
      )}

      {post.featuredImage && (
        <div
          className="relative mb-8 w-full"
          style={{ maxHeight: '400px', height: '400px' }}
        >
          <Image
            src={post.featuredImage}
            alt={post.featuredImageAlt ?? post.title}
            fill
            className="rounded-lg object-cover"
          />
        </div>
      )}

      <h1 className="text-3xl font-bold text-(--text-primary) sm:text-4xl">
        {post.title}
      </h1>

      {(post.publishedAt || hasByline) && (
        <div className="mt-3 flex flex-wrap items-center gap-x-2 text-sm text-(--text-muted)">
          {editorialAuthors.length > 0 && (
            <span>
              {editorialAuthors.map(({ slug, name }, index) => (
                <span key={slug}>
                  {index > 0 && ', '}
                  <Link
                    href={{
                      pathname: '/author/[slug]',
                      params: { slug: encodeURIComponent(slug) },
                    }}
                    rel="author"
                    className="underline"
                  >
                    {name}
                  </Link>
                </span>
              ))}
            </span>
          )}
          {hasByline && post.publishedAt && (
            <span aria-hidden="true">&middot;</span>
          )}
          {post.publishedAt && (
            <time dateTime={new Date(post.publishedAt).toISOString()}>
              {new Date(post.publishedAt).toLocaleDateString(locale, {
                year: 'numeric',
                month: 'long',
                day: 'numeric',
              })}
            </time>
          )}
        </div>
      )}

      {/* Tags */}
      {postTags.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-1.5">
          {postTags.map((tag) => (
            <Link
              key={tag.slug}
              href={{ pathname: '/tag/[slug]', params: { slug: tag.slug } }}
              className="tag"
            >
              {tag.name}
            </Link>
          ))}
        </div>
      )}

      <div className="prose mt-8 max-w-none prose-gray dark:prose-invert">
        <ShortcodeRenderer
          content={post.content}
          components={SHORTCODE_COMPONENTS}
        />
      </div>

      {/* Related Posts */}
      {relatedPosts.length > 0 && (
        <section className="mt-12 border-t border-(--border-secondary) pt-8">
          <h2 className="text-xl font-semibold text-(--text-primary)">
            Related Posts
          </h2>
          <ul className="mt-4 space-y-4">
            {relatedPosts.map((related) => {
              const relatedPrefix =
                CONTENT_TYPES.find((type) => type.postType === related.type)
                  ?.urlPrefix ?? '/';
              const relHref = localePath(relatedPrefix + related.slug, locale);
              return (
                <li key={related.id}>
                  <PostCard
                    title={related.title}
                    href={relHref}
                    metaDescription={related.metaDescription}
                    publishedAt={related.publishedAt}
                    locale={locale}
                  />
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* Module-contributed footer (e.g. core-comments' CommentSection) */}
      {isBlog && CONTENT_SLOTS['post-footer']?.length ? (
        <section className="mt-12 border-t border-(--border-secondary) pt-8">
          <ContentSlot
            slot="post-footer"
            targetType="post"
            targetId={post.id}
          />
        </section>
      ) : null}

      {/* JSON-LD: manual override or auto-generated */}
      {post.jsonLd ? (
        <SafeJsonLd raw={post.jsonLd} />
      ) : (
        <StructuredData
          data={buildArticleJsonLd({
            title: post.title,
            description: post.metaDescription,
            url: buildCanonicalUrl(urlPrefix + slug, locale),
            image: post.featuredImage,
            imageAlt: post.featuredImageAlt,
            publishedAt: post.publishedAt,
            updatedAt: post.updatedAt,
            authorProfiles,
            locale,
            siteName: currentSite()?.name ?? siteConfig.name,
            siteUrl,
            type: isBlog ? 'BlogPosting' : 'Article',
          })}
        />
      )}

      {/* BreadcrumbList for hierarchical pages */}
      {ancestors.length > 0 && (
        <StructuredData
          data={buildBreadcrumbJsonLd([
            ...ancestors.map((a) => ({
              name: a.title,
              url: buildCanonicalUrl(`/${a.slug}`, locale),
            })),
            {
              name: post.title,
              url: buildCanonicalUrl(urlPrefix + slug, locale),
            },
          ])}
        />
      )}
    </article>
  );
}
