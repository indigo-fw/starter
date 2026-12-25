import { expect, it, vi } from 'vitest';

it('shares the startup readers with a separately bundled dashboard and retains subsequent replacements', async () => {
  const slot = '__indigoApiDeps';
  const previous = Object.getOwnPropertyDescriptor(globalThis, slot);
  try {
    Reflect.deleteProperty(globalThis, slot);
    const startup = await import('../deps');
    expect(() => startup.getApiDeps()).toThrow('not configured');
    const unused = (): never => {
      throw Error('No external operations in registry tests');
    };
    const initial = { resolveOrgId: unused };
    startup.setApiDeps(initial);
    vi.resetModules();
    const route = await import('../deps');
    expect(route.getApiDeps).not.toBe(startup.getApiDeps);
    expect(route.getApiDeps()).toBe(initial);
    const updated = { ...initial };
    route.setApiDeps(updated);
    expect(startup.getApiDeps()).toBe(updated);
  } finally {
    Reflect.deleteProperty(globalThis, slot);
    if (previous) Object.defineProperty(globalThis, slot, previous);
  }
});

it('retains the project scope catalogue across bundles without granting access to keys', async () => {
  const startup = await import('../lib/api-scopes');
  const scope = 'read:test-' + crypto.randomUUID();
  startup.registerApiScopes([
    { id: scope, label: 'Fixture', module: 'fixture' },
  ]);
  vi.resetModules();
  const route = await import('../lib/api-scopes');
  expect(route.validateScopes([scope, 'missing'])).toEqual(['missing']);
  expect(route.hasScope([], scope)).toBe(false);
});
