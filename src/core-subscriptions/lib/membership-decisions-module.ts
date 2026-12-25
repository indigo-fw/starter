import { MODULE_DATABASE_MIGRATIONS } from '../database/manifest';

import type { ModuleConfig } from '@/core/lib/module/module-config';

/** Compatibility for hosts that enabled the optional 0005 and 0006 storage before 0007.
 * The feature itself still requires an explicitly registered local policy. */
export function withMembershipDecisions(config: ModuleConfig): ModuleConfig {
  const migrations = config.databaseMigrations ?? [];
  if (
    config.id !== 'core-subscriptions' ||
    MODULE_DATABASE_MIGRATIONS.some(
      (required, i) =>
        migrations[i]?.id !== required.id ||
        migrations[i]?.sha256 !== required.sha256 ||
        migrations[i]?.bytes !== required.bytes
    )
  )
    throw Error('Review membership decision migration order');
  return config;
}
