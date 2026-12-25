import { afterEach, beforeAll, expect, it, vi } from 'vitest';

import type { EmailBranding } from '@/core/lib/email';
import { withScopeAsync } from '@/core/lib/infra/scope';
import { setRegisteredSites } from '@/core/lib/site/registry';

const state = vi.hoisted(() => ({
  rows: [] as { key: string; value: unknown }[],
  deps: undefined as { getBranding: () => Promise<EmailBranding> } | undefined,
}));
vi.mock('@/core/lib/email', () => ({
  FROM_EMAIL: 'noreply@example.test',
  setEmailDeps: (deps: typeof state.deps) => {
    state.deps = deps;
  },
}));
vi.mock('@/server/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => state.rows }),
      }),
    }),
  },
}));

beforeAll(async () => {
  await import('../email-deps');
});
afterEach(() => setRegisteredSites(null));

it('brands emails by the current site, with options for single-site installs', async () => {
  state.rows = [
    { key: 'site.name', value: 'Indigo Shop' },
    { key: 'site.url', value: 'https://shop.example' },
    { key: 'site.logo', value: '/logo.png' },
  ];
  setRegisteredSites([
    { id: 'alpha', name: 'Alpha', origins: ['https://alpha.example'] },
    { id: 'roleplay', name: 'Roleplay', origins: ['https://roleplay.example'] },
  ]);
  const plain = await state.deps!.getBranding();
  expect(plain.siteName).toBe('Indigo Shop');
  expect(plain.siteUrl).toBe('https://shop.example');
  const flirt = await withScopeAsync('alpha', () => state.deps!.getBranding());
  expect(flirt.siteName).toBe('Alpha');
  expect(flirt.siteUrl).toBe('https://alpha.example');
  expect(flirt.logoUrl).toBe('https://alpha.example/logo.png');
  // Cached per brand: the second brand never sees the first one's name.
  const role = await withScopeAsync('roleplay', () =>
    state.deps!.getBranding()
  );
  expect(role.siteName).toBe('Roleplay');
  expect((await state.deps!.getBranding()).siteName).toBe('Indigo Shop');
});
