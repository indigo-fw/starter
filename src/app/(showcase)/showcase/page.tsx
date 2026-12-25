import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { CmsSlotContent } from '@/components/CmsSlotContent';
import { ShowcaseFeed } from '@/components/public/ShowcaseFeed';
import { siteConfig } from '@/config/site';
import { resolveRecordVarsAsync } from '@/core/lib/content/vars';
import { withMetadataSite } from '@/core/lib/seo/metadata-site';
import { currentSite } from '@/core/lib/site/registry';
import { getLocale } from '@/lib/locale-server';
import { serverTRPC } from '@/lib/trpc/server';

export async function generateMetadata(): Promise<Metadata> {
  return withMetadataSite(renderMetadata);
}
async function renderMetadata(): Promise<Metadata> {
  const { getServerTranslations } = await import('@/lib/translations-server');
  const { getPageCmsOverride } = await import('@/lib/cms-override');
  const { getContentType } = await import('@/config/cms');
  const { buildPageTitle } = await import('@/core/lib/content/title-template');
  const __ = await getServerTranslations();
  const locale = await getLocale();
  const cms = await getPageCmsOverride('showcase');
  const ct = getContentType('showcase');
  if (!ct) notFound();

  return {
    title: buildPageTitle({
      configTemplate: ct.titleTemplate,
      seoTitle: cms?.seo.seoTitle,
      fallbackTitle: __('Showcase'),
      sitename: currentSite()?.name ?? siteConfig.name,
    }),
    description:
      cms?.seo.metaDescription ||
      __('Explore our showcase — swipe through videos, images, and stories.'),
    ...(cms?.seo.noindex && { robots: { index: false, follow: false } }),
    openGraph: { locale },
  };
}

export default async function ShowcasePage() {
  return withMetadataSite(renderShowcase);
}
async function renderShowcase() {
  const locale = await getLocale();
  const api = await serverTRPC();
  const { results: items } = await api.showcase.listPublished({
    lang: locale,
    pageSize: 100,
  });

  // Resolve %VAR% placeholders server-side so the client ShowcaseFeed never
  // imports vars.ts (which transitively pulls in ioredis — Node-only, can't
  // be bundled into client). ShortcodeRenderer no longer resolves vars itself.
  const descriptions = await resolveRecordVarsAsync(
    Object.fromEntries(items.map((item, index) => [index, item.description])),
    locale
  );
  const resolvedItems = items.map((item, index) => ({
    ...item,
    description: descriptions[index] ?? item.description,
  }));

  return (
    <>
      <ShowcaseFeed
        items={resolvedItems}
        showNavDots={siteConfig.showcase.showNavDots}
      />
      <CmsSlotContent slug="showcase" />
    </>
  );
}
