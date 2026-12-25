import { TRPCError } from '@trpc/server';

type Period = {
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  status: string;
};
type Change = { periodStart?: Date; periodEnd?: Date; status?: string };

export function closedSubscription(status: string) {
  return [
    'canceled',
    'refunded',
    'upgraded',
    'incomplete_expired',
    'expired',
  ].includes(status);
}

// Compare the merged boundaries under the subscription lock. Never let a delayed
// earlier period become the current allowance key.
export function checkSubscriptionPeriod(
  existing: Period,
  patch: Change,
  fromWebhook: boolean
) {
  const start = patch.periodStart ?? existing.currentPeriodStart;
  const end = patch.periodEnd ?? existing.currentPeriodEnd;
  if (
    (start && !Number.isFinite(start.getTime())) ||
    (end && !Number.isFinite(end.getTime())) ||
    (start && end && end <= start)
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid effective subscription period',
    });
  if (
    (patch.periodStart &&
      existing.currentPeriodStart &&
      patch.periodStart < existing.currentPeriodStart) ||
    (patch.periodEnd &&
      existing.currentPeriodEnd &&
      patch.periodEnd < existing.currentPeriodEnd &&
      (!patch.periodStart ||
        !existing.currentPeriodStart ||
        patch.periodStart <= existing.currentPeriodStart)) ||
    (fromWebhook && closedSubscription(existing.status))
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'Subscription requires reconciliation before applying this event',
    });
}
