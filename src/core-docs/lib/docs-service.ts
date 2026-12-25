import {
  type FileDoc,
  loadFileDoc,
  loadFileDocs,
  markdownToPlainText,
  stripHtml,
} from './docs-loader';
import { and, asc, desc, eq, sql } from 'drizzle-orm';

import { cmsDocs } from '@/core-docs/schema/docs';
import { ilikePattern } from '@/core/crud/drizzle-utils';
import {
  resolveContentVarsAsync,
  resolveRecordVarsAsync,
} from '@/core/lib/content/vars';
import { compileMdxPage } from '@/core/lib/markdown/mdx-compiler';
import { DEFAULT_LOCALE } from '@/lib/constants';
import { db } from '@/server/db';

export interface UnifiedDoc {
  slug: string;
  title: string;
  /** Raw content — HTML for CMS, markdown for file docs */
  body: string;
  /** Plain text for search/LLM */
  bodyText: string;
  section: string | null;
  sortOrder: number;
  parentSlug: string | null;
  metaTitle: string | null;
  metaDescription: string | null;
  /** 'cms' | 'mdx' */
  source: string;
  updatedAt: Date;
}

/** UnifiedDoc with pre-rendered HTML — returned by getDocBySlug only. */
export interface RenderedDoc extends UnifiedDoc {
  /** Pre-rendered HTML (compiled from mdx, or same as body for CMS) */
  renderedBody: string;
}

export interface DocNavItem {
  slug: string;
  title: string;
  section: string | null;
  sortOrder: number;
  children: DocNavItem[];
}

/**
 * Convert a file-based doc to the unified format.
 */
function fileDocToUnified(doc: FileDoc): UnifiedDoc {
  return {
    slug: doc.slug,
    title: doc.frontmatter.title ?? doc.slug,
    body: doc.content,
    bodyText: markdownToPlainText(doc.content),
    section: doc.frontmatter.section ?? null,
    sortOrder: doc.frontmatter.order ?? 0,
    parentSlug: doc.slug.includes('/')
      ? doc.slug.split('/').slice(0, -1).join('/')
      : null,
    metaTitle: null,
    metaDescription: doc.frontmatter.description ?? null,
    source: doc.format,
    updatedAt: doc.updatedAt,
  };
}

/**
 * Get all docs from both sources for a given locale, merged into a single list.
 * File-based docs take priority over CMS docs with the same slug.
 */
export async function getAllDocs(
  locale: string = DEFAULT_LOCALE
): Promise<UnifiedDoc[]> {
  // Load file-based docs for locale
  const fileDocs = loadFileDocs(locale).map((d) => fileDocToUnified(d));

  // Load CMS docs for locale
  const cmsDocsRows = await db
    .select()
    .from(cmsDocs)
    .where(and(eq(cmsDocs.status, 'published'), eq(cmsDocs.locale, locale)))
    .orderBy(asc(cmsDocs.sortOrder))
    .limit(1000);

  // Build parentId → slug lookup for CMS docs
  const idToSlug = new Map(cmsDocsRows.map((r) => [r.id, r.slug]));

  const cmsUnified: UnifiedDoc[] = cmsDocsRows.map((row) => ({
    slug: row.slug,
    title: row.title,
    body: row.body,
    bodyText: row.bodyText || stripHtml(row.body),
    section: row.section,
    sortOrder: row.sortOrder,
    parentSlug: row.parentId ? (idToSlug.get(row.parentId) ?? null) : null,
    metaTitle: row.metaTitle,
    metaDescription: row.metaDescription,
    source: 'cms',
    updatedAt: row.updatedAt,
  }));

  // Merge: file docs override CMS docs with same slug
  const slugMap = new Map<string, UnifiedDoc>();
  for (const doc of cmsUnified) slugMap.set(doc.slug, doc);
  for (const doc of fileDocs) slugMap.set(doc.slug, doc); // file wins

  const merged = [...slugMap.values()];

  // Order sections by the minimum sortOrder of the docs they contain, so that
  // section order is driven by `order:` frontmatter rather than alphabetically.
  const sectionOrder = new Map<string, number>();
  for (const doc of merged) {
    const section = doc.section ?? '';
    const current = sectionOrder.get(section);
    if (current === undefined || doc.sortOrder < current) {
      sectionOrder.set(section, doc.sortOrder);
    }
  }

  return merged.sort((a, b) => {
    // Sort by section (by its minimum doc order), then by doc order.
    if (a.section !== b.section) {
      const ao = sectionOrder.get(a.section ?? '') ?? 0;
      const bo = sectionOrder.get(b.section ?? '') ?? 0;
      if (ao !== bo) return ao - bo;
      return (a.section ?? '').localeCompare(b.section ?? '');
    }
    return a.sortOrder - b.sortOrder;
  });
}

/**
 * Get a single doc by slug for a given locale (checks file first, then CMS).
 */
export async function getDocBySlug(
  slug: string,
  locale: string = DEFAULT_LOCALE
): Promise<RenderedDoc | null> {
  // Check file-based first (takes priority)
  const fileDoc = loadFileDoc(slug, locale);
  if (fileDoc) {
    const cacheKey = `docs:${locale}:${slug}:${fileDoc.updatedAt.getTime()}`;
    const doc = fileDocToUnified(fileDoc);
    const { fields, html } = await compileMdxPage(
      fileDoc.content,
      { title: doc.title, metaDescription: doc.metaDescription },
      cacheKey,
      locale
    );
    return { ...doc, ...fields, renderedBody: html };
  }

  // Fall back to CMS
  const [cmsDoc] = await db
    .select()
    .from(cmsDocs)
    .where(
      and(
        eq(cmsDocs.slug, slug),
        eq(cmsDocs.locale, locale),
        eq(cmsDocs.status, 'published')
      )
    )
    .limit(1);

  if (!cmsDoc) return null;

  const fields = await resolveRecordVarsAsync(
    {
      title: cmsDoc.title,
      metaTitle: cmsDoc.metaTitle,
      metaDescription: cmsDoc.metaDescription,
    },
    locale
  );
  return {
    ...fields,
    slug: cmsDoc.slug,
    body: cmsDoc.body,
    renderedBody: cmsDoc.body,
    bodyText: cmsDoc.bodyText || stripHtml(cmsDoc.body),
    section: cmsDoc.section,
    sortOrder: cmsDoc.sortOrder,
    parentSlug: null,
    source: 'cms',
    updatedAt: cmsDoc.updatedAt,
  };
}

/**
 * Build navigation tree from all docs for a given locale.
 */
export async function getDocsNavigation(
  locale: string = DEFAULT_LOCALE
): Promise<DocNavItem[]> {
  const docs = await getAllDocs(locale);

  const items: DocNavItem[] = docs.map((d) => ({
    slug: d.slug,
    title: d.title,
    section: d.section,
    sortOrder: d.sortOrder,
    children: [],
  }));

  // Build parent-child relationships from slug hierarchy
  const bySlug = new Map(items.map((i) => [i.slug, i]));
  const roots: DocNavItem[] = [];

  for (const item of items) {
    const parentSlug = item.slug.includes('/')
      ? item.slug.split('/').slice(0, -1).join('/')
      : null;

    const parent = parentSlug ? bySlug.get(parentSlug) : undefined;
    if (parent) {
      parent.children.push(item);
    } else {
      roots.push(item);
    }
  }

  return roots;
}

/**
 * Generate LLM-friendly plain text export of all docs for a given locale.
 * Returns a single markdown string with all documentation concatenated.
 */
export async function generateLlmExport(
  locale: string = DEFAULT_LOCALE
): Promise<string> {
  const docs = await getAllDocs(locale);

  const sections = new Map<string, UnifiedDoc[]>();
  for (const doc of docs) {
    const section = doc.section ?? 'General';
    const entries = sections.get(section) ?? [];
    entries.push(doc);
    sections.set(section, entries);
  }

  const parts: string[] = [
    '# Documentation\n',
    `> Generated at ${new Date().toISOString()}\n`,
  ];

  for (const [section, sectionDocs] of sections) {
    parts.push(`\n## ${section}\n`);
    for (const doc of sectionDocs) {
      parts.push(`\n### ${doc.title}\n`);
      // For CMS docs, convert HTML to plain text; for file docs, use raw markdown
      if (doc.source === 'cms') {
        parts.push(stripHtml(doc.body));
      } else {
        parts.push(doc.body);
      }
      parts.push('\n');
    }
  }

  return resolveContentVarsAsync(parts.join('\n'), locale);
}

/**
 * Full-text search across all docs for a given locale.
 * Uses tsvector for CMS docs (ranked, with highlighted excerpts) and
 * substring matching for file-based docs. File-based results with the
 * same slug override CMS results (consistent with the rest of the system).
 */
export async function searchDocs(
  query: string,
  limit = 20,
  locale: string = DEFAULT_LOCALE
): Promise<Array<{ slug: string; title: string; excerpt: string }>> {
  if (!query.trim()) return [];

  const q = query.toLowerCase();

  // File-based docs: substring match (no DB, no tsvector)
  const fileDocs = loadFileDocs(locale).map((d) => fileDocToUnified(d));
  const fileResults = fileDocs
    .filter(
      (d) =>
        d.title.toLowerCase().includes(q) ||
        d.bodyText.toLowerCase().includes(q)
    )
    .map((d) => {
      const idx = d.bodyText.toLowerCase().indexOf(q);
      const start = Math.max(0, idx - 80);
      const end = Math.min(d.bodyText.length, idx + q.length + 80);
      const excerpt =
        (start > 0 ? '...' : '') +
        d.bodyText.slice(start, end) +
        (end < d.bodyText.length ? '...' : '');
      return { slug: d.slug, title: d.title, excerpt };
    });
  const fileSlugs = new Set(fileResults.map((r) => r.slug));

  // CMS docs: tsvector full-text search (ranked, language-aware via cms_ts_config)
  let cmsResults: Array<{ slug: string; title: string; excerpt: string }> = [];
  if (query.length >= 3) {
    const tsConfig = sql`cms_ts_config(${locale})`;
    const tsQuery = sql`plainto_tsquery(${tsConfig}, ${query})`;
    const rows = await db
      .select({
        slug: cmsDocs.slug,
        title: cmsDocs.title,
        excerpt:
          sql<string>`ts_headline(${tsConfig}, coalesce(${cmsDocs.bodyText}, ''), ${tsQuery}, 'MaxWords=35, MinWords=15, StartSel=<mark>, StopSel=</mark>')`.as(
            'excerpt'
          ),
      })
      .from(cmsDocs)
      .where(
        and(
          eq(cmsDocs.status, 'published'),
          eq(cmsDocs.locale, locale),
          sql`${cmsDocs.searchVector} @@ ${tsQuery}`
        )
      )
      .orderBy(desc(sql`ts_rank(${cmsDocs.searchVector}, ${tsQuery})`))
      .limit(limit);
    cmsResults = rows;
  } else {
    // Short queries: ILIKE fallback
    const pattern = ilikePattern(query);
    const rows = await db
      .select({
        slug: cmsDocs.slug,
        title: cmsDocs.title,
        bodyText: cmsDocs.bodyText,
      })
      .from(cmsDocs)
      .where(
        and(
          eq(cmsDocs.status, 'published'),
          eq(cmsDocs.locale, locale),
          sql`(${cmsDocs.title} ILIKE ${pattern} OR ${cmsDocs.bodyText} ILIKE ${pattern})`
        )
      )
      .limit(limit);
    cmsResults = rows.map((r) => {
      const idx = r.bodyText.toLowerCase().indexOf(q);
      const start = Math.max(0, idx - 80);
      const end = Math.min(r.bodyText.length, idx + q.length + 80);
      const excerpt =
        (start > 0 ? '...' : '') +
        r.bodyText.slice(start, end) +
        (end < r.bodyText.length ? '...' : '');
      return { slug: r.slug, title: r.title, excerpt };
    });
  }

  // Merge: file-based docs win over CMS docs with same slug
  const merged = [...fileResults];
  for (const r of cmsResults) {
    if (!fileSlugs.has(r.slug)) merged.push(r);
  }

  return merged.slice(0, limit);
}
