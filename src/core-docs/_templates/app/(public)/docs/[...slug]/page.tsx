import { getCachedDoc, getCachedNavigation } from '../data';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { siteConfig } from '@/config/site';
import { DocRenderer } from '@/core-docs/components/DocRenderer';
import { DocSidebar } from '@/core-docs/components/DocSidebar';
import { DocsTabsHydrator } from '@/core-docs/components/DocsTabsHydrator';
import { getLocale } from '@/core/lib/i18n/locale-server';
import { getServerTranslations } from '@/core/lib/i18n/translations-server';
import { withMetadataSite } from '@/core/lib/seo/metadata-site';
import { currentSite } from '@/core/lib/site/registry';

import '@/core-docs/styles/docs.css';
import '@/core/styles/mdx-components.css';

interface Props {
  params: Promise<{ slug: string[] }>;
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  return withMetadataSite((origin) =>
    renderMetadata(props, origin ?? siteConfig.url)
  );
}
async function renderMetadata(
  { params }: Props,
  origin: string
): Promise<Metadata> {
  const { slug: slugParts } = await params;
  const slug = slugParts.join('/');
  const locale = await getLocale();
  const doc = await getCachedDoc(slug, locale);

  if (!doc) return {};

  const name = currentSite()?.name ?? siteConfig.name;
  const title = `${doc.metaTitle ?? doc.title} | ${name} Docs`;
  const description =
    doc.metaDescription ?? `${doc.title} documentation for ${name}`;
  return {
    title,
    description,
    alternates: {
      canonical: `${origin}/docs/${slug}`,
    },
    openGraph: {
      title,
      description,
      type: 'article',
      modifiedTime: doc.updatedAt.toISOString(),
    },
  };
}

export default async function DocsPage(props: Props) {
  return withMetadataSite(() => renderPage(props));
}
async function renderPage({ params }: Props) {
  const { slug: slugParts } = await params;
  const slug = slugParts.join('/');
  const locale = await getLocale();
  const __ = await getServerTranslations();

  const [doc, navigation] = await Promise.all([
    getCachedDoc(slug, locale),
    getCachedNavigation(locale),
  ]);

  if (!doc) notFound();

  return (
    <div className="docs-layout">
      <DocSidebar navigation={navigation} activeSlug={slug} />
      <main className="docs-main">
        <DocsTabsHydrator>
          <DocRenderer doc={doc} locale={locale} __={__} />
        </DocsTabsHydrator>
      </main>
    </div>
  );
}
