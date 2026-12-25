import type { ModuleDatabaseMigration } from '@/core/lib/module/module-config';

export const MODULE_DATABASE_MIGRATIONS = [
  {
    id: '0001_staff_keys',
    sha256: 'c50863310e70b51a5256b41d3b5e9b8fce054c19f1844e070c8d7dbf7b7f4bc9',
    bytes: 337,
  },
] as const satisfies readonly ModuleDatabaseMigration[];
