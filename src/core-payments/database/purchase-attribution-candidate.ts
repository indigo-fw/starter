import type { ModuleDatabaseMigration } from '@/core/lib/module/module-config';

/** Original standalone descriptor; the normal manifest reuses these accepted v1 SQL bytes. */
export const PURCHASE_ATTRIBUTION_CANDIDATE = [
  {
    id: '0001_purchase_attribution',
    sha256: '6c9fb201f537dcf0f0bfe3663cb5dc0196f9ad38587ff71916ed83c0ae3ea796',
    bytes: 5286,
  },
] as const satisfies readonly ModuleDatabaseMigration[];
