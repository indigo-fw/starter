import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { PaymentProvider } from '@/core-payments/types/payment';

const state = vi.hoisted(() => ({ configs: [] as { id: string }[] }));
vi.mock('@/core-payments/deps', () => ({
  getPaymentsDeps: () => ({ getEnabledProviderConfigs: () => state.configs }),
}));
function processor(id: string): PaymentProvider {
  return {
    config: {
      id,
      name: id,
      description: '',
      enabled: true,
      supportsRecurring: true,
    },
    createCheckout: async () => ({
      url: 'http://localhost/checkout',
      providerId: id,
    }),
    handleWebhook: async () => ({
      type: 'payment.completed',
      providerData: {},
    }),
  };
}
const runtime = globalThis as typeof globalThis & {
  __indigoPaymentProviders?: unknown;
};
beforeEach(() => {
  delete runtime.__indigoPaymentProviders;
  vi.resetModules();
  state.configs = [];
});
afterEach(() => {
  delete runtime.__indigoPaymentProviders;
  vi.unstubAllEnvs();
});

it('retains a custom provider across independent route module instances without a built-in overwrite', async () => {
  const first = await import('@/core-payments/lib/factory'),
    provider = processor('stripe'),
    factory = vi.fn(async () => provider);
  first.registerPaymentProvider('stripe', factory, 'application.mock');
  vi.resetModules();
  const second = await import('@/core-payments/lib/factory');
  expect(await second.getProvider('stripe')).toBe(provider);
  expect(await first.getProvider('stripe')).toBe(provider);
  expect(factory).toHaveBeenCalledTimes(1);
});
it('initializes concurrent checkouts and callbacks once', async () => {
  const registry = await import('@/core-payments/lib/factory'),
    provider = processor('test'),
    factory = vi.fn(async () => provider);
  registry.registerPaymentProvider('test', factory);
  expect(
    await Promise.all([
      registry.getProvider('test'),
      registry.getProvider('test'),
      registry.getProvider('test'),
    ])
  ).toEqual([provider, provider, provider]);
  expect(factory).toHaveBeenCalledTimes(1);
});
it('allows retry after initialization throws or remains unconfigured', async () => {
  const registry = await import('@/core-payments/lib/factory'),
    provider = processor('test'),
    factory = vi
      .fn<() => Promise<PaymentProvider | null>>()
      .mockRejectedValueOnce(new Error('temporary'))
      .mockResolvedValueOnce(null)
      .mockResolvedValue(provider);
  registry.registerPaymentProvider('test', factory);
  await expect(registry.getProvider('test')).rejects.toThrow('temporary');
  expect(await registry.getProvider('test')).toBeNull();
  expect(await registry.getProvider('test')).toBe(provider);
  expect(factory).toHaveBeenCalledTimes(3);
});
it('evicts a replaced cached client and refuses a replaced in-flight client', async () => {
  const registry = await import('@/core-payments/lib/factory'),
    old = processor('old'),
    next = processor('next');
  registry.registerPaymentProvider('test', async () => old);
  expect(await registry.getProvider('test')).toBe(old);
  registry.registerPaymentProvider('test', async () => next);
  expect(await registry.getProvider('test')).toBe(next);
  let complete: ((value: PaymentProvider) => void) | undefined;
  registry.registerPaymentProvider(
    'test',
    () =>
      new Promise((resolve) => {
        complete = resolve;
      })
  );
  const waiting = registry.getProvider('test');
  await Promise.resolve();
  registry.registerPaymentProvider('test', async () => next);
  expect(complete).toBeTypeOf('function');
  complete?.(old);
  await expect(waiting).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await registry.getProvider('test')).toBe(next);
});
it('named re-registration is stable, and explicit removal prevents stale initialization from escaping', async () => {
  const registry = await import('@/core-payments/lib/factory'),
    provider = processor('test');
  registry.registerPaymentProvider(
    'test',
    async () => provider,
    'application.test'
  );
  const duplicate = vi.fn(async () => processor('wrong'));
  registry.registerPaymentProvider('test', duplicate, 'application.test');
  expect(await registry.getProvider('test')).toBe(provider);
  expect(duplicate).not.toHaveBeenCalled();
  registry.unregisterPaymentProvider('test');
  expect(await registry.getProvider('test')).toBeNull();
});
it('bounds registry growth with explicit eviction and validates extension identities', async () => {
  const registry = await import('@/core-payments/lib/factory');
  registry.unregisterPaymentProvider('stripe');
  registry.unregisterPaymentProvider('inovio');
  for (let i = 0; i < 64; i++)
    registry.registerPaymentProvider('test-' + i, async () => null);
  expect(() =>
    registry.registerPaymentProvider('overflow', async () => null)
  ).toThrow('Too many');
  registry.unregisterPaymentProvider('test-0');
  expect(() =>
    registry.registerPaymentProvider('replacement', async () => null)
  ).not.toThrow();
  expect(() =>
    registry.registerPaymentProvider('../bad', async () => null)
  ).toThrow('Invalid');
  expect(() =>
    registry.registerPaymentProvider('test', async () => null, 'bad id')
  ).toThrow('Invalid');
});
it('keeps disabled billing and default selection unchanged', async () => {
  const registry = await import('@/core-payments/lib/factory');
  expect(registry.isBillingEnabled()).toBe(false);
  expect(await registry.getDefaultProvider()).toBeNull();
  const provider = processor('test');
  registry.registerPaymentProvider('test', async () => provider);
  state.configs = [{ id: 'test' }];
  expect(registry.isBillingEnabled()).toBe(true);
  expect(await registry.getDefaultProvider()).toBe(provider);
  expect(registry.getEnabledProviders()).toEqual(state.configs);
});
