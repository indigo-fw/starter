import AdminSupportPage from '../../../page';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const staff = vi.hoisted(() => ({ id: 's1', pending: false }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: { user: { id: 'agent' }, session: { id: staff.id } },
    isPending: staff.pending,
  }),
}));
const ui = vi.hoisted(() => ({
  chats: vi.fn(),
  tickets: vi.fn(),
  stats: vi.fn(),
  refresh: vi.fn(),
  refreshStats: vi.fn(),
}));
vi.mock('@/core/hooks', () => ({ useConfirm: () => vi.fn() }));
vi.mock('@/core-support/components/TicketSearch', () => ({
  TicketSearch: () => null,
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (key: string) => key,
}));
vi.mock('@/config/routes', () => ({
  adminPanel: {
    settings: '/settings',
    settingsSupport: '/support',
    settingsSupportDetail: (id: string) => '/support/' + id,
  },
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({}),
    support: {
      getStats: { useQuery: () => ({}) },
      adminList: { useQuery: ui.tickets },
      waitingTickets: { useQuery: () => ({}) },
      closeWaiting: { useMutation: () => ({}) },
      setFollowUp: { useMutation: () => ({}) },
      adminMarkAllRead: { useMutation: () => ({}) },
    },
    supportChat: {
      getStats: { useQuery: ui.stats },
      adminList: { useQuery: ui.chats },
    },
  },
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const openChats = () =>
  fireEvent.click(screen.getByRole('tab', { name: 'Live Chats' }));
const click = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }));

it.each(['chats', 'tickets'] as const)(
  'returns from a vanished last %s page to the closest surviving page',
  (tab) => {
    ui.tickets.mockReturnValue({});
    ui.stats.mockReturnValue({});
    let totalPages = 3;
    ui[tab].mockImplementation(({ page }: { page: number }) => ({
      data: {
        totalPages,
        results:
          page > totalPages
            ? []
            : [
                {
                  id: 'abc',
                  status: tab === 'chats' ? 'closed' : 'open',
                  subject: 'subject',
                  userName: 'member',
                  priority: 'normal',
                  createdAt: new Date(),
                  updatedAt: new Date(),
                },
              ],
      },
    }));
    const view = render(<AdminSupportPage />);
    if (tab === 'chats') {
      openChats();
      fireEvent.change(screen.getByRole('combobox', { name: 'Chat status' }), {
        target: { value: 'closed' },
      });
    }
    click('Next');
    click('Next');
    totalPages = 2;
    view.rerender(<AdminSupportPage />);
    expect(screen.queryByText('Page 3 / 2')).toBeNull();
    click('Previous');
    expect(screen.getByText('Page 2 / 2')).toBeTruthy();
    totalPages = 0;
    view.rerender(<AdminSupportPage />);
    click('Previous');
    expect(ui[tab].mock.calls.at(-1)?.[0]).toMatchObject({
      page: 1,
      ...(tab === 'chats' ? { status: 'closed' } : {}),
    });
    expect(screen.queryByRole('button', { name: 'Previous' })).toBeNull();
    expect(screen.queryByText('No active chats.')).toBeNull();
  }
);
it.each(['stats', 'list'])(
  'hides cached rows on a %s error and retries both reads',
  (failure) => {
    ui.tickets.mockReturnValue({});
    ui.stats.mockReturnValue({
      isError: failure === 'stats',
      data: { closed: 42 },
      refetch: ui.refreshStats,
    });
    ui.chats.mockReturnValue({
      isError: failure === 'list',
      data: {
        results: [{ id: 'secret', userName: 'cached user' }],
        totalPages: 3,
      },
      refetch: ui.refresh,
    });
    render(<AdminSupportPage />);
    openChats();
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByText('cached user')).toBeNull();
    expect(screen.queryByText('42')).toBeNull();
    expect(screen.queryByText('Next')).toBeNull();
    click('Retry');
    expect(ui.refreshStats).toHaveBeenCalledOnce();
    expect(ui.refresh).toHaveBeenCalledOnce();
  }
);

it('unmounts both staff queues and changes query keys on login refresh', () => {
  ui.tickets.mockReturnValue({});
  ui.stats.mockReturnValue({});
  ui.chats.mockReturnValue({});
  const page = render(<AdminSupportPage />);
  const first = ui.tickets.mock.calls.at(-1)?.[0].refresh;
  openChats();
  const live = ui.chats.mock.calls.at(-1)?.[0].refresh;
  staff.pending = true;
  page.rerender(<AdminSupportPage />);
  expect(screen.queryByRole('tab')).toBeNull();
  staff.pending = false;
  staff.id = 's2';
  page.rerender(<AdminSupportPage />);
  expect(ui.tickets.mock.calls.at(-1)?.[0].refresh).not.toBe(first);
  openChats();
  expect(ui.chats.mock.calls.at(-1)?.[0].refresh).not.toBe(live);
});
