// @vitest-environment jsdom
import { useSupportUnread } from '../../components/useSupportUnread';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import Inbox from '@/app/(public)/account/support/page';

const m = vi.hoisted(() => ({
  clear: vi.fn(),
  count: vi.fn(),
  invalidate: vi.fn(),
  mutationError: null as Error | null,
  status: true,
  placeholder: false,
  owner: 'customer',
  banned: false,
  impersonatedBy: null as string | null,
  links: [] as string[],
  total: 1,
  list: vi.fn(),
  onEvent: undefined as undefined | ((event: unknown) => void),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ getAll: () => m.links }),
}));
vi.mock('@/components/Link', () => ({ Link: 'a' }));
vi.mock('@/config/routes', () => ({
  accountRoutes: {
    supportNew: '/new',
    supportDetail: (id: string) => '/support/' + id,
  },
}));
vi.mock('@/lib/translations', () => ({
  dataTranslations: () => (s: string) => s,
  useBlankTranslations: () => (s: string) => s,
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: m.owner
      ? {
          user: { id: m.owner, banned: m.banned },
          session: {
            id: 'browser',
            userId: m.owner,
            impersonatedBy: m.impersonatedBy,
            activeOrganizationId: 'org',
          },
        }
      : null,
  }),
}));
vi.mock('@/core/lib/realtime/ws-client', () => ({
  useWebSocket: vi.fn(),
  useChannel: (_: string, cb: (event: unknown) => void) => {
    m.onEvent = cb;
  },
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      support: {
        unreadCount: { invalidate: m.invalidate },
        list: { invalidate: vi.fn() },
      },
    }),
    support: {
      unreadCount: {
        useQuery: (input: unknown) => {
          m.count(input);
          return {
            isSuccess: m.status,
            isPlaceholderData: m.placeholder,
            data: 4,
          };
        },
      },
      markAllRead: {
        useMutation: () => ({ mutate: m.clear, error: m.mutationError }),
      },
      list: {
        useQuery: (input: { page: number }) => {
          m.list(input);
          return {
            isError: !m.status,
            isPlaceholderData: m.placeholder,
            data: {
              inbox: { total: 4, revision: 'observed' },
              totalPages: m.total,
              results:
                input.page > m.total
                  ? []
                  : [
                      {
                        id: 'one',
                        subject: 'Question',
                        status: 'open',
                        priority: 'normal',
                        createdAt: 0,
                        hasUnread: true,
                      },
                    ],
            },
          };
        },
      },
    },
  },
}));
function Badge() {
  const n = useSupportUnread();
  return <span>{n}</span>;
}
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  m.owner = 'customer';
  m.banned = false;
  m.impersonatedBy = null;
  m.placeholder = false;
  m.status = true;
  m.mutationError = null;
  m.links = [];
  m.total = 1;
});
it('marks only the displayed revision and hides cached results on a failed refetch', () => {
  const view = render(<Inbox />);
  expect(screen.getByText('Unread tickets (4)')).toBeTruthy();
  expect(screen.getByText('Unread')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Mark all as read' }));
  expect(m.clear).toHaveBeenCalledWith({ revision: 'observed' });
  m.status = false;
  view.rerender(<Inbox />);
  expect(screen.queryByText('Question')).toBeNull();
  expect(screen.queryByText('Mark all as read')).toBeNull();
});
it('keys the count by session owner and org, refreshes on a support hint and clears on logout or errors', () => {
  const view = render(<Badge />);
  expect(screen.getByText('4')).toBeTruthy();
  expect(m.count).toHaveBeenCalledWith({
    owner: 'customer',
    organization: 'org',
  });
  m.onEvent?.({ actionUrl: '/other' });
  expect(m.invalidate).not.toHaveBeenCalled();
  m.onEvent?.({ actionUrl: '/account/support/ticket', total: 999 });
  expect(m.invalidate).toHaveBeenCalledWith({
    owner: 'customer',
    organization: 'org',
  });
  m.status = false;
  view.rerender(<Badge />);
  expect(screen.getByText('0')).toBeTruthy();
  m.placeholder = false;
  m.status = true;
  m.mutationError = null;
  m.links = [];
  m.total = 1;
  m.owner = '';
  view.rerender(<Badge />);
  expect(screen.getByText('0')).toBeTruthy();
});

it('keys the ticket list to its viewer and recovers when the last filtered page disappears', () => {
  m.total = 2;
  const view = render(<Inbox />);
  fireEvent.click(screen.getByText('Next'));
  expect(m.list).toHaveBeenLastCalledWith(
    expect.objectContaining({
      page: 2,
      viewer: { owner: 'customer', organization: 'org' },
    })
  );
  m.total = 1;
  view.rerender(<Inbox />);
  expect(screen.queryByText('Create your first ticket')).toBeNull();
  fireEvent.click(screen.getByText('Previous'));
  expect(screen.getByText('Question')).toBeTruthy();
  m.owner = '';
  view.rerender(<Inbox />);
  expect(screen.queryByText('Question')).toBeNull();
});
it('only offers a single well formed locator, and never opens a conversation on navigation', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const listener = vi.fn();
  window.addEventListener('indigo:open-support-chat', listener);
  try {
    m.links = [id, id];
    const view = render(<Inbox />);
    expect(screen.queryByText('Open chat')).toBeNull();
    m.links = ['not-a-chat'];
    view.rerender(<Inbox />);
    expect(screen.queryByText('Open chat')).toBeNull();
    m.links = [id];
    view.rerender(<Inbox />);
    expect(listener).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Open chat'));
    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0]?.[0].detail).toBe(id);
    expect(screen.getByText('Chat unavailable')).toBeTruthy();
  } finally {
    window.removeEventListener('indigo:open-support-chat', listener);
  }
});

it('reports an uncertain read update without rendering the service error', () => {
  m.mutationError = new Error('private service response');
  render(<Inbox />);
  expect(screen.getByRole('alert').textContent).toContain(
    'Check for newer replies'
  );
  expect(document.body.textContent).not.toContain('private service response');
});

it('hides placeholder badge and tickets until the inbox is authoritative', () => {
  m.placeholder = true;
  const page = (
    <>
      <Inbox />
      <Badge />
    </>
  );
  const view = render(page);
  expect(screen.getByText('0')).toBeTruthy();
  expect(screen.queryByText('Question')).toBeNull();
  expect(screen.queryByText('Mark all as read')).toBeNull();
  m.placeholder = false;
  view.rerender(
    <>
      <Inbox />
      <Badge />
    </>
  );
  expect(screen.getByText('Mark all as read')).toBeTruthy();
});

it('permits only the own-ticket inbox during suspension and does not open chat', () => {
  m.banned = true;
  m.links = ['invalid'];
  const view = render(
    <>
      <Inbox />
      <Badge />
    </>
  );
  expect(screen.getByText('Question')).toBeTruthy();
  expect(screen.queryByText('Support Chat')).toBeNull();
  expect(m.count).toHaveBeenCalledWith({ owner: '', organization: null });
  m.impersonatedBy = 'operator';
  view.rerender(<Inbox />);
  expect(screen.queryByText('Question')).toBeNull();
});
