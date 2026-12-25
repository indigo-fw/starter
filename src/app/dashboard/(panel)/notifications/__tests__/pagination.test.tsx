import NotificationsPage from '../page';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

import { NotificationBell } from '@/core/components/dashboard/NotificationBell';

const ui = vi.hoisted(() => ({
  read: vi.fn(),
  all: vi.fn(),
  remove: vi.fn(),
  browser: 'active',
  pending: false,
  failed: false,
  cached: false,
  fetching: false,
  stale: false,
  retry: vi.fn(),
  calls: vi.fn(),
  fail: false,
}));
vi.mock('next-intl', () => ({ useLocale: () => 'de' }));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    isPending: ui.pending,
    data: {
      user: { id: 'owner' },
      session: { id: ui.browser, userId: 'owner' },
    },
  }),
}));
vi.mock('@/core/lib/i18n/translations', () => ({
  useAdminTranslations: () => (key: string) => key,
}));
vi.mock('@/components/public/DeviceNotifications', () => ({
  DeviceNotifications: () => null,
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (s: string) => s,
}));
vi.mock('@/core/lib/infra/datetime', () => ({
  formatRelativeTime: (_date: unknown, locale: string) =>
    locale === 'de' ? 'gestern' : 'yesterday',
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({}),
    notifications: {
      list: {
        useQuery: (input: { cursor?: string }) => {
          ui.calls(input);
          if (ui.fail && input.cursor)
            return { isError: true, refetch: ui.retry };
          return {
            isFetchedAfterMount: !ui.cached,
            isFetching: ui.fetching,
            isError: ui.stale,
            refetch: ui.retry,
            data: {
              items: [
                {
                  id: 'one',
                  read: !input.cursor,
                  actionUrl: input.cursor
                    ? '/dashboard/settings/support/test?from=inbox#reply'
                    : '//other.invalid/path',
                  title: input.cursor ? 'Older notice' : 'Latest notice',
                },
              ],
              nextCursor: input.cursor ? undefined : 'page-two',
            },
          };
        },
      },
      unreadCount: {
        useQuery: () => ({
          data: 5,
          isFetchedAfterMount: !ui.cached,
          isFetching: ui.fetching,
          isError: ui.stale,
        }),
      },
      markAllRead: {
        useMutation: () => ({
          mutate: ui.all,
          isError: ui.failed,
          reset: vi.fn(),
        }),
      },
      markRead: { useMutation: () => ({ mutate: ui.read, reset: vi.fn() }) },
      delete: { useMutation: () => ({ mutate: ui.remove, reset: vi.fn() }) },
    },
  },
}));
afterEach(() => {
  ui.fail = false;
  ui.browser = 'active';
  ui.pending = ui.cached = ui.fetching = ui.failed = ui.stale = false;
  cleanup();
  vi.clearAllMocks();
});
it('loads earlier notifications and returns without duplicating a page', () => {
  render(<NotificationsPage />);
  expect(screen.getByText('Latest notice')).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect(ui.calls).toHaveBeenLastCalledWith({
    inbox: { owner: 'owner', browserId: 'active' },
    limit: 50,
    cursor: 'page-two',
  });
  const older = screen.getByRole('link', { name: 'Older notice' });
  expect(older.getAttribute('href')).toBe(
    '/dashboard/settings/support/test?from=inbox#reply'
  );
  older.addEventListener('click', (event) => event.preventDefault());
  fireEvent.click(older);
  expect(ui.read).toHaveBeenCalledExactlyOnceWith({
    inbox: { owner: 'owner', browserId: 'active' },
    id: 'one',
  });
  expect(screen.queryByText('Latest notice')).toBeNull();
  expect(
    screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')
  ).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
  expect(screen.getByText('Latest notice')).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
});
it('keeps retry and previous available if the next page fails', () => {
  ui.fail = true;
  render(<NotificationsPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect(screen.getByRole('alert')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(ui.retry).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
  expect(screen.getByText('Latest notice')).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
});

it('hides stale inbox pages and resets the cursor and actions on session change', () => {
  const view = render(<NotificationsPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  ui.browser = 'next';
  ui.cached = true;
  view.rerender(<NotificationsPage />);
  expect(screen.queryByText('Older notice')).toBeNull();
  expect(screen.queryByText('Latest notice')).toBeNull();
  fireEvent.click(screen.getByText('Mark all read'));
  expect(ui.all).not.toHaveBeenCalled();
  ui.cached = false;
  ui.fetching = true;
  view.rerender(<NotificationsPage />);
  expect(screen.queryByText('Latest notice')).toBeNull();
  ui.fetching = false;
  ui.stale = true;
  view.rerender(<NotificationsPage />);
  expect(screen.queryByText('Latest notice')).toBeNull();
  ui.stale = false;
  view.rerender(<NotificationsPage />);
  expect(screen.getByText('Latest notice')).toBeTruthy();
  const inbox = { owner: 'owner', browserId: 'next' };
  fireEvent.click(screen.getByText('Mark all read'));
  expect(ui.all).toHaveBeenCalledExactlyOnceWith({ inbox });
  fireEvent.click(screen.getByTitle('Delete'));
  expect(ui.remove).toHaveBeenCalledExactlyOnceWith({ inbox, id: 'one' });
  ui.failed = true;
  view.rerender(<NotificationsPage />);
  fireEvent.click(screen.getByText('Retry'));
  expect(ui.retry).toHaveBeenCalledOnce();
  ui.pending = true;
  view.rerender(<NotificationsPage />);
  expect(screen.queryByText('Latest notice')).toBeNull();
});
it('clears the bell on login change and suppresses cached badges, text and writes', () => {
  const bell = () => (
    <NotificationBell notificationsHref="/dashboard/notifications" />
  );
  const view = render(bell());
  fireEvent.click(screen.getByTitle('Notifications'));
  expect(screen.getByText('Latest notice')).toBeTruthy();
  expect(screen.getByText('gestern')).toBeTruthy();
  fireEvent.click(screen.getByText('Mark all read'));
  expect(ui.all).toHaveBeenCalledExactlyOnceWith({
    inbox: { owner: 'owner', browserId: 'active' },
  });
  ui.browser = 'second';
  view.rerender(bell());
  expect(screen.queryByText('Latest notice')).toBeNull();
  ui.cached = true;
  fireEvent.click(screen.getByTitle('Notifications'));
  expect(screen.queryByText('5')).toBeNull();
  expect(screen.queryByText('Latest notice')).toBeNull();
  ui.cached = false;
  ui.stale = true;
  view.rerender(bell());
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.queryByText('Mark all read')).toBeNull();
  expect(screen.queryByText('Latest notice')).toBeNull();
});

it('renders no server inbox from an already resolved browser cache', () => {
  expect(renderToString(<NotificationsPage />)).toBe('');
  expect(
    renderToString(
      <NotificationBell notificationsHref="/dashboard/notifications" />
    )
  ).toBe('');
  expect(ui.calls).not.toHaveBeenCalled();
});
