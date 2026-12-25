/**
 * Wire core-affiliates module dependencies to project-specific implementations.
 * Imported as a side-effect in server.ts.
 */
import { setAffiliatesDeps } from '@/core-affiliates/deps';
import { registerAcquisitionPrivacy } from '@/core-affiliates/lib/acquisition-privacy';
import {
  recordConversion,
  recordRefund,
} from '@/core-affiliates/lib/affiliates';
import { captureAttribution } from '@/core-affiliates/lib/attribution';
import { saasPaymentTransactions } from '@/core-payments/schema/payments';
import { registerHook } from '@/core/lib/module/module-hooks';
import { db } from '@/server/db';

registerAcquisitionPrivacy(db);
setAffiliatesDeps({
  paymentTransactionsTable: saasPaymentTransactions,
  async getRevenueByUsers() {
    // Optional acquisitionReceipts requires a trusted checkout adapter.
    return new Map();
  },
});

// Register affiliate hooks so other modules can call runHook() without direct imports.
// Type safety via HookMap — core-owned events (see @/core/lib/module/module-hooks).
registerHook('payment.conversion', async (userId, referenceId, amountCents) => {
  await recordConversion(userId, referenceId, amountCents);
});

registerHook('payment.refund', async (userId, referenceId, amountCents) => {
  await recordRefund(userId, referenceId, amountCents);
});

registerHook(
  'attribution.capture',
  async (userId, data, browser) => {
    await captureAttribution(userId, data, { required: true, browser });
  },
  { id: 'core-affiliates.acquisition' }
);
