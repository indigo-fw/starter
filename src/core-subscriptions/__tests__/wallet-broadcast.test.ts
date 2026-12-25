import { broadcastTokenBalance } from '../lib/token-service';
import { expect, it, vi } from 'vitest';

const publish = vi.hoisted(() => vi.fn());
vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/core-subscriptions/deps', () => ({
  getSubscriptionsDeps: () => ({ broadcastEvent: publish }),
}));
it('publishes a refresh hint without balances or customer data', () => {
  broadcastTokenBalance('tenant', 732);
  expect(publish).toHaveBeenCalledExactlyOnceWith(
    'org:tenant',
    'token_balance_update',
    { orgId: 'tenant', refreshWallet: true }
  );
});
