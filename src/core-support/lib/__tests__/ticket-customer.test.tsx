// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import Customer from '@/app/(public)/account/support/[id]/page';

const m = vi.hoisted(() => ({
  id: 'ticket',
  owner: 'customer',
  banned: false,
  impersonatedBy: null as string | null,
  org: 'org',
  browser: 'browser',
  last: 'last',
  mutationError: null as Error | null,
  delivered: false,
  denied: false,
  placeholder: false,
  wrongTicket: false,
  lookup: vi.fn(),
  retry: vi.fn(),
  read: vi.fn(),
  status: 'open',
  pending: false,
  ack: vi.fn(),
  reply: vi.fn(),
  close: vi.fn(),
  rate: vi.fn(),
  file: undefined as string | undefined,
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: m.owner
      ? {
          user: { id: m.owner, banned: m.banned },
          session: {
            id: m.browser,
            userId: m.owner,
            impersonatedBy: m.impersonatedBy,
            activeOrganizationId: m.org,
          },
        }
      : null,
  }),
}));
vi.mock('next/navigation', () => ({ useParams: () => ({ id: m.id }) }));
vi.mock('@/components/Link', () => ({ Link: 'a' }));
vi.mock('@/config/routes', () => ({
  accountRoutes: { support: '/support', supportNew: '/new' },
}));
vi.mock('@/lib/translations', () => ({
  dataTranslations: () => (s: string) => s,
  useBlankTranslations: () => (s: string) => s,
}));
vi.mock('@/core/lib/realtime/ws-client', () => ({ useChannel: vi.fn() }));
vi.mock('@/core-support/components/SupportFile', () => ({
  SupportDownload: () => null,
  useSupportFile: () => ({ id: m.file, field: () => null, drop: () => ({}) }),
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({ support: { get: { invalidate: vi.fn() } } }),
    support: {
      markRead: { useMutation: () => ({ mutate: m.ack }) },
      adminMarkRead: { useMutation: () => ({ mutate: vi.fn() }) },
      get: {
        useInfiniteQuery: (input: unknown) => {
          m.read(input);
          return {
            isPlaceholderData: m.placeholder,
            data: {
              pages: [
                {
                  id: m.wrongTicket ? 'other' : m.id,
                  browserKey: m.browser,
                  replyScope: JSON.stringify([m.owner, m.org, m.browser, m.id]),
                  unreadMessage: m.pending ? 'last' : null,
                  createdAt: 0,
                  subject: 'Question',
                  status: m.status,
                  priority: 'normal',
                  satisfaction: null,
                  messages: [
                    { id: m.last, body: 'reply', createdAt: 1, isStaff: true },
                  ],
                },
              ],
            },
          };
        },
      },
      replyStatus: {
        useQuery: (input: unknown) => {
          m.lookup(input);
          return {
            isError: m.denied,
            data: { delivered: m.delivered },
            refetch: m.retry,
          };
        },
      },
      close: {
        useMutation: () => ({ mutate: m.close, error: m.mutationError }),
      },
      reply: {
        useMutation: () => ({ mutate: m.reply, error: m.mutationError }),
      },
      provideFeedback: {
        useMutation: () => ({ mutate: m.rate, error: m.mutationError }),
      },
    },
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  m.delivered = false;
  m.mutationError = null;
  m.placeholder = false;
  m.wrongTicket = false;
  m.denied = false;
  m.id = 'ticket';
  m.org = 'org';
  m.browser = 'browser';
  m.last = 'last';
  m.owner = 'customer';
  m.banned = false;
  m.impersonatedBy = null;
  m.status = 'open';
  m.file = undefined;
  m.pending = false;
});
afterEach(cleanup);

it.each(['resolved', 'closed'])(
  'only offers feedback for %s tickets',
  (status) => {
    m.status = status;
    render(<Customer />);
    expect(screen.queryByRole('button', { name: 'Send Reply' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close Ticket' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Satisfied/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit feedback' }));
    expect(m.rate).toHaveBeenCalledWith({
      browserKey: m.browser,
      ticketId: 'ticket',
      seen: { status, latest: 'last' },
      satisfaction: 'positive',
      comment: undefined,
    });
  }
);

it('binds close to the observed thread and protects pending files and text', () => {
  const view = render(<Customer />);
  const close = screen.getByRole('button', { name: 'Close Ticket' });
  fireEvent.click(close);
  expect(m.close).toHaveBeenCalledWith({
    browserKey: m.browser,
    ticketId: 'ticket',
    seen: { status: 'open', latest: 'last' },
  });
  m.file = 'attachment';
  view.rerender(<Customer />);
  expect(close.hasAttribute('disabled')).toBe(true);
  m.file = undefined;
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'My draft' },
  });
  expect(close.hasAttribute('disabled')).toBe(true);
  const send = screen.getByRole('button', { name: 'Send Reply' });
  fireEvent.click(send);
  m.last = 'newer';
  view.rerender(<Customer />);
  fireEvent.click(send);
  expect(m.reply).toHaveBeenCalledTimes(2);
  expect(m.reply.mock.calls[0]?.[0]).toMatchObject({
    body: 'My draft',
    seen: { status: 'open', latest: 'last' },
    requestId: expect.any(String),
  });
  expect(m.reply.mock.calls[1]).toEqual(m.reply.mock.calls[0]);
  m.status = 'resolved';
  view.rerender(<Customer />);
  const draft = screen.getByLabelText('Unsent reply') as HTMLTextAreaElement;
  expect(draft.readOnly).toBe(true);
  expect(draft.value).toBe('My draft');
  m.id = 'other';
  m.status = 'open';
  view.rerender(<Customer />);
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
});

it('waits for the newest message in a visible tab and disconnects on navigation', () => {
  let intersect: ((rows: { isIntersecting: boolean }[]) => void) | undefined;
  const stop = vi.fn();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(fn: typeof intersect) {
        intersect = fn;
      }
      observe() {}
      disconnect = stop;
    }
  );
  const visibility = vi
    .spyOn(document, 'visibilityState', 'get')
    .mockReturnValue('hidden');
  try {
    m.pending = true;
    const view = render(<Customer />);
    intersect?.([{ isIntersecting: true }]);
    expect(m.ack).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    intersect?.([{ isIntersecting: true }]);
    expect(m.ack).toHaveBeenCalledExactlyOnceWith({
      ticketId: m.id,
      messageId: 'last',
    });
    view.unmount();
    expect(stop).toHaveBeenCalled();
  } finally {
    visibility.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('isolates cached history and clears an unsent reply on an organization or account switch', () => {
  const view = render(<Customer />);
  for (const key of ['org', 'owner', 'browser'] as const) {
    const previous = m.read.mock.calls.at(-1)?.[0].refresh;
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'Private' },
    });
    m[key] = 'changed';
    view.rerender(<Customer />);
    expect(screen.queryByDisplayValue('Private')).toBeNull();
    expect(m.read.mock.calls.at(-1)?.[0].refresh).not.toBe(previous);
    expect(m.read).toHaveBeenLastCalledWith({
      refresh: expect.any(String),
      id: m.id,
      viewer: { owner: m.owner, organization: m.org },
    });
  }
  m.owner = '';
  view.rerender(<Customer />);
  expect(screen.queryByText('Question')).toBeNull();
});

it('after a lost response checks one browser and ticket, never resends, and requires a successful check to dismiss', () => {
  const first = render(<Customer />);
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'Do not persist this draft' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Send Reply' }));
  const { requestId } = m.reply.mock.calls[0]?.[0];
  expect(sessionStorage.length).toBe(1);
  expect(sessionStorage.getItem(sessionStorage.key(0) ?? '')).toBe(requestId);
  first.unmount();
  for (const key of ['browser', 'owner', 'org', 'id'] as const) {
    const before = m[key];
    m[key] = 'new';
    const other = render(<Customer />);
    expect(screen.getByRole('textbox')).toBeTruthy();
    expect(m.lookup).not.toHaveBeenCalled();
    other.unmount();
    m[key] = before;
  }
  m.denied = true;
  m.delivered = true;
  const restored = render(<Customer />);
  expect(m.lookup).toHaveBeenCalledWith({
    browserKey: 'browser',
    ticketId: 'ticket',
    requestId,
    refresh: expect.any(String),
  });
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText('Continue')).toBeNull();
  expect(screen.queryByText('Your reply was sent.')).toBeNull();
  fireEvent.click(screen.getByText('Retry'));
  expect(m.retry).toHaveBeenCalledOnce();
  m.placeholder = false;
  m.wrongTicket = false;
  m.denied = false;
  m.delivered = false;
  restored.rerender(<Customer />);
  expect(screen.getByText(/may still arrive/)).toBeTruthy();
  expect(
    screen
      .getByRole('button', { name: 'Close Ticket' })
      .hasAttribute('disabled')
  ).toBe(true);
  m.delivered = true;
  restored.rerender(<Customer />);
  expect(screen.getByText('Your reply was sent.')).toBeTruthy();
  fireEvent.click(screen.getByText('Continue'));
  expect(sessionStorage.length).toBe(0);
  expect(screen.queryByDisplayValue('Do not persist this draft')).toBeNull();
  expect(m.reply).toHaveBeenCalledOnce();
  expect(m.close).not.toHaveBeenCalled();
});

it.each(['open', 'resolved'])(
  'keeps raw mutation failures out of %s ticket views',
  (status) => {
    m.status = status;
    m.mutationError = new Error('private service response');
    render(<Customer />);
    expect(document.body.textContent).not.toContain('private service response');
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
    if (status === 'open')
      expect(screen.getByText('Could not confirm your reply.')).toBeTruthy();
  }
);

it.each(['wrongTicket', 'placeholder'] as const)(
  'does not expose or act on %s history',
  (flag) => {
    m[flag] = true;
    const view = render(<Customer />);
    expect(screen.queryByText('reply')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close Ticket' })).toBeNull();
    m[flag] = false;
    view.rerender(<Customer />);
    expect(screen.getByText('reply')).toBeTruthy();
  }
);

it('retains the owner reply path for appeals but hides protected feedback and refuses impersonation', () => {
  m.banned = true;
  const view = render(<Customer />);
  fireEvent.change(screen.getByLabelText('Type your reply...'), {
    target: { value: 'Appeal evidence' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Send Reply' }));
  expect(m.reply).toHaveBeenCalledWith(
    expect.objectContaining({
      ticketId: m.id,
      body: 'Appeal evidence',
      browserKey: m.browser,
    })
  );
  m.status = 'closed';
  view.rerender(<Customer />);
  expect(screen.queryByRole('button', { name: /Satisfied/ })).toBeNull();
  expect(screen.getByText('reply')).toBeTruthy();
  m.impersonatedBy = 'operator';
  view.rerender(<Customer />);
  expect(screen.queryByText('reply')).toBeNull();
});

it('explains a reply cap without exposing the internal reason or suggesting immediate retry', () => {
  m.mutationError = Object.assign(new Error('Internal reply counter'), {
    data: { code: 'TOO_MANY_REQUESTS' },
  });
  render(<Customer />);
  expect(
    screen.getByText(
      'Reply limit reached. Wait for a support response or try again later.'
    )
  ).toBeTruthy();
  expect(document.body.textContent).not.toContain('Internal reply counter');
  expect(screen.queryByText('Could not confirm your reply.')).toBeNull();
});
