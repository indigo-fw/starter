import { beforeEach, expect, it, vi } from 'vitest';

import { getFeatureEntitlement } from '@/core-subscriptions/lib/feature-entitlement';
import type { DrizzleDBOrTx } from '@/server/db';

const mock = vi.hoisted(() => ({
  native: vi.fn(),
  finite: vi.fn(),
  transaction: vi.fn(),
}));
vi.mock('@/core-subscriptions/lib/subscription-access', () => ({
  getEntitlementSubscription: mock.native,
}));
vi.mock('@/core-subscriptions/lib/finite-access', () => ({
  getFinitePlanAccess: mock.finite,
}));
vi.mock('@/server/db', () => ({ db: { transaction: mock.transaction } }));
const org = '00000000-0000-4000-8000-000000000001',
  user = '00000000-0000-4000-8000-000000000002';
function fixture(
  candidates: unknown[] = [],
  members: unknown[] = [{ userId: user, role: 'owner' }]
) {
  const results = [candidates, members],
    select = vi.fn(() => ({
      from: () => ({
        where: () => ({
          limit: () => {
            const rows = results.shift() ?? [];
            return Object.assign(Promise.resolve(rows), {
              for: async () => rows,
            });
          },
        }),
      }),
    }));
  return { tx: { select } as unknown as DrizzleDBOrTx, select };
}
beforeEach(() => {
  vi.resetAllMocks();
  mock.native.mockResolvedValue(null);
  mock.finite.mockResolvedValue({
    kind: 'finite',
    id: crypto.randomUUID(),
    planId: 'pro',
    paidPeriodVerified: false,
    authorizesPayments: false,
  });
});
it('keeps current native access authoritative without consulting older finite ownership', async () => {
  const f = fixture([{ userId: null }]);
  mock.native.mockResolvedValue({ id: 'native', planId: 'pro' });
  expect(await getFeatureEntitlement(org, { tx: f.tx })).toMatchObject({
    kind: 'native',
    planId: 'pro',
  });
  expect(f.select).not.toHaveBeenCalled();
  expect(mock.finite).not.toHaveBeenCalled();
  expect(mock.transaction).not.toHaveBeenCalled();
});
it('returns null when neither current native nor enabled finite access exists', async () => {
  const f = fixture();
  expect(await getFeatureEntitlement(org, { tx: f.tx })).toBeNull();
  expect(mock.finite).not.toHaveBeenCalled();
});
it('reads finite personal ownership on the exact borrowed client and rechecks native takeover', async () => {
  const f = fixture([{ userId: user }]);
  expect(await getFeatureEntitlement(org, { tx: f.tx })).toMatchObject({
    kind: 'finite',
    access: { paidPeriodVerified: false, authorizesPayments: false },
  });
  expect(mock.finite).toHaveBeenCalledWith(f.tx, {
    organizationId: org,
    userId: user,
  });
  expect(mock.native).toHaveBeenCalledTimes(2);
  expect(mock.transaction).not.toHaveBeenCalled();
});
it('returns a native successor that became current before finite account serialization', async () => {
  const f = fixture([{ userId: user }]);
  mock.native
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ planId: 'native-pro' });
  mock.finite.mockResolvedValue(null);
  expect(await getFeatureEntitlement(org, { tx: f.tx })).toMatchObject({
    kind: 'native',
    planId: 'native-pro',
  });
});
it.each(
  [
    [
      { userId: user, role: 'owner' },
      { userId: crypto.randomUUID(), role: 'member' },
    ],
    [],
  ].map((members) => ({ members }))
)(
  'refuses enabled finite access with unreviewed membership $members',
  async ({ members }) => {
    const f = fixture([{ userId: user }], members);
    await expect(
      getFeatureEntitlement(org, { tx: f.tx })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  }
);
it('propagates unavailable or blocked finite evidence instead of treating it as a free account', async () => {
  const f = fixture([{ userId: user }]);
  mock.finite.mockRejectedValue(new Error('synthetic unavailable'));
  await expect(getFeatureEntitlement(org, { tx: f.tx })).rejects.toThrow(
    'synthetic unavailable'
  );
});
it('opens one short root transaction only when no caller transaction was provided', async () => {
  const f = fixture();
  mock.transaction.mockImplementation(
    async (run: (tx: DrizzleDBOrTx) => Promise<unknown>) => run(f.tx)
  );
  expect(await getFeatureEntitlement(org)).toBeNull();
  expect(mock.transaction).toHaveBeenCalledOnce();
});
