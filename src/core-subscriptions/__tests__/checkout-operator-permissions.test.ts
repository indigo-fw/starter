import { beforeEach, expect, it, vi } from 'vitest';

import { billingRouter } from '@/core-subscriptions/routers/billing';
import { Role } from '@/core/policy';
import { createMockCtx } from '@/server/routers/__tests__/test-helpers';

const state = vi.hoisted(() => ({
  authorize: vi.fn(async () => 'shown'),
  list: vi.fn(async () => ({ rows: [], total: 0, page: 1, pageSize: 25 })),
  recover: vi.fn(async () => ({
    inspection: 'pending',
    applied: false,
    checkout: null,
  })),
}));
vi.mock('@/core-subscriptions/lib/checkout-reconciliation', () => ({
  listCheckoutReviews: state.list,
  reconcileCheckout: state.recover,
}));
vi.mock('@/core-payments/lib/review-inbox', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/core-payments/lib/review-inbox')
  >()),
  authorizeBillingReview: state.authorize,
}));
vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: vi.fn(async () => null) } },
}));
vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/core/lib/infra/redis', () => ({ getRedis: () => null }));
vi.mock('@/core/lib/api/trpc-rate-limit', () => ({
  applyRateLimit: vi.fn(async () => {}),
}));
beforeEach(() => {
  vi.clearAllMocks();
});
function caller(role: string) {
  return billingRouter.createCaller(
    createMockCtx({
      session: {
        user: {
          id: '11111111-1111-4111-8111-111111111111',
          role,
          emailVerified: true,
        },
      },
    }) as unknown as Parameters<typeof billingRouter.createCaller>[0]
  );
}
it.each([Role.USER, Role.EDITOR])(
  'refuses operator financial listing and recovery for %s',
  async (role) => {
    await expect(caller(role).listCheckoutReviews({})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      caller(role).reconcileCheckout({
        browserId: 'shown',
        id: crypto.randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(state.list).not.toHaveBeenCalled();
    expect(state.recover).not.toHaveBeenCalled();
  }
);
it('passes the authenticated billing administrator identity to recovery', async () => {
  const id = crypto.randomUUID();
  const page = await caller(Role.ADMIN).listCheckoutReviews({});
  expect(page.browserId).toBe('shown');
  await caller(Role.ADMIN).reconcileCheckout({ id, browserId: page.browserId });
  expect(state.list).toHaveBeenCalledWith(
    {
      page: 1,
      pageSize: 25,
      includeResolved: false,
    },
    expect.anything()
  );
  expect(state.recover).toHaveBeenCalledWith(
    { id },
    '11111111-1111-4111-8111-111111111111',
    expect.any(Function)
  );
  expect(state.authorize).toHaveBeenCalledTimes(3);
});
it('rejects oversized lists and processor URLs before operator service execution', async () => {
  await expect(
    caller(Role.ADMIN).listCheckoutReviews({ pageSize: 101 })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await expect(
    caller(Role.ADMIN).reconcileCheckout({
      id: crypto.randomUUID(),
      browserId: 'shown',
      providerReference: 'https://attacker.invalid/session',
    })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(state.list).not.toHaveBeenCalled();
  expect(state.recover).not.toHaveBeenCalled();
});
