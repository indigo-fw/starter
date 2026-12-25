import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const key = Symbol.for('indigo.activity.deps');
beforeEach(() => Reflect.deleteProperty(globalThis, key));
afterEach(() => Reflect.deleteProperty(globalThis, key));

it('shares the configured organization authorization resolver across bundles', async () => {
  const server = await import('../deps');
  const deps = { resolveOrgId: vi.fn(async () => 'authorized-organization') };
  server.setActivityDeps(deps);
  vi.resetModules();
  const route = await import('../deps');
  expect(
    await route.getActivityDeps().resolveOrgId(null, 'synthetic-user')
  ).toBe('authorized-organization');
  expect(deps.resolveOrgId).toHaveBeenCalledExactlyOnceWith(
    null,
    'synthetic-user'
  );
  const failure = new Error('Synthetic membership denied');
  route.setActivityDeps({
    resolveOrgId: async () => {
      throw failure;
    },
  });
  await expect(
    server.getActivityDeps().resolveOrgId(null, 'synthetic-user')
  ).rejects.toBe(failure);
});
it('fails explicitly before configuration', async () => {
  const deps = await import('../deps');
  expect(() => deps.getActivityDeps()).toThrow(
    'Activity dependencies not configured'
  );
});
