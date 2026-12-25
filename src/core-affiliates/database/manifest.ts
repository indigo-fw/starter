import type { ModuleDatabaseMigration } from '@/core/lib/module/module-config';

export const MODULE_DATABASE_MIGRATIONS = [
  {
    id: '0001_member_invites',
    sha256: '2a3556dca895d9363f48a706bb812d76458e67696cd387113a66578d116c1be3',
    bytes: 2773,
  },
  {
    id: '0002_imported_invites',
    sha256: 'f833987265b28ab174546a587973b4cd0c06f10f6bb53a7e3a06548b18d4760e',
    bytes: 554,
  },
  {
    id: '0003_partner_networks',
    sha256: '2de0bde9fa3f162972d2d63a07feaeb1c399d862f700fd3cd79375ac2506af3e',
    bytes: 1591,
  },
] as const satisfies readonly ModuleDatabaseMigration[];
