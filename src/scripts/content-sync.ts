/**
 * Content Sync CLI
 *
 * Syncs .md files from content/{locale}/ into CMS database tables.
 *
 * Usage:
 *   bun run content:sync              — sync all .md files
 *   bun run content:sync -- --dry-run — preview changes without writing
 */
import { drizzle } from 'drizzle-orm/postgres-js';

import * as cms from '@/config/cms';
import {
  contentImagePrefix,
  syncContentImages,
} from '@/core/lib/content/image-sync';
import { syncContentFiles } from '@/core/lib/content/sync';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import { LOCALES } from '@/lib/constants';
import * as schema from '@/server/db/schema';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('❌ DATABASE_URL not set');
    process.exit(1);
  }

  const retainedPrefix = contentImagePrefix(cms);
  const sql = createPostgresClient(databaseUrl);
  const db = drizzle(sql, { schema });

  if (dryRun) console.log('🔍 Dry run — no changes will be made\n');

  const result = await syncContentFiles(db, {
    dryRun,
    contentTypes: cms.CONTENT_TYPES,
    locales: LOCALES,
  });

  console.log(
    `\n✅ Done: ${result.created} created, ${result.updated} updated, ${result.skipped} skipped`
  );

  const img = await syncContentImages(db, { dryRun, retainedPrefix });
  console.log(
    `✅ Images: ${img.uploaded} uploaded, ${img.updated} updated, ${img.skipped} unchanged, ${img.missing} missing, ${img.pointers} lfs-pointer`
  );
  await sql.end();
}

main().catch((err) => {
  console.error('❌ Sync failed:', err);
  process.exit(1);
});
