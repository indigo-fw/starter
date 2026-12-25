import { MODULE_DATABASE_MIGRATIONS } from './database/manifest';

import type { ModuleConfig } from '@/core/lib/module/module-config';

const config: ModuleConfig = {
  id: 'core-mfa',
  category: 'primitive',
  databaseMigrations: MODULE_DATABASE_MIGRATIONS,
  routers: [],
  schema: [],
  serverInit: [
    '@/core-mfa/register',
    { from: '@/core-mfa/lib/installation', name: 'requireMfaInstallation' },
  ],
  jobs: [],
  seed: [],
  layoutWidgets: [],
  pageWidgets: [],
  navItems: [],
  projectFiles: [],
};
export default config;
