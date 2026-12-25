import type { ModuleConfig } from '@/core/lib/module/module-config';

export function withSupportFiles(config: ModuleConfig): ModuleConfig {
  const prior = config.databaseMigrations ?? [];
  if (config.id !== 'core-support' || prior.at(-1)?.id !== '0001_staff_drafts')
    throw Error('Review support migration order');
  return {
    ...config,
    databaseMigrations: [
      ...prior,
      {
        id: '0002_private_files',
        bytes: 975,
        sha256:
          '0e65472c76e6ec74c9e7bfc55b2c7e6ed32b5ae0f483d13bdf280bab2b3d93e2',
      },
    ],
  };
}
