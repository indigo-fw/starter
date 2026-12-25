import { expect, it, vi } from 'vitest';

it('shares the startup readers with a separately bundled dashboard and retains subsequent replacements', async () => {
  const slot = '__indigoAffiliatesDeps';
  const previous = Object.getOwnPropertyDescriptor(globalThis, slot);
  try {
    Reflect.deleteProperty(globalThis, slot);
    const startup = await import('../deps');
    expect(() => startup.getAffiliatesDeps()).toThrow('not configured');
    const initial = {
      paymentTransactionsTable: null,
      getRevenueByUsers: async () =>
        new Map<string, { totalRevenueCents: number }>(),
    };
    startup.setAffiliatesDeps(initial);
    vi.resetModules();
    const route = await import('../deps');
    expect(route.getAffiliatesDeps).not.toBe(startup.getAffiliatesDeps);
    expect(route.getAffiliatesDeps()).toBe(initial);
    const updated = { ...initial };
    route.setAffiliatesDeps(updated);
    expect(startup.getAffiliatesDeps()).toBe(updated);
  } finally {
    Reflect.deleteProperty(globalThis, slot);
    if (previous) Object.defineProperty(globalThis, slot, previous);
  }
});
