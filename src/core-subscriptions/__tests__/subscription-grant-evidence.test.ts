import { expect, it } from 'vitest';

import { hasCurrentSubscriptionTokenGrant } from '@/core-subscriptions/lib/token-grants';

const now = new Date(),
  start = new Date(now.getTime() - 3600000),
  end = new Date(now.getTime() + 86400000);
const base = {
  id: crypto.randomUUID(),
  organizationId: crypto.randomUUID(),
  planId: 'paid',
  interval: 'monthly',
  status: 'active',
  currentPeriodStart: start,
  currentPeriodEnd: end,
  createdAt: start,
  lastGrantPeriodKey: null as string | null,
};
it('requires a committed current-term claim rather than a wallet balance or active label', () => {
  expect(hasCurrentSubscriptionTokenGrant(base)).toBe(false);
  expect(
    hasCurrentSubscriptionTokenGrant({
      ...base,
      lastGrantPeriodKey: start.toISOString().slice(0, 10),
    })
  ).toBe(true);
  expect(
    hasCurrentSubscriptionTokenGrant({
      ...base,
      lastGrantPeriodKey: 'U:' + start.toISOString().slice(0, 10),
    })
  ).toBe(true);
  expect(
    hasCurrentSubscriptionTokenGrant({
      ...base,
      lastGrantPeriodKey: '2020-01-01',
    })
  ).toBe(false);
});
it('does not treat expired, future or pre-term rolling claims as current credit', () => {
  expect(
    hasCurrentSubscriptionTokenGrant({
      ...base,
      currentPeriodEnd: start,
      lastGrantPeriodKey: now.toISOString().slice(0, 10),
    })
  ).toBe(false);
  expect(
    hasCurrentSubscriptionTokenGrant({
      ...base,
      currentPeriodStart: end,
      lastGrantPeriodKey: 'R:' + now.getTime(),
    })
  ).toBe(false);
  expect(
    hasCurrentSubscriptionTokenGrant({
      ...base,
      lastGrantPeriodKey: 'R:' + (start.getTime() - 1),
    })
  ).toBe(false);
  expect(
    hasCurrentSubscriptionTokenGrant({
      ...base,
      lastGrantPeriodKey: 'R:' + now.getTime(),
    })
  ).toBe(true);
});
