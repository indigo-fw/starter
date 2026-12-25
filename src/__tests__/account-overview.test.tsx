import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import AccountPage from '@/app/(public)/account/page';
import { IntlClientProvider } from '@/core/lib/i18n/IntlClientProvider';

const state = vi.hoisted(() => ({
  get: vi.fn(),
  list: vi.fn(),
  redirect: vi.fn(),
  path: '/de/account/support/one',
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({ usePathname: () => state.path }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: state.get } } }));
vi.mock('@/lib/locale-server', () => ({ getLocale: async () => 'de' }));
vi.mock('@/lib/trpc/server', () => ({
  serverTRPC: async () => ({ organizations: { list: state.list } }),
}));
vi.mock('@/core/lib/i18n/translations-server', () => ({
  getServerTranslations: async () => (text: string) => text,
}));
vi.mock('@/i18n/navigation', () => ({ redirect: state.redirect }));
vi.mock('@/components/public/CreateOrgCard', () => ({
  CreateOrgCard: () => null,
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it('returns a stale session to sign in before querying organizations', async () => {
  state.get.mockResolvedValue(null);
  await AccountPage();
  expect(state.redirect).toHaveBeenCalledWith({
    href: { pathname: '/login', query: { callbackUrl: '/account' } },
    locale: 'de',
  });
  expect(state.list).not.toHaveBeenCalled();
});
it('keeps the language on account cards', async () => {
  state.get.mockResolvedValue({
    user: { name: 'Example', email: 'synthetic@example.test' },
  });
  state.list.mockResolvedValue([{ id: 'one' }]);
  render(
    <IntlClientProvider locale="de" messages={{ General: {} }}>
      {await AccountPage()}
    </IntlClientProvider>
  );
  expect(
    screen.getAllByRole('link').map((a) => a.getAttribute('href'))
  ).toEqual(
    ['settings', 'security', 'billing', 'support'].map(
      (value) => '/de/account' + (value ? '/' + value : '')
    )
  );
});

vi.mock('@/config/site', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/site')>();
  return {
    ...actual,
    siteConfig: { ...actual.siteConfig, guestEmailDomain: 'internal.test' },
  };
});

it('hides a reserved guest address on the account overview', async () => {
  state.get.mockResolvedValue({
    user: { name: 'Guest', email: 'synthetic@INTERNAL.test' },
  });
  state.list.mockResolvedValue([{ id: 'one' }]);
  render(
    <IntlClientProvider locale="en" messages={{ General: {} }}>
      {await AccountPage()}
    </IntlClientProvider>
  );
  expect(screen.getByText('Guest')).toBeTruthy();
  expect(document.body.textContent).not.toContain('synthetic@');
});
