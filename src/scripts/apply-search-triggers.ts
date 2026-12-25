/**
 * Apply full-text search triggers to the database.
 *
 * Run manually:  bun run db:search-triggers
 * Also called by: bun run init (after migrations)
 *
 * Safe to run multiple times (uses CREATE OR REPLACE).
 */
import type postgres from 'postgres';

import { createPostgresClient } from '@/core/lib/infra/postgres';
import { applySearchTriggers as applyTriggers } from '@/core/lib/infra/search-triggers';
import type { SearchTriggerTable } from '@/core/lib/infra/search-triggers';

type Sql = ReturnType<typeof postgres>;

const SEARCH_TABLES: SearchTriggerTable[] = [
  {
    table: 'cms_posts',
    functionName: 'cms_posts_search_vector_update',
    triggerName: 'cms_posts_search_vector_trigger',
    langSource: { column: 'lang' },
    columns: [
      { name: 'title', weight: 'A' },
      { name: 'content', weight: 'B', stripHtml: true },
    ],
  },
  {
    table: 'cms_docs',
    functionName: 'cms_docs_search_vector_update',
    triggerName: 'cms_docs_search_vector_trigger',
    langSource: { column: 'locale' },
    columns: [
      { name: 'title', weight: 'A' },
      { name: 'body_text', weight: 'B' },
    ],
  },
  {
    table: 'store_products',
    functionName: 'store_products_search_vector_update',
    triggerName: 'store_products_search_vector_trigger',
    langSource: { fixed: 'english' },
    columns: [
      { name: 'name', weight: 'A' },
      { name: 'description', weight: 'B', stripHtml: true },
      { name: 'short_description', weight: 'C' },
      { name: 'sku', weight: 'C' },
    ],
  },
];

/** The product table exists only with the store module. Every other table is required. */
async function installedTables(sql: Sql): Promise<SearchTriggerTable[]> {
  const [store] = await sql<{ found: boolean }[]>`
    SELECT to_regclass('store_products') IS NOT NULL AS found`;
  return SEARCH_TABLES.filter(
    ({ table }) => store?.found || table !== 'store_products'
  );
}

/**
 * Apply search triggers using an existing postgres connection.
 * Used by init.ts to avoid opening a second connection.
 */
export async function applySearchTriggersWithConnection(sql: Sql) {
  await applyTriggers(sql, await installedTables(sql));
}

/**
 * Apply search triggers by opening a new connection to DATABASE_URL.
 * Used when running as a standalone script.
 */
export async function applySearchTriggers(dbUrl?: string) {
  const url = dbUrl ?? process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');

  const sql = createPostgresClient(url, { max: 1 });
  try {
    await applyTriggers(sql, await installedTables(sql));
  } finally {
    await sql.end();
  }
}
