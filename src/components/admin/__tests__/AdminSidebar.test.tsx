import '@testing-library/jest-dom/vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AdminSidebar } from '@/components/admin/AdminSidebar';

const state = vi.hoisted(() => ({
  role: 'superadmin' as string | undefined,
  counts: undefined as Record<string, number> | undefined,
  useNavCounts: vi.fn(),
  leave: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/work/open',
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/config/admin-nav', async () => {
  const core = await import('@/core/config/admin-nav');
  const icon = () => null;
  const navigation = [
    {
      id: 'work',
      name: 'Work',
      icon,
      children: [
        { name: 'All', href: '/dashboard/work', icon },
        {
          name: 'Open',
          href: '/dashboard/work/open',
          icon,
          section: 'support' as const,
          countKey: 'open',
        },
        {
          name: 'Owner tools',
          href: '/dashboard/work/owner',
          icon,
          superadmin: true,
        },
      ],
    },
    {
      id: 'setup',
      name: 'Setup',
      icon,
      section: 'settings' as const,
      children: [{ name: 'General', href: '/dashboard/setup', icon }],
    },
  ];
  return {
    isNavGroup: core.isNavGroup,
    navigation,
    getActiveSectionId: (path: string) =>
      core.getActiveSectionId(navigation, path),
  };
});
vi.mock('@/config/admin-sidebar', () => ({
  securityHref: '/security',
  useNavCounts: state.useNavCounts,
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: state.role
      ? {
          user: {
            name: 'Synthetic',
            email: 's@example.test',
            role: state.role,
          },
        }
      : null,
  }),
  signOut: state.signOut,
}));
vi.mock('@/core/lib/notifications/leave-browser-alerts', () => ({
  leaveBrowserAlerts: state.leave,
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (text: string) => text,
  dataTranslations: () => (text: string) => text,
}));
vi.mock('@/core/components/TokenBalance', () => ({ TokenBalance: () => null }));
vi.mock('@/core/components/dashboard/CommandPalette', () => ({
  CommandPalette: ({ navItems }: { navItems: { name: string }[] }) => (
    <output>{navItems.map(({ name }) => name).join()}</output>
  ),
  useCommandPaletteShortcut: () => {},
}));
vi.mock('@/core/components/dashboard/NotificationBell', () => ({
  NotificationBell: () => null,
}));
vi.mock('@/core/components/dashboard/OrgSwitcher', () => ({
  OrgSwitcher: () => null,
}));
vi.mock('@/core/store/theme-store', () => ({
  useThemeStore: () => ({
    theme: 'light',
    setTheme: vi.fn(),
    initTheme: () => {},
  }),
}));
vi.mock('@/core/store/preferences-store', () => ({
  usePreferencesStore: () => vi.fn(),
}));

beforeEach(() => {
  state.role = 'superadmin';
  state.counts = undefined;
  state.useNavCounts.mockImplementation(() => state.counts);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('shows only what the role may open, in the menu and in the search', () => {
  const { unmount } = render(<AdminSidebar />);
  expect(screen.getByRole('status')).toHaveTextContent(
    'All,Open,Owner tools,General'
  );
  unmount();
  state.role = 'user';
  render(<AdminSidebar />);
  expect(screen.getByRole('status')).toHaveTextContent(/^All$/);
  expect(screen.queryByRole('link', { name: 'Open' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Setup' })).toBeNull();
});

it('marks only the closest entry as the open one', () => {
  render(<AdminSidebar />);
  expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute(
    'aria-current'
  );
  expect(screen.getByRole('link', { name: 'All' })).not.toHaveAttribute(
    'aria-current'
  );
});

it('shows the numbers of the project hook and nothing without them', () => {
  const { rerender } = render(<AdminSidebar />);
  expect(state.useNavCounts).toHaveBeenLastCalledWith(true);
  expect(screen.getByRole('link', { name: 'Open' })).toBeInTheDocument();
  state.counts = { open: 1200 };
  rerender(<AdminSidebar />);
  expect(
    screen.getByRole('link', { name: /^Open ?999\+$/ })
  ).toBeInTheDocument();
  state.counts = { open: 0, other: 3 };
  rerender(<AdminSidebar />);
  expect(screen.getByRole('link', { name: 'Open' })).toBeInTheDocument();
  state.role = undefined;
  rerender(<AdminSidebar />);
  expect(state.useNavCounts).toHaveBeenLastCalledWith(false);
});

it('releases the browser alerts before the session ends', async () => {
  const released = Promise.withResolvers<void>();
  state.leave.mockReturnValueOnce(released.promise);
  // The page is left afterwards, which jsdom cannot do.
  state.signOut.mockReturnValueOnce(new Promise(() => {}));
  render(<AdminSidebar />);
  fireEvent.click(screen.getByTitle('Synthetic'));
  fireEvent.click(screen.getByRole('button', { name: 'Sign Out' }));
  expect(state.leave).toHaveBeenCalledOnce();
  expect(state.signOut).not.toHaveBeenCalled();
  await act(async () => released.resolve());
  expect(state.signOut).toHaveBeenCalledOnce();
});
