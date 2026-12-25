/**
 * Sitemap generator — builds a Next.js MetadataRoute.Sitemap from
 * static pages + dynamic content fetchers provided by the project.
 */
import type { MetadataRoute } from 'next';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ChangeFreq =
  'always' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'never';

export interface SitemapConfig<L extends string = string> {
  /** Absolute site URL without trailing slash (e.g. "https://example.com") */
  siteUrl: string;
  /** All supported locale codes */
  locales: readonly L[];
  /** Default locale (no URL prefix) */
  defaultLocale: L;
  /** Whether the site is multilingual */
  isMultilingual: boolean;
  /** Locale-aware path builder — prepends locale prefix for non-default locales */
  localePath: (path: string, locale: L) => string;
}

export interface SitemapStaticPage {
  path: string;
  changeFrequency: ChangeFreq;
  priority: number;
  /**
   * When the page's content last changed. Omitted by default: a static route
   * has no known modification time, and stamping "now" on every fetch claims
   * the page changed every time a crawler looked — a signal search engines
   * learn to discount for the whole sitemap.
   */
  lastModified?: Date;
  /** Optional: priority boost for default locale (default locale gets this, others get priority) */
  defaultLocalePriority?: number;
  /** Explicit availability, for example from published CMS overrides. Omitted means all configured locales. */
  locales?: readonly string[];
}

export interface SitemapEntry {
  slug: string;
  updatedAt?: Date | null;
  /** Only explicit translation identity may link different localized slugs. */
  translationGroup?: string | null;
}

export interface SitemapFetcher {
  /** URL prefix for this content type (e.g. "/blog/", "/"). Used to build full path. */
  urlPrefix: string;
  priority: number;
  changeFrequency: ChangeFreq;
  /** Opt-in for locale-independent entities that have the same slug in every available locale. */
  translationMode?: 'same-slug';
  /** Fetch entries for a given locale. Returns slugs + optional updatedAt. */
  fetch: (locale: string) => Promise<SitemapEntry[]>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function absoluteUrl<L extends string>(
  siteUrl: string,
  localePath: (path: string, locale: L) => string,
  path: string,
  locale: L
): string {
  return `${siteUrl}${localePath(path, locale)}`;
}

/** A usable Date, or undefined — never an `Invalid Date` serialized as "null". */
function validDate(value: Date | string | null | undefined): Date | undefined {
  if (value == null) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function availableAlternates<L extends string>(
  config: SitemapConfig<L>,
  variants: ReadonlyMap<string, string>
): Record<string, string> | undefined {
  if (
    !config.isMultilingual ||
    variants.size < 2 ||
    new Set(variants.values()).size !== variants.size
  )
    return undefined;
  const languages: Record<string, string> = {};
  for (const [locale, url] of variants) languages[locale] = url;
  const defaultUrl = variants.get(config.defaultLocale);
  if (defaultUrl) languages['x-default'] = defaultUrl;
  return languages;
}

export async function generateSitemap<L extends string>(
  config: SitemapConfig<L>,
  staticPages: SitemapStaticPage[],
  fetchers: SitemapFetcher[]
): Promise<MetadataRoute.Sitemap> {
  const entries: MetadataRoute.Sitemap = [];
  const seen = new Set<string>();
  const push = (entry: MetadataRoute.Sitemap[number]) => {
    if (seen.has(entry.url)) return;
    seen.add(entry.url);
    entries.push(entry);
  };
  const staticLocales = new Map<SitemapStaticPage, readonly L[]>();
  const staticAlternates = new Map<
    SitemapStaticPage,
    Record<string, string> | undefined
  >();
  for (const page of staticPages) {
    const locales = config.locales.filter(
      (locale) => page.locales === undefined || page.locales.includes(locale)
    );
    staticLocales.set(page, locales);
    staticAlternates.set(
      page,
      availableAlternates(
        config,
        new Map(
          locales.map((locale) => [
            locale,
            absoluteUrl(config.siteUrl, config.localePath, page.path, locale),
          ])
        )
      )
    );
  }
  for (const locale of config.locales) {
    for (const page of staticPages) {
      if (!staticLocales.get(page)?.includes(locale)) continue;
      const languages = staticAlternates.get(page);
      push({
        url: absoluteUrl(config.siteUrl, config.localePath, page.path, locale),
        lastModified: validDate(page.lastModified),
        changeFrequency: page.changeFrequency,
        priority:
          locale === config.defaultLocale
            ? (page.defaultLocalePriority ?? page.priority)
            : page.priority,
        ...(languages && { alternates: { languages } }),
      });
    }
  }
  for (const fetcher of fetchers) {
    const localized: Array<{
      locale: L;
      entry: SitemapEntry;
      url: string;
      group?: string;
    }> = [];
    const groups = new Map<string, Map<string, string> | null>();
    for (const locale of config.locales) {
      for (const entry of await fetcher.fetch(locale)) {
        const path =
          fetcher.urlPrefix === '/'
            ? '/' + entry.slug
            : fetcher.urlPrefix + entry.slug;
        const url = absoluteUrl(
          config.siteUrl,
          config.localePath,
          path,
          locale
        );
        const group = entry.translationGroup
          ? 'group:' + entry.translationGroup
          : fetcher.translationMode === 'same-slug'
            ? 'slug:' + entry.slug
            : undefined;
        localized.push({ locale, entry, url, group });
        if (!group) continue;
        const members = groups.get(group);
        if (members === null) continue;
        if (members === undefined) groups.set(group, new Map([[locale, url]]));
        else {
          const previous = members.get(locale);
          if (previous && previous !== url) groups.set(group, null);
          else members.set(locale, url);
        }
      }
    }
    for (const item of localized) {
      const members = item.group ? groups.get(item.group) : undefined;
      const languages = members
        ? availableAlternates(config, members)
        : undefined;
      push({
        url: item.url,
        lastModified: validDate(item.entry.updatedAt),
        changeFrequency: fetcher.changeFrequency,
        priority: fetcher.priority,
        ...(languages && { alternates: { languages } }),
      });
    }
  }
  return entries;
}
