import { getTokenPack } from './billing-config';
import { validateCode } from './discount-service';
import { getPlanIntervalPrice } from './plan-interval';

import {
  type DiscountDefinition,
  DiscountType,
} from '@/core-payments/types/payment';
import { getSubscriptionsDeps } from '@/core-subscriptions/deps';
import type { DrizzleDBOrTx } from '@/server/db';

/** What a code is applied to when it is a pack. No plan can have this ID. */
export const packDiscountScope = (packId: string) => 'pack:' + packId;

/** A fixed price or a trial is an offer for a membership. Only a percentage fits a pack. */
export function packPrice(
  discount: DiscountDefinition | undefined,
  finalPriceCents: number | undefined
) {
  return discount?.type === DiscountType.PERCENTAGE &&
    finalPriceCents !== undefined &&
    finalPriceCents > 0
    ? finalPriceCents
    : undefined;
}

export interface DiscountQuote {
  /** Of the code. The checkout refuses when the code means something else by then. */
  discountId: string;
  priceCents: number;
}
export interface PlanDiscountQuote extends DiscountQuote {
  planId: string;
  interval: 'monthly' | 'quarterly' | 'yearly';
  /** Days of the first term when the code sells a trial. */
  trialDays?: number;
  /** Nothing is paid, so no card is asked for. */
  free: boolean;
}

/** What a code gives this customer now. Nothing is reserved. */
export async function quoteDiscountCode(
  tx: DrizzleDBOrTx,
  input: {
    code: string;
    userId: string;
    planIds: readonly string[];
    packIds: readonly string[];
    replacedCheckoutId?: string;
  }
) {
  const code = input.code.trim().toUpperCase();
  const { getPlan, authorizeDiscountUse } = getSubscriptionsDeps();
  let message: string | undefined;
  async function quote(
    planId: string,
    regular: number,
    interval?: PlanDiscountQuote['interval']
  ) {
    const result = await validateCode(
      code,
      input.userId,
      planId,
      regular,
      interval,
      tx,
      input.replacedCheckoutId
    );
    if (!result.valid || !result.discountId || !result.discount) {
      message ??= result.message;
      return;
    }
    const { discountId, discount, finalPriceCents = regular } = result;
    const allowed =
      !authorizeDiscountUse ||
      (await authorizeDiscountUse(tx, {
        id: discountId,
        code,
        userId: input.userId,
        planId,
        interval,
        checkout: true,
        expectedDiscountId: discountId,
        expectedDiscountPriceCents: finalPriceCents,
      }));
    return allowed
      ? { discountId, discount, priceCents: finalPriceCents }
      : undefined;
  }

  const plans: PlanDiscountQuote[] = [];
  for (const planId of input.planIds) {
    const plan = getPlan(planId);
    if (!plan) continue;
    for (const interval of ['monthly', 'quarterly', 'yearly'] as const) {
      const regular = getPlanIntervalPrice(plan, interval);
      const found = regular && (await quote(planId, regular, interval));
      if (!found) continue;
      const free = found.discount.type === DiscountType.FREE_TRIAL;
      if (found.priceCents <= 0 && !free) continue;
      plans.push({
        planId,
        interval,
        discountId: found.discountId,
        priceCents: found.priceCents,
        free,
        ...(found.discount.trialDays && {
          trialDays: found.discount.trialDays,
        }),
      });
    }
  }
  const packs: (DiscountQuote & { packId: string })[] = [];
  for (const packId of input.packIds) {
    const pack = getTokenPack(packId);
    const found =
      pack && (await quote(packDiscountScope(packId), pack.priceCents));
    const priceCents = packPrice(found?.discount, found?.priceCents);
    if (found && priceCents !== undefined)
      packs.push({ packId, discountId: found.discountId, priceCents });
  }
  return {
    code,
    plans,
    packs,
    message:
      plans.length || packs.length
        ? null
        : (message ?? 'This discount code is not available for this purchase'),
  };
}
