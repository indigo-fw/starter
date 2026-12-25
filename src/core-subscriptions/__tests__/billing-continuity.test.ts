import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { assertCheckoutAllowed } from '@/core-subscriptions/lib/account-policy';
import { registerBillingContinuityPolicy } from '@/core-subscriptions/lib/billing-continuity';
import { hasBillingContinuityHold } from '@/core-subscriptions/lib/finite-access';
import { BillingCheckoutKind } from '@/core-subscriptions/types/checkout';
import { clearHooks, registerHook } from '@/core/lib/module/module-hooks';
import type { DrizzleDBOrTx } from '@/server/db';
import { asMock } from '@/test-utils';

const state = vi.hoisted(() => ({
  tx: { synthetic: true },
  transaction: vi.fn(),
  hold: vi.fn(),
}));
vi.mock('@/server/db', () => ({ db: { transaction: state.transaction } }));
vi.mock('@/core-subscriptions/lib/finite-access', () => ({
  hasBillingContinuityHold: state.hold,
}));
const orgId = '11111111-1111-4111-8111-111111111111';
const tx = state.tx as unknown as DrizzleDBOrTx;
beforeEach(() => {
  clearHooks();
  vi.clearAllMocks();
  state.transaction.mockImplementation(
    async (callback: (client: unknown) => Promise<unknown>) =>
      callback(state.tx)
  );
  state.hold.mockResolvedValue(false);
});
afterEach(() => clearHooks());
it('registers idempotently without reading configuration, accounts or providers', () => {
  registerBillingContinuityPolicy();
  registerBillingContinuityPolicy();
  expect(state.transaction).not.toHaveBeenCalled();
  expect(state.hold).not.toHaveBeenCalled();
});
it.each(['checkout', 'portal'] as const)(
  'blocks held %s through the same policy registry',
  async (operation) => {
    registerBillingContinuityPolicy();
    state.hold.mockResolvedValue(true);
    await expect(assertCheckoutAllowed(orgId, operation)).rejects.toMatchObject(
      { code: 'PRECONDITION_FAILED' }
    );
    expect(state.hold).toHaveBeenCalledWith(state.tx, orgId);
  }
);
it('reuses the caller transaction without a root transaction or duplicate handler', async () => {
  registerBillingContinuityPolicy();
  registerBillingContinuityPolicy();
  await assertCheckoutAllowed(orgId, 'checkout', {
    kind: BillingCheckoutKind.SUBSCRIPTION,
    tx,
  });
  expect(state.transaction).not.toHaveBeenCalled();
  expect(state.hold).toHaveBeenCalledTimes(1);
  expect(state.hold).toHaveBeenCalledWith(tx, orgId);
});
it('keeps one-time packs independent of recurring collection ownership', async () => {
  registerBillingContinuityPolicy();
  state.hold.mockResolvedValue(true);
  await assertCheckoutAllowed(orgId, 'checkout', {
    kind: BillingCheckoutKind.TOKEN_PACK,
    tx,
  });
  expect(state.hold).not.toHaveBeenCalled();
  expect(state.transaction).not.toHaveBeenCalled();
});
it('does not allow a token-pack context to bypass a charge-capable portal hold', async () => {
  registerBillingContinuityPolicy();
  state.hold.mockResolvedValue(true);
  await expect(
    assertCheckoutAllowed(orgId, 'portal', {
      kind: BillingCheckoutKind.TOKEN_PACK,
      tx,
    })
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});
it('keeps independent financial policy guards on one-time pack purchases', async () => {
  registerBillingContinuityPolicy();
  registerHook('subscriptions.checkout.authorize', () => {
    throw new Error('Synthetic financial review required');
  });
  await expect(
    assertCheckoutAllowed(orgId, 'checkout', {
      kind: BillingCheckoutKind.TOKEN_PACK,
      tx,
    })
  ).rejects.toThrow('Synthetic financial review required');
});
it('propagates unavailable hold evidence without treating it as an unheld account', async () => {
  registerBillingContinuityPolicy();
  asMock(hasBillingContinuityHold).mockRejectedValueOnce(
    new Error('Synthetic unavailable storage')
  );
  await expect(assertCheckoutAllowed(orgId)).rejects.toThrow(
    'Synthetic unavailable storage'
  );
});
it('leaves the original project seam usable before module startup', async () => {
  const inspect = vi.fn();
  registerHook('subscriptions.checkout.authorize', inspect);
  await assertCheckoutAllowed(orgId);
  expect(inspect).toHaveBeenCalledWith(orgId, 'checkout');
  expect(state.transaction).not.toHaveBeenCalled();
});
