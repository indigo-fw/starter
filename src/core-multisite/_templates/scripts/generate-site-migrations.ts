#!/usr/bin/env bun
/**
 * Generate the next per-site migration into drizzle-sites/ from the shared
 * drizzle-kit history. Run after `bun run db:generate`.
 * Usage: bun run db:generate:sites [--check]
 *   --check  exit 1 if a per-site migration is pending, write nothing
 */
import { generateSiteMigrations } from '@/core-multisite/lib/site-migrations-generate';

const check = process.argv.includes('--check');

generateSiteMigrations({ check })
  .then((result) => {
    if (result.skipped.length)
      console.log(`Not installed, skipped: ${result.skipped.join(', ')}`);
    if (result.status === 'up-to-date')
      console.log('Per-site migrations are up to date.');
    else if (result.status === 'pending') {
      console.error(
        `Per-site migration pending (${result.statements.length} statements); run bun run db:generate:sites`
      );
      process.exit(1);
    } else
      console.log(
        `Wrote drizzle-sites/${result.tag}.sql (${result.statements.length} statements)`
      );
    process.exit(0);
  })
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
