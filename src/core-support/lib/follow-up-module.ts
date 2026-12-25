import type { ModuleConfig } from '@/core/lib/module/module-config';

export function withSupportFollowUps(config: ModuleConfig): ModuleConfig {
  const prior = config.databaseMigrations ?? [];
  if (config.id !== 'core-support' || prior.at(-1)?.id !== '0002_private_files')
    throw Error('Review support migration order');
  return {
    ...config,
    databaseMigrations: [
      ...prior,
      {
        id: '0003_follow_ups',
        bytes: 222,
        sha256:
          '72071a2425d40a9bec144ddff0ad24a871154b5aa7067895671123a47b626f24',
      },
    ],
  };
}

export function withSupportOutboundDrafts(config: ModuleConfig): ModuleConfig {
  const prior = config.databaseMigrations ?? [];
  if (config.id !== 'core-support' || prior.at(-1)?.id !== '0003_follow_ups')
    throw Error('Review support migration order');
  return {
    ...config,
    databaseMigrations: [
      ...prior,
      {
        id: '0004_outbound_drafts',
        bytes: 828,
        sha256:
          '987510478808e7c43ee4e64c567fcba85bd0f95ff96c83594b96f218e963c6c1',
      },
    ],
  };
}

export function withSupportReads(config: ModuleConfig): ModuleConfig {
  const prior = config.databaseMigrations ?? [];
  if (
    config.id !== 'core-support' ||
    prior.at(-1)?.id !== '0004_outbound_drafts'
  )
    throw Error('Review support migration order');
  return {
    ...config,
    databaseMigrations: [
      ...prior,
      {
        id: '0005_ticket_reads',
        bytes: 250,
        sha256:
          'f3da457d09d4dc53ea8dda1f8d6cdd768a3a625d9ddcd96fe1a74bf73fc09749',
      },
    ],
  };
}

export function withSupportStaffAlerts(config: ModuleConfig): ModuleConfig {
  const prior = config.databaseMigrations ?? [];
  if (config.id !== 'core-support' || prior.at(-1)?.id !== '0005_ticket_reads')
    throw Error('Review support migration order');
  return {
    ...config,
    databaseMigrations: [
      ...prior,
      {
        id: '0006_staff_alerts',
        bytes: 192,
        sha256:
          '7526fffe1469973b566408b1be138d964c7face6993e0ba72b684b00fb10a5b1',
      },
    ],
  };
}

export function withSupportTopics(config: ModuleConfig): ModuleConfig {
  const prior = config.databaseMigrations ?? [];
  if (config.id !== 'core-support' || prior.at(-1)?.id !== '0006_staff_alerts')
    throw Error('Review support migration order');
  return {
    ...config,
    databaseMigrations: [
      ...prior,
      {
        id: '0007_ticket_topics',
        bytes: 319,
        sha256:
          '16e5ac99ec250bbfdc5ef2064dbc805918fb9ec1dd26d14b4124df3bc6e9670b',
      },
    ],
  };
}
