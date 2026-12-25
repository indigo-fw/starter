import type { ModuleDatabaseMigration } from '@/core/lib/module/module-config';

export const MODULE_DATABASE_MIGRATIONS = [
  {
    id: '0001_factors',
    sha256: '0dfaf12847b19220bf6a10b4b1c82eeacfb8a41e71058a78a1c4cbbf0e720a3a',
    bytes: 4573,
  },
  {
    id: '0002_reset_links',
    sha256: 'eb5f41e24ddfe4bc341dc3079b98ded57fe0a63e37e489a02190d2d7c218a099',
    bytes: 1460,
  },
  {
    id: '0003_review_sessions',
    sha256: 'a844924bcbc70d2497cb96d4cf7045a9eb50fb70b0ed50dc2decbbc035c21eed',
    bytes: 794,
  },
] as const satisfies readonly ModuleDatabaseMigration[];
