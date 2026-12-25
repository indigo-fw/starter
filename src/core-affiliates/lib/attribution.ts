import { canRefer, insertReferral } from './affiliates';
import {
  campaignValue,
  marketingExtras,
  partnerKeys,
} from './attribution-sanitizer';
import { organicTouch } from './organic-touch';

import { saasUserAcquisitions } from '@/core-affiliates/schema/attributions';
import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import {
  type BrowserIdentity,
  verifyCurrentBrowser,
} from '@/core/lib/auth/current-browser';
import { createLogger } from '@/core/lib/infra/logger';
import { db } from '@/server/db';

const log = createLogger('attribution');

/** Data captured client-side and sent to server after authentication. */
export interface AttributionData {
  refCode?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  /** Less common fields: utm_term, utm_content, referrer, landing_page, etc. */
  extra?: Record<string, string>;
}

/**
 * Store first-touch marketing attribution for a user.
 * Until shortly after registration a partner replaces an ordinary visit, never another partner.
 * If the ref code matches an active affiliate, also triggers affiliate referral capture.
 *
 * Acquisition, referral and signup counters commit together.
 */
export async function captureAttribution(
  userId: string,
  data: AttributionData,
  options?: {
    required: true;
    allowReferral?: boolean;
    browser?: Omit<BrowserIdentity, 'userId'>;
  }
): Promise<void> {
  try {
    await withUserWrite(db, userId, async (tx) => {
      const browser = options?.browser;
      const check = () => {
        if (browser)
          return verifyCurrentBrowser(tx, { ...browser, userId }, () => {
            throw new Error('Current browser required');
          });
      };
      await check();
      const extra = marketingExtras(data.extra);
      if (data.refCode != null) delete extra.offer_id;
      const utmSource = campaignValue(data.utmSource);
      const utmMedium = campaignValue(data.utmMedium);
      const utmCampaign = campaignValue(data.utmCampaign, 500);
      if (
        !data.refCode &&
        !utmSource &&
        !utmMedium &&
        !utmCampaign &&
        !Object.keys(extra).length
      )
        return;
      const touch = {
        refCode: data.refCode ?? null,
        utmSource: utmSource ?? null,
        utmMedium: utmMedium ?? null,
        utmCampaign: utmCampaign ?? null,
        extra: Object.keys(extra).length ? extra : null,
      };
      let [won] = await tx
        .insert(saasUserAcquisitions)
        .values({ userId, ...touch })
        .onConflictDoNothing({ target: saasUserAcquisitions.userId })
        .returning({ id: saasUserAcquisitions.id });
      const partner =
        !!touch.refCode || partnerKeys.some((key) => !!extra[key]);
      if (!won && partner && (await canRefer(tx, userId)))
        [won] = await tx
          .update(saasUserAcquisitions)
          .set({ ...touch, capturedAt: new Date() })
          .where(organicTouch(userId))
          .returning({ id: saasUserAcquisitions.id });
      if (
        won &&
        options?.allowReferral !== false &&
        data.refCode &&
        (await canRefer(tx, userId))
      )
        await insertReferral(tx, userId, data.refCode);
      await check();
    });
  } catch {
    log.error('Failed to capture attribution');
    if (options?.required) throw new Error('Attribution unavailable');
  }
}
