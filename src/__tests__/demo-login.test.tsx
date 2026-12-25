// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import PublicLogin from '@/app/(public)/login/page';
import StaffLogin from '@/app/dashboard/(auth)/login/page';

const login = vi.hoisted(() => ({
  host: 'demo.indigo-fw.dev',
  props: vi.fn((_props: unknown) => null),
}));
vi.mock('server-only', () => ({}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: login.host }),
}));
vi.mock('@/lib/translations-server', () => ({
  getServerTranslations: async () => (label: string) => label,
}));
vi.mock('@/core/components/auth/SiteHandoffLinks', () => ({
  SiteHandoffLinks: () => null,
}));
vi.mock('@/app/(public)/login/LoginForm', () => ({ LoginForm: login.props }));
vi.mock('@/app/dashboard/(auth)/login/LoginPageClient', () => ({
  LoginPageClient: login.props,
}));
beforeEach(() => {
  login.host = 'demo.indigo-fw.dev';
  vi.stubEnv('INDIGO_ROBOTS_PROFILE', 'demo');
  vi.stubEnv('BETTER_AUTH_URL', 'https://demo.indigo-fw.dev');
  vi.stubEnv('INIT_ADMIN_PASSWORD', 'synthetic-private');
  vi.stubEnv('INIT_ADMIN_EMAIL', 'installer@example.invalid');
  vi.stubEnv('INDIGO_PUBLIC_DEMO_EMAIL', 'demo@example.invalid');
  vi.stubEnv('INDIGO_PUBLIC_DEMO_PASSWORD', 'synthetic-public');
});
afterEach(() => {
  vi.unstubAllEnvs();
  login.props.mockClear();
});
async function renderLogins() {
  renderToStaticMarkup(
    await PublicLogin({ searchParams: Promise.resolve({}) })
  );
  renderToStaticMarkup(await StaffLogin());
  expect(login.props).toHaveBeenCalledTimes(2);
  return login.props.mock.calls.map(([props]) => props);
}
it('only advertises the dedicated disposable pair on the configured demo', async () => {
  for (const props of await renderLogins())
    expect(props).toMatchObject({
      devPassword: 'synthetic-public',
      devEmail: 'demo@example.invalid',
      isDemo: true,
    });
});
it.each([
  'profile',
  'origin',
  'host',
  'missing',
  'password',
  'email',
  'development',
])('withholds credentials for %s', async (scenario) => {
  if (scenario === 'profile') vi.stubEnv('INDIGO_ROBOTS_PROFILE', 'public');
  if (scenario === 'origin')
    vi.stubEnv('BETTER_AUTH_URL', 'https://other.invalid');
  if (scenario === 'host') login.host = 'other.invalid';
  if (scenario === 'missing')
    vi.stubEnv('INDIGO_PUBLIC_DEMO_PASSWORD', undefined);
  if (scenario === 'password')
    vi.stubEnv('INDIGO_PUBLIC_DEMO_PASSWORD', 'synthetic-private');
  if (scenario === 'email')
    vi.stubEnv('INDIGO_PUBLIC_DEMO_EMAIL', 'Installer@example.invalid');
  if (scenario === 'development') {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('INDIGO_ROBOTS_PROFILE', undefined);
  }
  for (const props of await renderLogins()) {
    expect(props).not.toHaveProperty('devPassword');
    expect(props).not.toHaveProperty('devEmail');
  }
});
