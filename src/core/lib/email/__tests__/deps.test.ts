import { afterEach, expect, it, vi } from 'vitest';

// The custom server, Next.js instrumentation and each route bundle hold their
// own module instance; deps registered by one must be visible to the others.
afterEach(() => {
  vi.resetModules();
  delete (globalThis as { [k: symbol]: unknown })[
    Symbol.for('indigo.email.deps')
  ];
});

it('shares registered email deps across module instances', async () => {
  const first = await import('../deps');
  const getBranding = vi.fn();
  first.setEmailDeps({ getBranding });
  vi.resetModules();
  const second = await import('../deps');
  expect(second).not.toBe(first);
  expect(second.getEmailDeps().getBranding).toBe(getBranding);
});

it('still fails loudly when nothing registered deps', async () => {
  const { getEmailDeps } = await import('../deps');
  expect(() => getEmailDeps()).toThrow(/Email deps not configured/);
});
