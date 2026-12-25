import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { setRegisteredSites } from '@/core/lib/site/registry';
import { createTRPCContext } from '@/server/trpc';

const state = vi.hoisted(() => ({
  session: null as unknown,
  ensure: vi.fn(),
}));
vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: () => Promise.resolve(state.session) } },
}));
vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/core/lib/site/membership', () => ({
  ensureSiteMembership: state.ensure,
}));

const SITES = [
  { id: 'roleplay', name: 'Roleplay', origins: ['http://roleplay.test'] },
];
beforeEach(() => {
  state.session = null;
  state.ensure.mockReset().mockResolvedValue(undefined);
});
afterEach(() => setRegisteredSites(null));

it('fails closed on an unregistered host even when the proxy was bypassed', async () => {
  setRegisteredSites(SITES);
  await expect(
    createTRPCContext({ headers: new Headers({ host: 'evil.test' }) })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

it('resolves the site from the host and records the first authenticated visit', async () => {
  setRegisteredSites(SITES);
  state.session = { user: { id: 'u-1' }, session: { createdAt: new Date() } };
  const ctx = await createTRPCContext({
    headers: new Headers({ host: 'roleplay.test', 'x-site-id': 'spoofed' }),
  });
  expect(ctx.site?.id).toBe('roleplay');
  expect(state.ensure).toHaveBeenCalledWith('u-1', 'roleplay');
});

it('records nothing for anonymous visitors or single-site deployments', async () => {
  setRegisteredSites(SITES);
  const anonymous = await createTRPCContext({
    headers: new Headers({ host: 'roleplay.test' }),
  });
  expect(anonymous.site?.id).toBe('roleplay');
  setRegisteredSites([]);
  state.session = { user: { id: 'u-1' }, session: { createdAt: new Date() } };
  const single = await createTRPCContext({
    headers: new Headers({ host: 'anything.test' }),
  });
  expect(single.site).toBeUndefined();
  expect(state.ensure).not.toHaveBeenCalled();
});
