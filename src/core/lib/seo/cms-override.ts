import { cache } from 'react';

import {
  initCmsOverrideSync,
  invalidateCmsOverrideCache,
  overrideCacheRevision,
  readCache,
  writeCache,
} from './cms-override-sync';
import 'server-only';

import { pageOverrideCandidate } from '@/core/crud/page-seo';
import { getLocale } from '@/core/lib/i18n/locale-server';
import { getScopedKey } from '@/core/lib/infra/scope';
import { withMetadataSite } from '@/core/lib/seo/metadata-site';
import type { DbClient } from '@/server/db';
import { db } from '@/server/db';
import { cmsPosts } from '@/server/db/schema/cms';

// Cache + Redis invalidation live in `cms-override-sync.ts` (importable from
// the Bun entry); re-exported here so existing importers keep working.
export { initCmsOverrideSync, invalidateCmsOverrideCache };

// ─── Types ──────────────────────────────────────────────────────────────────

export interface CmsOverrideSEO {
  seoTitle: string | null;
  metaDescription: string | null;
  noindex: boolean;
  jsonLd: string | null;
}

export interface CmsOverride {
  title?: string;
  seo: CmsOverrideSEO;
  content: string | null;
}

// ─── Core fetch (accepts explicit db + locale) ─────────────────────────────

async function fetchOverride(
  database: DbClient,
  slug: string,
  lang: string
): Promise<CmsOverride | null | undefined> {
  const [post] = await database
    .select({
      publishedAt: cmsPosts.publishedAt,
      title: cmsPosts.title,
      seoTitle: cmsPosts.seoTitle,
      metaDescription: cmsPosts.metaDescription,
      noindex: cmsPosts.noindex,
      jsonLd: cmsPosts.jsonLd,
      content: cmsPosts.content,
    })
    .from(cmsPosts)
    .where(pageOverrideCandidate(slug, lang))
    .limit(1);

  if (!post) return null;

  const { publishedAt, title, content, ...seo } = post;
  // A future override becomes visible without an editor save or a worker event.
  if (publishedAt && !(publishedAt.getTime() <= Date.now())) return undefined;
  return {
    ...(title !== undefined && { title }),
    seo,
    content: content || null,
  };
}

/**
 * Fetch CMS page override for a coded route.
 *
 * Two cache layers: `React.cache()` deduplicates within one request (so
 * generateMetadata() and the page share a lookup), and the process cache
 * above spans requests. A DB failure is not cached — the caller's catch
 * decides, and the next view retries.
 *
 * @param database  Drizzle DB client
 * @param slug      Route slug (e.g. 'blog', 'portfolio', '' for homepage)
 * @param lang      Content language
 */
export const getCmsOverride = cache(
  async (
    database: DbClient,
    slug: string,
    lang: string
  ): Promise<CmsOverride | null> => {
    const key = getScopedKey('cms-override', lang, slug);
    const cached = readCache(key);
    if (cached !== undefined) return cached;

    void initCmsOverrideSync();
    for (let attempt = 0; attempt < 2; attempt++) {
      const revision = overrideCacheRevision();
      const result = await fetchOverride(database, slug, lang);
      if (revision !== overrideCacheRevision()) continue;
      if (result === undefined) return null;
      writeCache(key, result);
      return result;
    }
    return null;
  }
);

// ─── Simplified fetch (auto-resolves db + locale) ──────────────────────────

/**
 * Fetch CMS page override for a coded route — simplified API.
 *
 * Handles db, locale, and error catching internally.
 * Use in generateMetadata() and page components.
 *
 * @example
 * const cms = await getPageCmsOverride('portfolio');
 * // In metadata:
 * title: buildPageTitle({ seoTitle: cms?.seo.seoTitle, ... })
 * // In JSX:
 * <CmsSlotContent slug="portfolio" />
 */
export async function getPageCmsOverride(
  slug: string
): Promise<CmsOverride | null> {
  return withMetadataSite(() => readPageCmsOverride(slug));
}

async function readPageCmsOverride(slug: string): Promise<CmsOverride | null> {
  try {
    const locale = await getLocale();
    const override = await getCmsOverride(db, slug, locale);
    if (!override) return null;
    const fields = {
      ...override.seo,
      title: override.title,
      content: override.content,
    };
    const strings = Object.values(fields).filter(
      (value): value is string => typeof value === 'string'
    );
    if (
      !strings.some((value) => value.includes('%') || value.includes('cms://'))
    )
      return override;

    // Cache the authored values, so option/asset changes are visible without a post edit.
    const { resolveRecordVarsAsync } = await import('@/core/lib/content/vars');
    const { resolveRecordAssetUris } =
      await import('@/core/lib/content/asset-link');
    const { resolveRecordCmsLinks } =
      await import('@/core/lib/content/cms-link');
    const resolvedVars = await resolveRecordVarsAsync(fields, locale);
    const resolved = await resolveRecordCmsLinks(
      await resolveRecordAssetUris(resolvedVars),
      locale
    );
    const { title, content, ...seo } = resolved;
    return { ...(title !== undefined && { title }), seo, content };
  } catch {
    return null;
  }
}
