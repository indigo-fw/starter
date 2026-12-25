import type { ModuleConfig } from '@/core/lib/module/module-config';

export function withStaffDrafts(config: ModuleConfig): ModuleConfig {
  if (config.id !== 'core-support' || config.databaseMigrations?.length)
    throw Error('Review support migration order');
  return {
    ...config,
    databaseMigrations: [
      {
        id: '0001_staff_drafts',
        bytes: 777,
        sha256:
          'eafba5bf7f4fb112634858a557079beba3dcf5b6da1707a37f943a23a6c207b0',
      },
    ],
  };
}
