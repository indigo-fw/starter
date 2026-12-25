import { getPaymentsDeps } from '../deps';
import {
  deliverNextGa4Purchase,
  discoverGa4Purchases,
} from '../lib/purchase-delivery';

import { registerCronJob } from '@/core/lib/infra/cron';
import { createLogger } from '@/core/lib/infra/logger';
import { assertServerRuntime } from '@/core/lib/module/server-runtime';
import { db } from '@/server/db';

assertServerRuntime();

const logger = createLogger('purchase-delivery');

export function startPurchaseDeliveryWorker(): void {
  if (!getPaymentsDeps().purchaseAnalytics?.delivery) return;
  let after: string | null = null;
  registerCronJob({
    name: 'payments-purchase-delivery',
    pattern: '* * * * *',
    handler: async () => {
      const config = getPaymentsDeps().purchaseAnalytics?.delivery;
      if (!config) return;
      const discovered = await discoverGa4Purchases(db, config, after);
      after = discovered.after;
      let needsReview = discovered.failed;
      for (let i = 0; i < 5; i++) {
        const result = await deliverNextGa4Purchase(
          db,
          config,
          config.transport
        );
        if (result === 'empty') break;
        if (result === 'uncertain' || result === 'rejected') needsReview++;
      }
      if (needsReview)
        logger.warn('Purchase measurement requires review', {
          count: needsReview,
        });
    },
  });
}
