import { beforeEach, expect, it, vi } from 'vitest';

import type { PaymentProviderConfig } from '@/core-payments/types/payment';
import {
  getCheckoutProvider,
  prepareMembershipCheckout,
} from '@/core-subscriptions/lib/checkout-provider';

const state = vi.hoisted(() => ({
  enabled: true,
  configs: [] as PaymentProviderConfig[],
  initialize: vi.fn(),
}));
vi.mock('@/core-subscriptions/deps', () => ({
  getSubscriptionsDeps: () => ({
    isBillingEnabled: () => state.enabled,
    getEnabledProviders: () => state.configs,
    getProvider: state.initialize,
  }),
}));
const config: PaymentProviderConfig = {
  id: 'synthetic',
  name: 'Synthetic',
  description: 'Local fixture',
  enabled: true,
  supportsRecurring: true,
  supportsOneTimePayments: true,
  supportsCustomerPortal: true,
  allowedIntervals: ['monthly', 'yearly'],
};
beforeEach(() => {
  state.enabled = true;
  state.configs = [{ ...config }];
  state.initialize.mockReset().mockResolvedValue({ config: { ...config } });
});
it.each(['checkout', 'pack', 'portal'] as const)(
  'refuses absent, disabled or ambiguous configuration before initializing %s',
  async (action) => {
    for (const configs of [
      [],
      [{ ...config, enabled: false }],
      [config, config],
    ]) {
      state.configs = configs;
      await expect(
        getCheckoutProvider(config.id, action)
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    }
    expect(state.initialize).not.toHaveBeenCalled();
  }
);
it('refuses globally disabled billing even with a configured provider', async () => {
  state.enabled = false;
  await expect(
    getCheckoutProvider(config.id, 'checkout')
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(state.initialize).not.toHaveBeenCalled();
});
it.each(['pack', 'portal'] as const)(
  'requires the configured %s capability before initializing',
  async (action) => {
    state.configs = [
      {
        ...config,
        supportsOneTimePayments: false,
        supportsCustomerPortal: false,
      },
    ];
    await expect(getCheckoutProvider(config.id, action)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(state.initialize).not.toHaveBeenCalled();
  }
);
it('checks configured billing intervals before initializing', async () => {
  await expect(
    getCheckoutProvider(config.id, 'checkout', 'quarterly')
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(state.initialize).not.toHaveBeenCalled();
});
it('refuses a cached SDK for a different provider', async () => {
  state.initialize.mockResolvedValue({ config: { ...config, id: 'other' } });
  await expect(
    getCheckoutProvider(config.id, 'checkout')
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});
it('refuses a disabled SDK even if its configuration still advertises it', async () => {
  state.initialize.mockResolvedValue({ config: { ...config, enabled: false } });
  await expect(
    getCheckoutProvider(config.id, 'checkout')
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});
it('rechecks configuration after asynchronous SDK initialization', async () => {
  state.initialize.mockImplementation(async () => {
    state.configs = [];
    return { config };
  });
  await expect(
    getCheckoutProvider(config.id, 'checkout')
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});
it('refuses a prepared dispatcher if the provider was disabled during the price read', async () => {
  const dispatch = vi.fn();
  state.initialize.mockResolvedValue({
    config,
    prepareSubscriptionCheckout: async () => {
      state.configs = [];
      return dispatch;
    },
  });
  const provider = await getCheckoutProvider(config.id, 'checkout', 'monthly');
  await expect(
    prepareMembershipCheckout(provider, {
      planId: 'synthetic',
      interval: 'monthly',
    })
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(dispatch).not.toHaveBeenCalled();
});
it('keeps an enabled manual nonrecurring provider eligible for subscription checkout', async () => {
  state.configs = [{ ...config, supportsRecurring: false }];
  await expect(
    getCheckoutProvider(config.id, 'checkout', 'yearly')
  ).resolves.toMatchObject({ config: { id: config.id } });
});
