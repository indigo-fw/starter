import PanelLayout from '../(panel)/layout';
import { beforeEach, expect, it, vi } from 'vitest';

import { Role } from '@/core/policy';

const mock = vi.hoisted(() => ({
  session: vi.fn(),
  redirect: vi.fn((to: string) => {
    throw new Error('redirect ' + to);
  }),
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({ redirect: mock.redirect }));
vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: mock.session } },
}));
vi.mock('@/components/admin/AdminSidebar', () => ({
  AdminSidebar: () => null,
}));
vi.mock('@/components/admin/DashboardShellWrapper', () => ({
  DashboardShellWrapper: () => null,
}));
vi.mock('@/core/components/dashboard/PreferencesHydrator', () => ({
  PreferencesHydrator: () => null,
}));
vi.mock('@/core/components/Toaster', () => ({ Toaster: () => null }));
beforeEach(() => vi.clearAllMocks());

const open = () => PanelLayout({ children: null });

it.each([Role.USER, null, undefined, 'unknown'])(
  'keeps an account with the role %s out of the panel',
  async (role) => {
    mock.session.mockResolvedValue({ user: { role } });
    await expect(open()).rejects.toThrow('redirect /');
  }
);
it.each([Role.EDITOR, Role.ADMIN, Role.SUPERADMIN])(
  'opens the panel for the role %s',
  async (role) => {
    mock.session.mockResolvedValue({ user: { role } });
    await expect(open()).resolves.toBeTruthy();
  }
);
it('leaves a visitor without a session to the sign-in of the pages', async () => {
  mock.session.mockResolvedValue(null);
  await expect(open()).resolves.toBeTruthy();
});
