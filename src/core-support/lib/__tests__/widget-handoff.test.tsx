import { SupportChatWidget } from '../../components/SupportChatWidget';
import { supportChatConfig } from '../../config';
import { requestSupportChat } from '../../lib/open-chat';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  options: vi.fn(),
  start: vi.fn(),
  storage: vi.fn<() => string | null>(() => 'visitor'),
  read: vi.fn(),
  close: vi.fn(),
  send: vi.fn(),
  escalate: vi.fn(),
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    supportChat: {
      refreshSession: {
        useMutation: (options: unknown) => {
          actions.options('read', options);
          return { mutateAsync: actions.read };
        },
      },
      startSession: {
        useMutation: (options: unknown) => {
          actions.options('start', options);
          return { mutateAsync: actions.start };
        },
      },
      sendMessage: {
        useMutation: (options: unknown) => {
          actions.options('send', options);
          return { mutateAsync: actions.send };
        },
      },
      close: {
        useMutation: (options: unknown) => {
          actions.options('close', options);
          return { mutateAsync: actions.close };
        },
      },
      escalate: {
        useMutation: (options: unknown) => {
          actions.options('escalate', options);
          return { mutateAsync: actions.escalate };
        },
      },
    },
  },
}));
vi.mock('@/core/lib/realtime/ws-client', () => ({ useChannel: vi.fn() }));
vi.mock('@/core/lib/storage/local-storage', () => ({
  getLocalStorageItem: actions.storage,
  setLocalStorageItem: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const fresh = { id: 'next', status: 'ai_active', resumed: false, messages: [] };
function open() {
  render(<SupportChatWidget __={(value) => value} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open chat' }));
}
it('offers a separate conversation after ticket handoff and retains the link on a failed restart', async () => {
  actions.start
    .mockResolvedValueOnce({
      id: 'one',
      status: 'escalated',
      ticketId: 'ticket-one',
      resumed: true,
      messages: [
        {
          id: 'one',
          role: 'user',
          body: 'Prior discussion',
          createdAt: new Date(),
        },
      ],
    })
    .mockResolvedValueOnce(fresh);
  actions.close
    .mockRejectedValueOnce(Error('Offline'))
    .mockResolvedValueOnce({});
  open();
  await screen.findByText('Prior discussion');
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Start New Chat' }));
  await screen.findByRole('alert');
  expect(
    screen.getByRole('link', { name: 'View Ticket' }).getAttribute('href')
  ).toBe('/account/support/ticket-one');
  expect(actions.start).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Start New Chat' }));
  const field = await screen.findByRole('textbox');
  expect(screen.queryByText('Prior discussion')).toBeNull();
  expect(screen.queryByRole('link', { name: 'View Ticket' })).toBeNull();
  expect(actions.close).toHaveBeenCalledWith({
    sessionId: 'one',
    visitorId: 'visitor',
  });
  fireEvent.change(field, { target: { value: 'Different question' } });
  actions.send.mockResolvedValue({ userMessageId: 'reply' });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  expect(actions.send).toHaveBeenCalledWith({
    sessionId: 'next',
    visitorId: 'visitor',
    body: 'Different question',
    requestId: expect.any(String),
  });
  await screen.findByText('Different question');
});
it('shows a retry after a failed open instead of accepting unsendable input', async () => {
  actions.start
    .mockRejectedValueOnce(Error('Offline'))
    .mockResolvedValueOnce(fresh);
  open();
  await screen.findByRole('alert');
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('textbox')).toBeTruthy();
});

it('keeps closed support controls out of the tab order and restores focus without dropping a draft', async () => {
  actions.start.mockResolvedValueOnce(fresh);
  render(<SupportChatWidget __={(value) => value} />);
  const button = screen.getByRole('button', { name: 'Open chat' });
  const panel = document.getElementById(
    button.getAttribute('aria-controls') ?? ''
  );
  expect(button.hasAttribute('data-floating-support')).toBe(true);
  expect(panel?.hasAttribute('data-floating-support')).toBe(true);
  expect(panel?.hasAttribute('inert')).toBe(true);
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(button);
  const field = await screen.findByRole('textbox');
  expect(panel?.hasAttribute('inert')).toBe(false);
  fireEvent.change(field, { target: { value: 'Unsent draft' } });
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(button);
  expect(panel?.hasAttribute('inert')).toBe(true);
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(button);
  expect(screen.getByDisplayValue('Unsent draft')).toBe(field);
  expect(actions.start).toHaveBeenCalledOnce();
});

it('offers a human ticket over HTTP without a socket message or invented reply', async () => {
  actions.start.mockResolvedValueOnce(fresh);
  actions.send.mockResolvedValueOnce({
    userMessageId: 'saved',
    status: 'escalated',
  });
  open();
  const field = await screen.findByRole('textbox');
  fireEvent.change(field, { target: { value: 'Help with my account' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  await screen.findByRole('button', { name: 'Create Support Ticket' });
  expect(screen.getByText('Help with my account')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'View Ticket' })).toBeNull();
  expect(field.hasAttribute('disabled')).toBe(false);
});

it('retries email handoff without pretending there is a ticket or losing the address', async () => {
  actions.start.mockResolvedValueOnce({
    ...fresh,
    visitor: true,
    status: 'escalated',
  });
  actions.escalate
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce({ emailCaptured: true, ticketId: null });
  open();
  fireEvent.click(
    await screen.findByRole('button', { name: 'Request an email reply' })
  );
  expect(actions.escalate).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Follow-up email'), {
    target: { value: 'visitor@example.test' },
  });
  const send = screen.getByRole('button', { name: 'Connect with support' });
  fireEvent.click(send);
  await screen.findByRole('alert');
  expect(screen.getByDisplayValue('visitor@example.test')).toBeTruthy();
  fireEvent.click(send);
  await screen.findByText('Your request for an email reply was saved.');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText('View Ticket')).toBeNull();
});

it('explains why a long chat cannot be attached without pretending it succeeded', async () => {
  actions.start.mockResolvedValueOnce({ ...fresh, status: 'escalated' });
  actions.escalate.mockRejectedValueOnce({
    data: { code: 'PAYLOAD_TOO_LARGE' },
  });
  open();
  fireEvent.click(
    await screen.findByRole('button', { name: 'Create Support Ticket' })
  );
  await screen.findByText(
    'This chat is too long to attach. Open a separate support ticket.'
  );
  expect(screen.queryByRole('link', { name: 'View Ticket' })).toBeNull();
});

it('fetches private replies on focus without a socket and clears the view after ownership loss', async () => {
  actions.start.mockResolvedValueOnce(fresh);
  actions.read
    .mockResolvedValueOnce({
      ...fresh,
      status: 'agent_active',
      messages: [
        {
          id: 'm',
          body: 'Private reply',
          role: 'agent',
          createdAt: new Date(),
        },
      ],
    })
    .mockRejectedValueOnce({ data: { code: 'NOT_FOUND' } });
  open();
  const field = await screen.findByRole('textbox');
  fireEvent.change(field, { target: { value: 'My draft' } });
  fireEvent.focus(window);
  await screen.findByText('Private reply', { exact: false });
  expect(screen.getByDisplayValue('My draft')).toBeTruthy();
  expect(actions.read).toHaveBeenCalledWith({
    sessionId: 'next',
    visitorId: 'visitor',
  });
  fireEvent.focus(window);
  await screen.findByRole('alert');
  expect(screen.queryByText('Private reply', { exact: false })).toBeNull();
  expect(screen.queryByDisplayValue('My draft')).toBeNull();
});

it('translates configured widget defaults but leaves project greetings and placeholders literal', async () => {
  actions.start.mockResolvedValue(fresh);
  const translate = (key: string) =>
    key === 'Hi! How can I help you today?'
      ? 'Hallo!'
      : key === 'Type your message...'
        ? 'Nachricht eingeben...'
        : key;
  const view = render(
    <SupportChatWidget
      __={translate}
      welcomeMessage={supportChatConfig.welcomeMessage}
      placeholder={supportChatConfig.placeholder}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Open chat' }));
  await screen.findByRole('textbox');
  expect(screen.getByText('Hallo!')).toBeTruthy();
  expect(screen.getByPlaceholderText('Nachricht eingeben...')).toBeTruthy();
  view.rerender(
    <SupportChatWidget
      __={translate}
      welcomeMessage="Custom {hello}"
      placeholder="Custom input"
    />
  );
  expect(screen.getByText('Custom {hello}')).toBeTruthy();
  expect(screen.getByPlaceholderText('Custom input')).toBeTruthy();
});

it('navigates private history through POST and keeps a draft only for the latest page', async () => {
  const page = (id: string, hasEarlier: boolean) => ({
    ...fresh,
    hasEarlier,
    messages: [{ id, role: 'user', body: id, createdAt: new Date() }],
  });
  actions.start.mockResolvedValue(page('current', true));
  actions.read
    .mockResolvedValueOnce(page('middle', true))
    .mockResolvedValueOnce(page('first', false))
    .mockResolvedValueOnce(page('middle', true))
    .mockResolvedValueOnce(page('latest', true));
  open();
  fireEvent.change(await screen.findByRole('textbox'), {
    target: { value: 'My draft' },
  });
  fireEvent.click(screen.getByText('Older messages'));
  await screen.findByText('middle');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText('Talk to a human')).toBeNull();
  expect(actions.read).toHaveBeenLastCalledWith({
    sessionId: 'next',
    visitorId: 'visitor',
    before: 'current',
  });
  fireEvent.click(screen.getByText('Older messages'));
  await screen.findByText('first');
  expect(screen.queryByText('Older messages')).toBeNull();
  fireEvent.click(screen.getByText('Newer messages'));
  await screen.findByText('middle');
  fireEvent.click(screen.getByText('Latest messages'));
  await screen.findByText('latest');
  expect(screen.getByDisplayValue('My draft')).toBeTruthy();
  expect(actions.read).toHaveBeenLastCalledWith({
    sessionId: 'next',
    visitorId: 'visitor',
  });
  expect(actions.send).not.toHaveBeenCalled();
});

it('preserves the current page on a failed history read and clears private history on denial', async () => {
  actions.start.mockResolvedValue({
    ...fresh,
    hasEarlier: true,
    messages: [
      { id: 'one', role: 'user', body: 'private', createdAt: new Date() },
    ],
  });
  actions.read
    .mockRejectedValueOnce(Error('offline'))
    .mockRejectedValueOnce({ data: { code: 'NOT_FOUND' } });
  open();
  fireEvent.click(await screen.findByText('Older messages'));
  await screen.findByRole('alert');
  expect(screen.getByText('private')).toBeTruthy();
  fireEvent.click(screen.getByText('Older messages'));
  await screen.findByText('Try again');
  expect(screen.queryByText('private')).toBeNull();
  expect(screen.queryByText('Older messages')).toBeNull();
});

it('ignores a stale live refresh and rechecks access after a focus change while paging', async () => {
  const page = (id: string) => ({
    ...fresh,
    hasEarlier: true,
    messages: [{ id, role: 'user', body: id, createdAt: new Date() }],
  });
  const pending = Promise.withResolvers<ReturnType<typeof page>>();
  const stale = Promise.withResolvers<ReturnType<typeof page>>();
  actions.start.mockResolvedValue(page('current'));
  actions.read
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(pending.promise)
    .mockRejectedValueOnce({ data: { code: 'FORBIDDEN' } });
  await openAndSubscribe();
  await screen.findByText('current');
  fireEvent.focus(window);
  expect(actions.read).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Older messages'));
  expect(actions.read).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ before: 'current' })
  );
  fireEvent.focus(window);
  await act(async () => pending.resolve(page('earlier')));
  await screen.findByText('Try again');
  await act(async () => stale.resolve(page('stale')));
  expect(actions.read).toHaveBeenCalledTimes(3);
  expect(screen.queryByText('earlier')).toBeNull();
  expect(screen.queryByText('stale')).toBeNull();
});

it('reuses the same request for a lost chat response and rotates it on confirmed or edited messages', async () => {
  actions.start.mockResolvedValue({ ...fresh, status: 'agent_active' });
  actions.read.mockResolvedValue({ ...fresh, status: 'agent_active' });
  actions.send
    .mockRejectedValueOnce(Error('lost'))
    .mockResolvedValueOnce({ userMessageId: 'saved' })
    .mockRejectedValueOnce(Error('lost'))
    .mockResolvedValueOnce({ userMessageId: 'edited' });
  open();
  const field = await screen.findByRole('textbox');
  const submit = () =>
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  const edit = (value: string) =>
    fireEvent.change(field, { target: { value } });
  edit('Message');
  submit();
  await screen.findByDisplayValue('Message');
  submit();
  await waitFor(() => expect(actions.read).toHaveBeenCalledTimes(2));
  expect(actions.send.mock.calls[0]?.[0]).toEqual(
    actions.send.mock.calls[1]?.[0]
  );
  edit('Message');
  submit();
  await screen.findByDisplayValue('Message');
  edit('Changed');
  submit();
  await waitFor(() => expect(actions.read).toHaveBeenCalledTimes(4));
  const keys = actions.send.mock.calls.map(([r]) => r.requestId);
  expect(new Set(keys).size).toBe(3);
});

const linked = '00000000-0000-4000-8000-000000000001';
it('reads only the linked chat in the signed-in browser, including on retry and refresh', async () => {
  actions.read
    .mockRejectedValueOnce({ data: { code: 'NOT_FOUND' } })
    .mockResolvedValue({
      ...fresh,
      id: linked,
      status: 'closed',
      messages: [
        {
          body: 'Earlier answer',
          id: 'message',
          role: 'agent',
          createdAt: new Date(),
        },
      ],
    });
  render(<SupportChatWidget __={(value) => value} />);
  act(() => {
    expect(requestSupportChat(linked)).toBe(true);
  });
  const retry = await screen.findByText('Try again');
  // Flush the successful read and the focus subscription before simulating a returning tab.
  await act(async () => {
    fireEvent.click(retry);
  });
  await screen.findByText('Earlier answer');
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.focus(window);
  await waitFor(() => expect(actions.read).toHaveBeenCalledTimes(3));
  for (const [request] of actions.read.mock.calls)
    expect(request).toEqual({
      sessionId: linked,
      visitorId: 'visitor',
      memberOnly: true,
    });
  expect(actions.start).not.toHaveBeenCalled();
  expect(actions.close).not.toHaveBeenCalled();
});
it('retains a draft when a link targets a different conversation', async () => {
  actions.start.mockResolvedValue(fresh);
  open();
  fireEvent.change(await screen.findByRole('textbox'), {
    target: { value: 'Unsent' },
  });
  act(() => {
    expect(requestSupportChat(linked)).toBe(false);
  });
  expect(screen.getByDisplayValue('Unsent')).toBeTruthy();
  expect(actions.read).not.toHaveBeenCalled();
  expect(actions.close).not.toHaveBeenCalled();
});

it('retains the browser credential per mount if persistent storage is blocked', async () => {
  actions.storage.mockImplementation(() => null);
  actions.start.mockResolvedValue(fresh);
  actions.read.mockResolvedValue(fresh);
  open();
  await screen.findByRole('textbox');
  fireEvent.focus(window);
  await waitFor(() => expect(actions.read).toHaveBeenCalledOnce());
  const id = actions.start.mock.calls[0]?.[0].visitorId;
  expect(id).toBeTruthy();
  expect(actions.read.mock.calls[0]?.[0].visitorId).toBe(id);
  cleanup();
  open();
  await screen.findByRole('textbox');
  expect(actions.start.mock.calls[1]?.[0].visitorId).not.toBe(id);
});
it('does not silently reuse the original visitor credential after storage is cleared', async () => {
  actions.start.mockResolvedValue(fresh);
  actions.read.mockRejectedValue({ data: { code: 'NOT_FOUND' } });
  open();
  await screen.findByRole('textbox');
  actions.storage.mockImplementation(() => null);
  fireEvent.focus(window);
  await screen.findByText('Try again');
  expect(actions.read).not.toHaveBeenCalled();
});

async function openAndSubscribe() {
  render(<SupportChatWidget __={(value) => value} />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Open chat' }));
  });
}

const privatePage = {
  ...fresh,
  status: 'agent_active',
  hasEarlier: true,
  messages: [
    { id: 'current', role: 'agent', body: 'private', createdAt: new Date() },
  ],
};

it.each(['empty', 'failed'])(
  'rechecks the visible page after focus during a history request (%s)',
  async (mode) => {
    const paging = Promise.withResolvers<typeof privatePage>();
    actions.start.mockResolvedValue(privatePage);
    actions.read
      .mockReturnValueOnce(paging.promise)
      .mockRejectedValueOnce({ data: { code: 'FORBIDDEN' } });
    await openAndSubscribe();
    fireEvent.click(screen.getByText('Older messages'));
    fireEvent.focus(window);
    await act(async () => {
      if (mode === 'empty') paging.resolve({ ...privatePage, messages: [] });
      else paging.reject(new Error('offline'));
    });
    expect(actions.read).toHaveBeenCalledTimes(2);
    expect(actions.read.mock.calls[1]?.[0]).not.toHaveProperty('before');
    expect(screen.queryByText('private')).toBeNull();
    expect(screen.getByText('Try again')).toBeTruthy();
  }
);

it('does not let a stale request block the next access check on a new page', async () => {
  const stale = Promise.withResolvers<typeof privatePage>();
  actions.start.mockResolvedValue(privatePage);
  actions.read
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce({
      ...privatePage,
      messages: [{ ...privatePage.messages[0], id: 'older', body: 'older' }],
    })
    .mockRejectedValueOnce({ data: { code: 'UNAUTHORIZED' } });
  await openAndSubscribe();
  fireEvent.focus(window);
  await act(async () => {
    fireEvent.click(screen.getByText('Older messages'));
  });
  expect(screen.getByText('older')).toBeTruthy();
  await act(async () => {
    fireEvent.focus(window);
  });
  expect(actions.read).toHaveBeenCalledTimes(3);
  expect(actions.read.mock.calls[2]?.[0].before).toBe('current');
  await act(async () => stale.resolve(privatePage));
  expect(screen.queryByText('private')).toBeNull();
  expect(screen.queryByText('older')).toBeNull();
  expect(screen.getByText('Try again')).toBeTruthy();
});

it.each([
  ['send', 'NOT_FOUND'],
  ['escalate', 'NOT_FOUND'],
  ['send', 'PRECONDITION_FAILED'],
  ['escalate', 'PRECONDITION_FAILED'],
] as const)(
  'clears private text immediately on denied %s (%s) even with the read endpoint offline',
  async (action, code) => {
    actions.start.mockResolvedValue({
      ...privatePage,
      status: action === 'send' ? 'agent_active' : 'escalated',
    });
    actions[action].mockRejectedValue({ data: { code } });
    actions.read.mockRejectedValue(new Error('offline'));
    await openAndSubscribe();
    if (action === 'send')
      fireEvent.change(screen.getByRole('textbox'), {
        target: { value: 'my draft' },
      });
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', {
          name: action === 'send' ? 'Send message' : 'Create Support Ticket',
        })
      );
    });
    expect(actions[action]).toHaveBeenCalledOnce();
    expect(screen.queryByText('private')).toBeNull();
    expect(screen.queryByDisplayValue('my draft')).toBeNull();
    expect(screen.getByText('Try again')).toBeTruthy();
  }
);

it('rechecks access when the window regains focus during a ticket request', async () => {
  const ticket = Promise.withResolvers<{ ticketId: string }>();
  actions.start.mockResolvedValue({ ...privatePage, status: 'escalated' });
  actions.escalate.mockReturnValueOnce(ticket.promise);
  actions.read.mockRejectedValueOnce({ data: { code: 'FORBIDDEN' } });
  await openAndSubscribe();
  fireEvent.click(
    screen.getByRole('button', { name: 'Create Support Ticket' })
  );
  fireEvent.focus(window);
  expect(actions.read).not.toHaveBeenCalled();
  await act(async () => ticket.resolve({ ticketId: 'one' }));
  expect(actions.read).toHaveBeenCalledOnce();
  expect(screen.queryByText('private')).toBeNull();
  expect(screen.queryByText('View Ticket')).toBeNull();
  expect(screen.getByText('Try again')).toBeTruthy();
});

it('rejects a response for a different support conversation', async () => {
  actions.start.mockResolvedValue(privatePage);
  actions.read.mockResolvedValue({ ...privatePage, id: 'different' });
  await openAndSubscribe();
  await act(async () => {
    fireEvent.focus(window);
  });
  expect(screen.queryByText('private')).toBeNull();
  expect(screen.getByText('Try again')).toBeTruthy();
});

it('does not open a replacement conversation after the initiating browser view is gone', async () => {
  actions.start.mockResolvedValueOnce({
    ...fresh,
    id: 'one',
    status: 'escalated',
    ticketId: 'ticket-one',
    resumed: true,
  });
  const deferred = Promise.withResolvers<void>();
  actions.close.mockReturnValueOnce(deferred.promise);
  open();
  fireEvent.click(
    await screen.findByRole('button', { name: 'Start New Chat' })
  );
  expect(actions.close).toHaveBeenCalledOnce();
  cleanup();
  await act(async () => {
    deferred.resolve();
    await deferred.promise;
  });
  expect(actions.start).toHaveBeenCalledOnce();
});
it('does not queue offline support requests or automatically retry them', () => {
  render(<SupportChatWidget __={(value) => value} />);
  for (const name of ['read', 'start', 'send', 'close', 'escalate']) {
    expect(actions.options).toHaveBeenCalledWith(
      name,
      expect.objectContaining({
        networkMode: 'always',
        retry: false,
        gcTime: 0,
      })
    );
  }
});

function changeVisitor(
  next: string | null,
  key: string | null = 'indigo-visitor-id'
) {
  actions.storage.mockReturnValue(next);
  act(() => {
    window.dispatchEvent(
      new StorageEvent('storage', { key, newValue: next, oldValue: 'visitor' })
    );
  });
}
it.each(['replacement', null])(
  'retires a private support transcript on a storage change to %s even offline',
  async (next) => {
    actions.start.mockResolvedValue(privatePage);
    await openAndSubscribe();
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'my unsent text' },
    });
    changeVisitor(next, next === null ? null : 'indigo-visitor-id');
    expect(screen.queryByText('private')).toBeNull();
    expect(screen.queryByDisplayValue('my unsent text')).toBeNull();
    expect(screen.getByText('Try again')).toBeTruthy();
    expect(actions.read).not.toHaveBeenCalled();
  }
);
it('does not send a draft under a new visitor when the storage event has not arrived', async () => {
  actions.start.mockResolvedValue(privatePage);
  await openAndSubscribe();
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'my unsent text' },
  });
  actions.storage.mockReturnValue('another');
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  expect(actions.send).not.toHaveBeenCalled();
  expect(screen.queryByText('private')).toBeNull();
});
it('ignores a delayed open after the visitor changes, including when the old value returns', async () => {
  const pending = Promise.withResolvers<typeof privatePage>();
  actions.start.mockReturnValueOnce(pending.promise);
  open();
  changeVisitor('new');
  changeVisitor('visitor');
  await act(async () => pending.resolve(privatePage));
  expect(screen.queryByText('private')).toBeNull();
  expect(screen.getByText('Try again')).toBeTruthy();
});
it('does not restore a failed send after a cross-tab clear or reuse it on restart', async () => {
  const pending = Promise.withResolvers<{ userMessageId: string }>();
  actions.start.mockResolvedValueOnce(privatePage).mockResolvedValue(fresh);
  actions.send.mockReturnValueOnce(pending.promise);
  await openAndSubscribe();
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'my old draft' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  changeVisitor(null);
  expect(screen.queryByText('my old draft')).toBeNull();
  await act(async () => pending.reject(new Error('offline')));
  expect(screen.queryByDisplayValue('my old draft')).toBeNull();
  expect(actions.read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('textbox')).toHaveProperty('value', '');
  expect(actions.start.mock.calls[1]?.[0].visitorId).not.toBe('visitor');
});
it('does not show a late ticket when the browser credential changes during escalation', async () => {
  const pending = Promise.withResolvers<{ ticketId: string }>();
  actions.start.mockResolvedValue({ ...privatePage, status: 'escalated' });
  actions.escalate.mockReturnValueOnce(pending.promise);
  await openAndSubscribe();
  fireEvent.click(
    screen.getByRole('button', { name: 'Create Support Ticket' })
  );
  actions.storage.mockReturnValue('new');
  await act(async () => pending.resolve({ ticketId: 'one' }));
  expect(screen.queryByText('View Ticket')).toBeNull();
  expect(screen.queryByText('private')).toBeNull();
  expect(screen.getByText('Try again')).toBeTruthy();
});
it('does not start a new conversation after the browser changes during close', async () => {
  const pending = Promise.withResolvers<void>();
  actions.start.mockResolvedValue({ ...privatePage, status: 'closed' });
  actions.close.mockReturnValueOnce(pending.promise);
  await openAndSubscribe();
  fireEvent.click(screen.getByRole('button', { name: 'Start New Chat' }));
  changeVisitor('new');
  await act(async () => pending.resolve());
  expect(actions.start).toHaveBeenCalledOnce();
  expect(screen.queryByText('private')).toBeNull();
});
