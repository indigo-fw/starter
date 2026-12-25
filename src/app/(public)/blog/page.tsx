import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { CmsSlotContent } from '@/components/CmsSlotContent';
import { Link } from '@/components/Link';
import { BlogSidebar } from '@/components/public/BlogSidebar';
import { ListingCard } from '@/components/public/pages/ListingCard';
import '@/config/canonical-init';
import { getContentType } from '@/config/cms';
import { siteConfig } from '@/config/site';
import { MAX_PAGE } from '@/core/crud/router-schemas';
import { resolveRecordAssetUris } from '@/core/lib/content/asset-link';
import { buildPageTitle } from '@/core/lib/content/title-template';
import { resolveRecordVarsAsync } from '@/core/lib/content/vars';
import { buildAlternates, buildCanonicalUrl } from '@/core/lib/seo/canonical';
import { withMetadataSite } from '@/core/lib/seo/metadata-site';
import { getPageCmsLocales } from '@/core/lib/seo/page-locales';
import { currentSite } from '@/core/lib/site/registry';
import { PostType } from '@/core/types/cms';
import { getPageCmsOverride } from '@/lib/cms-override';
import { LOCALES } from '@/lib/constants';
import { localePath } from '@/lib/locale';
import { getLocale } from '@/lib/locale-server';
import { getServerTranslations } from '@/lib/translations-server';
import { serverTRPC } from '@/lib/trpc/server';

export async function generateMetadata(props: Props): Promise<Metadata> {
  return withMetadataSite(() => blogMetadata(props));
}

async function blogMetadata({ searchParams }: Props): Promise<Metadata> {
  const page = blogPage((await searchParams).page);
  const [locale, __, cms] = await Promise.all([
    getLocale(),
    getServerTranslations(),
    getPageCmsOverride('blog'),
  ]);

  const ct = getContentType('blog');
  if (!ct) notFound();
  const authoredTitle = cms?.seo.seoTitle;
  const siteSuffix = ` | ${currentSite()?.name ?? siteConfig.name}`;
  const title = buildPageTitle({
    configTemplate: ct.titleTemplate,
    seoTitle: authoredTitle?.endsWith(siteSuffix)
      ? authoredTitle.slice(0, -siteSuffix.length)
      : authoredTitle,
    fallbackTitle: __('Blog'),
    sitename: currentSite()?.name ?? siteConfig.name,
    page,
    pageLabel: __('Page'),
  });

  const description = cms?.seo.metaDescription || __('Latest blog posts');
  const base = buildCanonicalUrl('/blog', locale);
  const canonical = page === 1 ? base : base + '?page=' + page;
  let languages: Record<string, string> | undefined;
  // A translated heading does not establish an equivalent page of articles.
  if (page === 1 && cms && !cms.seo.noindex) {
    const published = await getPageCmsLocales('blog');
    const supported = LOCALES.filter((candidate) =>
      published.includes(candidate)
    );
    if (supported.some((candidate) => candidate === locale)) {
      languages = buildAlternates('/blog', supported);
    }
  }

  return {
    title,
    description,
    ...(cms?.seo.noindex && { robots: { index: false, follow: false } }),
    alternates: { canonical, ...(languages && { languages }) },
    openGraph: { title, description, locale, url: canonical, type: 'website' },
  };
}

interface Props {
  searchParams: Promise<{ page?: string | string[] }>;
}

function blogPage(raw: string | string[] | undefined) {
  if (raw === undefined || raw === '') return 1;
  if (
    typeof raw !== 'string' ||
    !/^[1-9][0-9]{0,5}$/.test(raw) ||
    Number(raw) > MAX_PAGE
  )
    notFound();
  return Number(raw);
}

export default async function BlogListPage({ searchParams }: Props) {
  const page = blogPage((await searchParams).page);

  const locale = await getLocale();
  const __ = await getServerTranslations();
  let data;
  try {
    const api = await serverTRPC();
    data = await api.cms.listPublished({
      type: PostType.BLOG,
      lang: locale,
      page,
      pageSize: 12,
    });
  } catch (error) {
    if (page > 1) throw error;
    data = null;
  }
  if (page > 1 && data && (page > data.totalPages || !data.results.length))
    notFound();

  const posts = await Promise.all(
    (data?.results ?? []).map(
      async ({
        id,
        slug,
        title,
        metaDescription,
        featuredImage,
        publishedAt,
      }) =>
        resolveRecordAssetUris(
          await resolveRecordVarsAsync(
            { id, slug, title, metaDescription, featuredImage, publishedAt },
            locale
          )
        )
    )
  );
  const heading = (await getPageCmsOverride('blog'))?.title || __('Blog');

  return (
    <div className="app-container pb-16 md:pb-20">
      <header className="py-12 text-center md:py-16 lg:py-20">
        <h1 className="page-title mx-auto mb-6 text-4xl leading-tight sm:text-5xl md:text-6xl lg:text-7xl">
          {heading}
        </h1>
        <p className="mx-auto max-w-3xl text-lg leading-relaxed text-gray-300 sm:text-xl md:text-2xl">
          {__('Discover our latest articles and updates')}
        </p>
      </header>
      <BlogSidebar lang={locale} />

      {posts.length > 0 && data ? (
        <>
          <ul className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
            {posts.map((post) => (
              <li key={post.id}>
                <ListingCard
                  title={post.title}
                  href={localePath(`/blog/${post.slug}`, locale)}
                  image={post.featuredImage}
                  description={post.metaDescription}
                  date={
                    post.publishedAt
                      ? new Date(post.publishedAt).toLocaleDateString(locale, {
                          year: 'numeric',
                          month: 'long',
                          day: 'numeric',
                        })
                      : undefined
                  }
                />
              </li>
            ))}
          </ul>
          {data.totalPages > 1 && (
            <div className="pagination mt-10">
              {page > 1 && (
                <Link
                  href={{
                    pathname: '/blog',
                    ...(page > 2 && { query: { page: String(page - 1) } }),
                  }}
                  className="pagination-btn"
                >
                  {__('Previous')}
                </Link>
              )}
              <span className="pagination-info">
                {__('Page {page} of {totalPages}', {
                  page,
                  totalPages: data.totalPages,
                })}
              </span>
              {page < data.totalPages && (
                <Link
                  href={{
                    pathname: '/blog',
                    query: { page: String(page + 1) },
                  }}
                  className="pagination-btn"
                >
                  {__('Next')}
                </Link>
              )}
            </div>
          )}
        </>
      ) : (
        <p className="text-center text-gray-300">{__('No blog posts yet.')}</p>
      )}

      <CmsSlotContent slug="blog" />
    </div>
  );
}
