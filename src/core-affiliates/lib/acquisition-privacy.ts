import {
  saasAffiliates as partners,
  saasReferrals as referrals,
} from '../schema/affiliates';
import { saasUserAcquisitions as touches } from '../schema/attributions';
import { campaignValue, marketingExtras } from './attribution-sanitizer';
import { and, eq } from 'drizzle-orm';

import { withUserErasureWrite } from '@/core/lib/analytics/user-write-fence';
import { registerHook } from '@/core/lib/module/module-hooks';
import type { DrizzleDB } from '@/server/db';

export function registerAcquisitionPrivacy(db: DrizzleDB) {
  const removeExport = registerHook(
    'user.export',
    async (owner, bundle) => {
      bundle.affiliateAcquisition = await db.transaction(
        async (tx) => {
          const [touch] = await tx
            .select({
              capturedAt: touches.capturedAt,
              refCode: touches.refCode,
              utmSource: touches.utmSource,
              utmMedium: touches.utmMedium,
              utmCampaign: touches.utmCampaign,
              extra: touches.extra,
            })
            .from(touches)
            .where(eq(touches.userId, owner))
            .limit(1);
          if (touch) {
            // Historical JSON may include raw URLs, unknown keys or non-string values.
            const extra = marketingExtras(touch.extra);
            if (touch.refCode !== null) delete extra.offer_id;
            touch.extra = extra;
            touch.utmSource = campaignValue(touch.utmSource) ?? null;
            touch.utmMedium = campaignValue(touch.utmMedium) ?? null;
            touch.utmCampaign = campaignValue(touch.utmCampaign, 500) ?? null;
          }
          const [referral] = await tx
            .select({
              status: referrals.status,
              createdAt: referrals.createdAt,
              convertedAt: referrals.convertedAt,
            })
            .from(referrals)
            .where(eq(referrals.referredUserId, owner))
            .limit(1);
          const [affiliate] = await tx
            .select({
              code: partners.code,
              status: partners.status,
              commissionPercent: partners.commissionPercent,
              totalReferrals: partners.totalReferrals,
              totalEarningsCents: partners.totalEarningsCents,
              createdAt: partners.createdAt,
              updatedAt: partners.updatedAt,
            })
            .from(partners)
            .where(eq(partners.userId, owner))
            .limit(1);
          return {
            touch: touch ?? null,
            referral: referral ?? null,
            affiliate: affiliate ?? null,
          };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' }
      );
    },
    { id: 'core-affiliates.acquisition.export' }
  );
  const removeErase = registerHook(
    'user.anonymize',
    async (owner) => {
      await withUserErasureWrite(db, owner, async (tx) => {
        await tx.delete(touches).where(eq(touches.userId, owner));
        // Retain original attribution ownership and ledger keys for late refunds.
        await tx
          .update(partners)
          .set({ status: 'suspended', updatedAt: new Date() })
          .where(
            and(eq(partners.userId, owner), eq(partners.status, 'active'))
          );
      });
    },
    { id: 'core-affiliates.acquisition.erase' }
  );
  return () => {
    removeExport();
    removeErase();
  };
}
