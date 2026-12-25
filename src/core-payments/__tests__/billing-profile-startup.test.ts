import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ writes: [] as unknown[], failNext: false }));
vi.mock('@/server/db', () => ({
  db: {
    insert: () => ({
      values: (value: unknown) => {
        state.writes.push(value);
        return {
          onConflictDoNothing: async () => {
            if (state.failNext) {
              state.failNext = false;
              throw new Error('Synthetic billing storage failure');
            }
          },
        };
      },
    }),
  },
}));
vi.mock('@/config/payment-providers', () => ({
  getEnabledProviderConfigs: () => [],
}));
vi.mock('@/config/plans', () => ({
  getPlan: vi.fn(),
  getPlanByProviderPriceId: vi.fn(),
  getProviderPriceId: vi.fn(),
}));
vi.mock('@/core-payments/deps', () => ({ setPaymentsDeps: vi.fn() }));
vi.mock('@/core-subscriptions/lib/subscription-service', () => ({
  getSubscription: vi.fn(),
}));
vi.mock('@/server/lib/resolve-org', () => ({ resolveOrgId: vi.fn() }));

beforeEach(async () => {
  vi.resetModules();
  const { clearHooks } = await import('@/core/lib/module/module-hooks');
  clearHooks('org.created');
  state.writes = [];
  state.failNext = false;
});
afterEach(async () => {
  const { clearHooks } = await import('@/core/lib/module/module-hooks');
  clearHooks('org.created');
});

it('initializes billing when organization creation runs in a separately loaded module graph', async () => {
  await import('@/config/deps/payments-deps');
  vi.resetModules();
  const { runHook } = await import('@/core/lib/module/module-hooks');
  const organizationId = crypto.randomUUID();
  await runHook('org.created', organizationId, 'Synthetic personal account');
  expect(state.writes).toEqual([
    { organizationId, legalName: 'Synthetic personal account' },
  ]);
});

it('installed template setup survives separate bundles and replaces registration instead of doubling writes', async () => {
  await import('@/config/deps/payments-deps');
  vi.resetModules();
  await import('../_templates/config/deps/payments-deps');
  vi.resetModules();
  const { runHook } = await import('@/core/lib/module/module-hooks');
  const organizationId = crypto.randomUUID();
  await runHook('org.created', organizationId, 'Synthetic template account');
  expect(state.writes).toEqual([
    { organizationId, legalName: 'Synthetic template account' },
  ]);
});

it('retains the initializer after one storage failure so the same event can be retried', async () => {
  await import('@/config/deps/payments-deps');
  vi.resetModules();
  const { runHook } = await import('@/core/lib/module/module-hooks');
  const organizationId = crypto.randomUUID();
  state.failNext = true;
  await runHook('org.created', organizationId, 'Synthetic retry');
  await runHook('org.created', organizationId, 'Synthetic retry');
  expect(state.writes).toEqual([
    { organizationId, legalName: 'Synthetic retry' },
    { organizationId, legalName: 'Synthetic retry' },
  ]);
});
