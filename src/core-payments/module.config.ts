import { MODULE_DATABASE_MIGRATIONS } from './database/manifest';

import type { ModuleConfig } from '@/core/lib/module/module-config';

const config: ModuleConfig = {
  id: 'core-payments',
  databaseMigrations: MODULE_DATABASE_MIGRATIONS,
  category: 'primitive',
  routers: [
    {
      name: 'purchaseAnalyticsRouter',
      key: 'purchaseAnalytics',
      from: '@/core-payments/routers/purchase-analytics',
    },
    {
      name: 'billingProfileRouter',
      key: 'billingProfile',
      from: '@/core-payments/routers/billing-profile',
    },
  ],
  schema: [
    '@/core-payments/schema/payments',
    '@/core-payments/schema/billing-profile',
  ],
  serverInit: [
    '@/config/deps/payments-deps',
    '@/core-payments/lib/health-action',
  ],
  jobs: [
    {
      name: 'startPurchaseDeliveryWorker',
      from: '@/core-payments/jobs/purchase-delivery',
      workerGroup: 'background',
    },
    {
      name: 'startPurchaseAttributionRetentionWorker',
      from: '@/core-payments/jobs/purchase-attribution-retention',
      workerGroup: 'background',
    },
  ],
  seed: [],
  layoutWidgets: [],
  pageWidgets: [],
  navItems: [],
  projectFiles: [
    'config/purchase-analytics.ts',
    'config/deps/payments-deps.ts',
    'config/payment-providers.ts',
  ],
};

export default config;
