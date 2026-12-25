import StaffChat from '../page';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const staff = vi.hoisted(() => ({ id: 's1', pending: false }));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: { user: { id: 'agent' }, session: { id: staff.id } },
    isPending: staff.pending,
  }),
}));
const ui = vi.hoisted(() => ({
  get: vi.fn(),
  mutate: vi.fn(),
  refetch: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'selected' }) }));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (key: string) => key,
}));
vi.mock('@/core/lib/realtime/ws-client', () => ({ useChannel: vi.fn() }));
vi.mock('@/config/routes', () => ({
  adminPanel: { settingsSupport: '/settings/support' },
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({}),
    supportChat: {
      adminGet: { useQuery: ui.get },
      adminReply: { useMutation: () => ({ mutate: ui.mutate }) },
      adminClose: { useMutation: () => ({ mutate: ui.mutate }) },
    },
  },
}));
vi.mock('@/store/toast-store', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
function setup() {
  ui.get.mockImplementation(({ before }: { before?: string }) => {
    const id =
      before === 'last' ? 'middle' : before === 'middle' ? 'first' : 'last';
    return {
      data: {
        id: 'selected',
        status: 'agent_active',
        ticketId: null,
        emailRequested: false,
        createdAt: new Date(),
        hasEarlier: id !== 'first',
        messages: [{ role: 'user', id, body: id, createdAt: new Date() }],
      },
    };
  });
  return render(<StaffChat />);
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it('keeps replies on the latest page and preserves the staff draft when reviewing history', () => {
  setup();
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'My draft' },
  });
  fireEvent.click(screen.getByText('Older messages'));
  expect(screen.getByText('middle')).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText('Close Chat')).toBeNull();
  expect(ui.get).toHaveBeenLastCalledWith(
    { id: 'selected', before: 'last', refresh: expect.any(String) },
    expect.objectContaining({ gcTime: 0, retry: false })
  );
  fireEvent.click(screen.getByText('Older messages'));
  expect(screen.getByText('first')).toBeTruthy();
  expect(screen.queryByText('Older messages')).toBeNull();
  fireEvent.click(screen.getByText('Newer messages'));
  expect(screen.getByText('middle')).toBeTruthy();
  fireEvent.click(screen.getByText('Latest messages'));
  expect(screen.getByText('last')).toBeTruthy();
  expect(screen.getByDisplayValue('My draft')).toBeTruthy();
  expect(ui.mutate).not.toHaveBeenCalled();
});
it('discards stale history and the unsent draft when staff access is lost', () => {
  const view = setup();
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'Private reply' },
  });
  fireEvent.click(screen.getByText('Older messages'));
  const read = ui.get.getMockImplementation();
  ui.get.mockReturnValue({
    isError: true,
    refetch: ui.refetch,
    data: { id: 'selected', messages: [{ body: 'private' }] },
  });
  view.rerender(<StaffChat />);
  expect(screen.queryByText('private')).toBeNull();
  expect(screen.queryByText('middle')).toBeNull();
  fireEvent.click(screen.getByText('Retry'));
  expect(ui.refetch).toHaveBeenCalledOnce();
  if (!read) throw Error('Missing reader');
  ui.get.mockImplementation(read);
  fireEvent.click(screen.getByText('Latest messages'));
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
  expect(ui.mutate).not.toHaveBeenCalled();
});

it('retries the same staff attempt after a lost response and rotates on edit', () => {
  setup();
  const draft = screen.getByRole('textbox');
  fireEvent.change(draft, { target: { value: 'My reply' } });
  const send = screen.getByRole('button', { name: 'Send' });
  fireEvent.click(send);
  fireEvent.click(send);
  expect(ui.mutate).toHaveBeenCalledTimes(2);
  expect(ui.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      seen: {
        status: 'agent_active',
        latest: 'last',
        ticketId: null,
        emailRequested: false,
      },
    })
  );
  expect(ui.mutate.mock.calls[0]?.[0]).toEqual(ui.mutate.mock.calls[1]?.[0]);
  fireEvent.change(draft, { target: { value: 'Edited' } });
  fireEvent.click(send);
  expect(ui.mutate.mock.calls[2]?.[0]?.requestId).not.toEqual(
    ui.mutate.mock.calls[0]?.[0]?.requestId
  );
});

it('sends the visible state before closing a live chat', () => {
  setup();
  fireEvent.click(screen.getByText('Close Chat'));
  expect(ui.mutate).toHaveBeenCalledWith({
    sessionId: 'selected',
    seen: {
      status: 'agent_active',
      latest: 'last',
      ticketId: null,
      emailRequested: false,
    },
  });
});

it('does not retain an unsent chat reply across a staff login', () => {
  const view = setup();
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'Private answer' },
  });
  const prior = ui.get.mock.calls.at(-1)?.[0].refresh;
  staff.id = 's2';
  view.rerender(<StaffChat />);
  expect(ui.get.mock.calls.at(-1)?.[0].refresh).not.toBe(prior);
  expect(screen.queryByDisplayValue('Private answer')).toBeNull();
  expect(ui.mutate).not.toHaveBeenCalled();
});
