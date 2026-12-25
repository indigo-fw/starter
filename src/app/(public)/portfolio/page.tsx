import type { Metadata } from 'next';
import Image from 'next/image';
import { notFound } from 'next/navigation';

import { CmsSlotContent } from '@/components/CmsSlotContent';
import { Link } from '@/components/Link';
import { getContentType } from '@/config/cms';
import { siteConfig } from '@/config/site';
import { buildPageTitle } from '@/core/lib/content/title-template';
import { withMetadataSite } from '@/core/lib/seo/metadata-site';
import { currentSite } from '@/core/lib/site/registry';
import { getPageCmsOverride } from '@/lib/cms-override';
import { getLocale } from '@/lib/locale-server';
import { getServerTranslations } from '@/lib/translations-server';
import { serverTRPC } from '@/lib/trpc/server';

export async function generateMetadata(): Promise<Metadata> {
  return withMetadataSite(renderMetadata);
}
async function renderMetadata(): Promise<Metadata> {
  const locale = await getLocale();
  const __ = await getServerTranslations();
  const cms = await getPageCmsOverride('portfolio');
  const ct = getContentType('portfolio');
  if (!ct) notFound();

  return {
    title: buildPageTitle({
      configTemplate: ct.titleTemplate,
      seoTitle: cms?.seo.seoTitle,
      fallbackTitle: __('Portfolio'),
      sitename: currentSite()?.name ?? siteConfig.name,
    }),
    description:
      cms?.seo.metaDescription ||
      __('Browse our portfolio of projects and case studies.'),
    ...(cms?.seo.noindex && { robots: { index: false, follow: false } }),
    openGraph: { locale },
  };
}

export default async function PortfolioListPage() {
  const locale = await getLocale();
  const __ = await getServerTranslations();
  const api = await serverTRPC();
  const { results: items } = await api.portfolio.listPublished({
    lang: locale,
    pageSize: 100,
  });

  return (
    <div className="app-container py-12">
      <h1 className="text-3xl font-bold text-(--text-primary) sm:text-4xl">
        {__('Portfolio')}
      </h1>
      <p className="mt-2 text-(--text-muted)">
        {__('Browse our projects and case studies.')}
      </p>

      {items.length > 0 ? (
        <div className="mt-10 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((item) => (
            <Link
              key={item.id}
              href={{
                pathname: '/portfolio/[slug]',
                params: { slug: item.slug },
              }}
              className="group overflow-hidden rounded-lg border border-(--border-primary) bg-(--surface-primary) transition-shadow hover:shadow-md"
            >
              {item.featuredImage && (
                <div className="relative h-48 w-full">
                  <Image
                    src={item.featuredImage}
                    alt={item.featuredImageAlt ?? item.title}
                    fill
                    className="object-cover transition-transform group-hover:scale-105"
                  />
                </div>
              )}
              <div className="p-4">
                <h2 className="text-lg font-semibold text-(--text-primary) group-hover:text-brand-600">
                  {item.title}
                </h2>
                {item.clientName && (
                  <p className="mt-1 text-sm text-(--text-muted)">
                    {item.clientName}
                  </p>
                )}
                {item.techStack && item.techStack.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {item.techStack.slice(0, 4).map((tech) => (
                      <span key={tech} className="tag text-[11px]">
                        {tech}
                      </span>
                    ))}
                    {item.techStack.length > 4 && (
                      <span className="inline-block rounded-full bg-(--surface-secondary) px-2 py-0.5 text-[11px] text-(--text-muted)">
                        +{item.techStack.length - 4}
                      </span>
                    )}
                  </div>
                )}
                {item.completedAt && (
                  <p className="mt-2 text-xs text-(--text-muted)">
                    {new Date(item.completedAt).toLocaleDateString(locale, {
                      year: 'numeric',
                      month: 'short',
                    })}
                  </p>
                )}
              </div>
            </Link>
          ))}
        </div>
      ) : (
        <p className="mt-10 text-(--text-muted)">
          {__('No portfolio items yet.')}
        </p>
      )}

      <CmsSlotContent slug="portfolio" />
    </div>
  );
}
