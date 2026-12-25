#!/usr/bin/env bun
/**
 * Run migrations on all site schemas.
 * Usage: bun run db:migrate:sites
 */
import { migrateAllSiteSchemas } from '@/core-multisite/lib/schema-manager';

migrateAllSiteSchemas()
  .then(({ succeeded, failed }) => {
    console.log(`Done: ${succeeded} migrated, ${failed} failed.`);
    process.exit(failed ? 1 : 0);
  })
  .catch((err) => {
    console.error('Failed:', err.message);
    process.exit(1);
  });
