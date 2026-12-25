import { SiteHandoffLinks } from '../SiteHandoffLinks';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { setRegisteredSites } from '@/core/lib/site/registry';

const state = vi.hoisted(() => ({ site: '' }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-indigo-site': state.site }),
}));
vi.mock('@/lib/translations-server', () => ({
  getServerTranslations:
    async () => (text: string, params?: Record<string, string>) =>
      text.replace(/\{(\w+)\}/g, (_, key: string) => params?.[key] ?? ''),
}));

const SITES = [
  { id: 'alpha', name: 'Alpha', origins: ['http://alpha.test'] },
  { id: 'roleplay', name: 'Roleplay', origins: ['http://roleplay.test'] },
  { id: 'third', name: 'Third', origins: ['http://third.test'] },
];
afterEach(() => {
  cleanup();
  setRegisteredSites(null);
});

it('offers the other brands and keeps a safe return path', async () => {
  setRegisteredSites(SITES);
  state.site = 'roleplay';
  render(await SiteHandoffLinks({ callbackUrl: '/account/rewards' }));
  const links = screen.getAllByRole('link');
  expect(links.map((a) => a.textContent)).toEqual([
    'Continue with your Alpha account',
    'Continue with your Third account',
  ]);
  expect(links[0]?.getAttribute('href')).toBe(
    '/api/auth/site-handoff/start?source=alpha&return=%2Faccount%2Frewards'
  );
});

it('falls back to the home path for an unsafe return target', async () => {
  setRegisteredSites(SITES);
  state.site = 'alpha';
  render(await SiteHandoffLinks({ callbackUrl: 'https://evil.test/' }));
  expect(screen.getAllByRole('link')[0]?.getAttribute('href')).toBe(
    '/api/auth/site-handoff/start?source=roleplay&return=%2F'
  );
});

it('renders nothing in single-site mode or on an unresolved request', async () => {
  state.site = 'alpha';
  expect(await SiteHandoffLinks({})).toBeNull();
  setRegisteredSites(SITES);
  state.site = '';
  expect(await SiteHandoffLinks({})).toBeNull();
});

it('drops repeated callback parameters and login loops', async () => {
  setRegisteredSites(SITES);
  state.site = 'roleplay';
  for (const callbackUrl of [
    ['/account', '/chat'],
    '/de/login',
    '/api/auth/mfa',
  ]) {
    render(await SiteHandoffLinks({ callbackUrl }));
    expect(screen.getAllByRole('link')[0]?.getAttribute('href')).toBe(
      '/api/auth/site-handoff/start?source=alpha&return=%2F'
    );
    cleanup();
  }
});
