import { purgeExpiredPurchaseAttributions } from '../lib/purchase-attribution';
import { maintainGa4PurchaseDeliveries } from '../lib/purchase-delivery';

import { registerCronJob } from '@/core/lib/infra/cron';
import { assertServerRuntime } from '@/core/lib/module/server-runtime';
import { db } from '@/server/db';

assertServerRuntime();

export const PURCHASE_ATTRIBUTION_RETENTION_CRON = {
  name: 'payments-purchase-attribution-retention',
  pattern: '*/15 * * * *',
} as const;

/** Bound each tick so a backlog cannot monopolize the shared background worker. */
export async function runPurchaseAttributionRetention(): Promise<void> {
  const now = new Date();
  for (let batch = 0; batch < 10; batch++) {
    if ((await purgeExpiredPurchaseAttributions(db, now)) < 500) break;
  }
  await maintainGa4PurchaseDeliveries(db, now);
}

/** Registration only; the normal background role starts the shared scheduler. */
export function startPurchaseAttributionRetentionWorker(): void {
  registerCronJob({
    ...PURCHASE_ATTRIBUTION_RETENTION_CRON,
    handler: runPurchaseAttributionRetention,
  });
}
