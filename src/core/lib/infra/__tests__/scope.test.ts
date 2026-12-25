import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.resetModules());

it('shares the request scope across module instances', async () => {
  const first = await import('../scope');
  vi.resetModules();
  const second = await import('../scope');
  expect(second).not.toBe(first);
  expect(first.withScope('alpha', () => second.getScope())).toBe('alpha');
  expect(
    await first.withScopeAsync('roleplay', async () => {
      await Promise.resolve();
      return second.getScopedKey('branding');
    })
  ).toBe('roleplay:branding');
  expect(second.getScope()).toBeNull();
  expect(second.getScopedKey('branding')).toBe('branding');
});
