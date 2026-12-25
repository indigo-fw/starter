import { OutboundDrafts } from '../../components/OutboundDrafts';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  page: vi.fn(),
  inspect: vi.fn(),
  change: vi.fn(),
  confirm: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (key: string) => key,
}));
vi.mock('@/core/hooks', () => ({ useConfirm: () => m.confirm }));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      support: {
        adminList: { invalidate: m.invalidate },
        getStats: { invalidate: m.invalidate },
      },
    }),
    support: {
      outboundQueue: {
        useQuery: (input: unknown) =>
          m.page(input) ?? {
            data: { items: [], next: null },
            refetch: vi.fn(),
          },
      },
      inspectOutbound: { useMutation: () => ({ mutateAsync: m.inspect }) },
      changeOutbound: { useMutation: () => ({ mutateAsync: m.change }) },
    },
  },
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const userId = crypto.randomUUID(),
  recipientCheck = 'a'.repeat(64),
  revision = crypto.randomUUID();
const open = async () => {
  render(<OutboundDrafts />);
  fireEvent.click(screen.getByText('New support ticket'));
  fireEvent.change(screen.getByLabelText('Member ID'), {
    target: { value: userId },
  });
  fireEvent.click(screen.getByText('Check member and draft'));
  await screen.findByLabelText('Subject');
};
it('keeps new threads private until exact saved content is confirmed', async () => {
  m.inspect.mockResolvedValue({
    userId,
    name: 'Recipient',
    recipientCheck,
    draft: null,
  });
  await open();
  expect(screen.queryByText('Send to inbox')).toBeNull();
  fireEvent.change(screen.getByLabelText('Subject'), {
    target: { value: 'Question' },
  });
  fireEvent.change(screen.getByLabelText('Message'), {
    target: { value: 'Reply' },
  });
  m.change
    .mockResolvedValueOnce({ action: 'save', revision })
    .mockResolvedValueOnce({ action: 'send', ticketId: crypto.randomUUID() });
  fireEvent.click(screen.getByText('Save private draft'));
  await screen.findByText('Draft saved privately.');
  expect(m.change).toHaveBeenCalledWith({
    action: 'save',
    expected: null,
    subject: 'Question',
    body: 'Reply',
    userId,
    recipientCheck,
  });
  expect(m.invalidate).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Message'), {
    target: { value: 'Changed' },
  });
  expect(screen.getByText('Send to inbox').hasAttribute('disabled')).toBe(true);
  fireEvent.change(screen.getByLabelText('Message'), {
    target: { value: 'Reply' },
  });
  m.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  fireEvent.click(screen.getByText('Send to inbox'));
  await waitFor(() =>
    expect(screen.getByText('Send to inbox').matches(':disabled')).toBe(false)
  );
  expect(m.change).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('Send to inbox'));
  await screen.findByText('Ticket sent. The member also gets the usual email.');
  expect(m.change).toHaveBeenLastCalledWith({
    action: 'send',
    confirm: true,
    userId,
    recipientCheck,
    subject: 'Question',
    body: 'Reply',
    expected: revision,
  });
  expect(screen.queryByLabelText('Message')).toBeNull();
});
it('blocks a stale discard and hides the previous recipient while switching', async () => {
  m.inspect.mockResolvedValue({
    userId,
    name: 'Recipient',
    recipientCheck,
    draft: { subject: 'Question', body: 'Saved', revision },
  });
  await open();
  m.confirm.mockResolvedValue(true);
  m.change.mockRejectedValue(Error('conflict'));
  fireEvent.click(screen.getByText('Discard draft'));
  await screen.findByRole('alert');
  expect(m.change).toHaveBeenCalledWith({
    action: 'discard',
    userId,
    recipientCheck,
    expected: revision,
  });
  expect(m.invalidate).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Member ID'), {
    target: { value: crypto.randomUUID() },
  });
  expect(screen.queryByText('Send to inbox')).toBeNull();
  expect(screen.queryByDisplayValue('Saved')).toBeNull();
});

it('pages through a shared draft list without opening or sending', () => {
  m.page.mockImplementation(({ after }: { after?: string }) => ({
    data: {
      items: after ? [] : [{ subject: 'Unsent', userId }],
      next: after ? null : userId,
    },
  }));
  render(<OutboundDrafts />);
  fireEvent.click(screen.getByText('New support ticket'));
  fireEvent.click(screen.getByText('Next page'));
  expect(m.page).toHaveBeenLastCalledWith({
    after: userId,
    refresh: expect.any(String),
  });
  fireEvent.click(screen.getByText('First page'));
  expect(m.page).toHaveBeenLastCalledWith({
    after: undefined,
    refresh: expect.any(String),
  });
  expect(m.inspect).not.toHaveBeenCalled();
  expect(m.change).not.toHaveBeenCalled();
});

it('does not deliver a private draft if the staff composer disappears while confirming', async () => {
  m.inspect.mockResolvedValue({
    userId,
    name: 'Recipient',
    recipientCheck,
    draft: { subject: 'Private subject', body: 'Private answer', revision },
  });
  let finish: (value: boolean) => void = () => {};
  m.confirm.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      })
  );
  await open();
  fireEvent.click(screen.getByText('Send to inbox'));
  expect(m.confirm).toHaveBeenCalledOnce();
  expect(JSON.stringify(m.confirm.mock.calls)).not.toContain('Private answer');
  fireEvent.click(screen.getByText('New support ticket'));
  finish(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(m.change).not.toHaveBeenCalled();
});

it('keeps unsaved text on cancel and drops it only after confirming close', async () => {
  m.inspect.mockResolvedValue({
    userId,
    name: 'Recipient',
    recipientCheck,
    draft: null,
  });
  await open();
  fireEvent.change(screen.getByLabelText('Message'), {
    target: { value: 'Private answer' },
  });
  const toggle = () => screen.getByText('New support ticket');
  m.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  fireEvent.click(toggle());
  expect(m.confirm).toHaveBeenCalledOnce();
  expect(JSON.stringify(m.confirm.mock.calls)).not.toContain('Private answer');
  await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false));
  expect(screen.getByDisplayValue('Private answer')).toBeTruthy();
  fireEvent.click(toggle());
  await waitFor(() => expect(screen.queryByLabelText('Member ID')).toBeNull());
  fireEvent.click(toggle());
  expect(screen.queryByDisplayValue('Private answer')).toBeNull();
  expect(m.change).not.toHaveBeenCalled();
});
it('keeps edits on screen during a failed save and permits retry', async () => {
  m.inspect.mockResolvedValue({
    userId,
    name: 'Recipient',
    recipientCheck,
    draft: null,
  });
  await open();
  fireEvent.change(screen.getByLabelText('Subject'), {
    target: { value: 'Private subject' },
  });
  fireEvent.change(screen.getByLabelText('Message'), {
    target: { value: 'Private answer' },
  });
  m.change
    .mockRejectedValueOnce(Error('failed'))
    .mockResolvedValueOnce({ action: 'save', revision });
  fireEvent.click(screen.getByText('Save private draft'));
  fireEvent.click(screen.getByText('New support ticket'));
  expect(screen.getByDisplayValue('Private answer')).toBeTruthy();
  await screen.findByRole('alert');
  fireEvent.click(screen.getByText('Save private draft'));
  await screen.findByText('Draft saved privately.');
  fireEvent.click(screen.getByText('New support ticket'));
  expect(screen.queryByLabelText('Member ID')).toBeNull();
  expect(m.confirm).not.toHaveBeenCalled();
  expect(m.change).toHaveBeenCalledTimes(2);
});
