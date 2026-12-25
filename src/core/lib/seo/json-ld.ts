/**
 * JSON-LD structured data builders for common schema.org types.
 * Used by content renderers to auto-generate structured data.
 *
 * Follows Google Search Central rich results guidelines:
 * - Article/BlogPosting: headline, image, datePublished, author, publisher, mainEntityOfPage
 * - Organization: @id fragment for cross-referencing, logo, contactPoint, sameAs
 * - WebSite: links to Organization via publisher @id
 * - BreadcrumbList: position-indexed ListItems
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ArticleJsonLdInput {
  title: string;
  description?: string | null;
  url: string;
  image?: string | null;
  imageAlt?: string | null;
  publishedAt?: Date | string | null;
  updatedAt?: Date | string | null;
  /** Single author name or array of author names */
  authorNames?: string[];
  /** Canonical public profiles, independent of the accounts that edited the article. */
  authorProfiles?: { name: string; url: string }[];
  /** Language code (e.g. 'en', 'de') for inLanguage field */
  locale?: string;
  siteName: string;
  siteUrl: string;
  /** 'Article' | 'BlogPosting' | 'NewsArticle' */
  type?: string;
}

interface BreadcrumbItem {
  name: string;
  url: string;
}

interface OrganizationJsonLdInput {
  name: string;
  url: string;
  logo?: string | null;
  description?: string | null;
  contactEmail?: string | null;
  /** Social profile URLs (Twitter, GitHub, Facebook, etc.) */
  sameAs?: string[];
  /** Other names people use for the same organization. */
  alternateNames?: readonly string[];
}

interface WebSiteJsonLdInput {
  name: string;
  url: string;
  description?: string | null;
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

/** Build Article / BlogPosting JSON-LD per Google rich results spec */
export function buildArticleJsonLd(
  input: ArticleJsonLdInput
): Record<string, unknown> {
  const data: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': input.type ?? 'Article',
    '@id': input.url,
    headline: input.title,
    url: input.url,
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': input.url,
    },
    publisher: {
      '@type': 'Organization',
      '@id': `${input.siteUrl}/#organization`,
      name: input.siteName,
      url: input.siteUrl,
    },
  };

  if (input.description) data.description = input.description;
  if (input.locale) data.inLanguage = input.locale;
  if (input.image) {
    data.image = {
      '@type': 'ImageObject',
      url: input.image,
      ...(input.imageAlt && { caption: input.imageAlt }),
    };
  }
  if (input.publishedAt) data.datePublished = toISOString(input.publishedAt);
  if (input.updatedAt) data.dateModified = toISOString(input.updatedAt);
  if (input.authorProfiles?.length) {
    const persons = input.authorProfiles.map(({ name, url }) => ({
      '@type': 'Person',
      '@id': url + '#person',
      name,
      url,
    }));
    data.author = persons.length === 1 ? persons[0] : persons;
  } else if (input.authorNames?.length) {
    const persons = input.authorNames.map((name) => ({
      '@type': 'Person',
      name,
    }));
    data.author = persons.length === 1 ? persons[0] : persons;
  }

  return data;
}

/** Build BreadcrumbList JSON-LD */
export function buildBreadcrumbJsonLd(
  items: BreadcrumbItem[]
): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: item.name,
      item: item.url,
    })),
  };
}

/** Build Organization JSON-LD with @id fragment for cross-referencing */
export function buildOrganizationJsonLd(
  input: OrganizationJsonLdInput
): Record<string, unknown> {
  const data: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    '@id': `${input.url}/#organization`,
    name: input.name,
    url: input.url,
  };

  if (input.logo) {
    data.logo = { '@type': 'ImageObject', url: input.logo };
  }
  if (input.description) data.description = input.description;
  if (input.contactEmail) {
    data.contactPoint = {
      '@type': 'ContactPoint',
      email: input.contactEmail,
      contactType: 'customer support',
    };
  }
  if (input.alternateNames?.length) {
    data.alternateName = [...input.alternateNames];
  }

  if (input.sameAs?.length) {
    data.sameAs = input.sameAs.filter(Boolean);
  }

  return data;
}

/** Describe the page itself. Keep personalized lists and viewer data out of the graph. */
export function buildCollectionPageJsonLd(input: {
  url: string;
  name: string;
  locale: string;
  description?: string | null;
}): Record<string, unknown> {
  const page = new URL(input.url);
  if (
    !['https:', 'http:'].includes(page.protocol) ||
    page.username ||
    page.password ||
    page.search ||
    page.hash ||
    input.url.includes('?') ||
    input.url.includes('#')
  )
    throw new Error('Expected a public canonical collection URL');
  return {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    '@id': input.url + '#webpage',
    url: input.url,
    name: input.name,
    inLanguage: input.locale,
    isPartOf: { '@id': page.origin + '/#website' },
    ...(input.description ? { description: input.description } : {}),
  };
}

/** Build WebSite JSON-LD — links to Organization via publisher @id */
export function buildWebSiteJsonLd(
  input: WebSiteJsonLdInput
): Record<string, unknown> {
  const data: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    '@id': `${input.url}/#website`,
    name: input.name,
    url: input.url,
    publisher: { '@id': `${input.url}/#organization` },
  };

  if (input.description) data.description = input.description;

  return data;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toISOString(date: Date | string): string {
  return date instanceof Date
    ? date.toISOString()
    : new Date(date).toISOString();
}
