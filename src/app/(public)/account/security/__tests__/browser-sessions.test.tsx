import AccountSecurityPage from '../page';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  options: vi.fn(),
  other: 'two',
  placeholder: false,
  actor: false,
  banned: false,
  wrong: false,
  browserId: 'one',
  fresh: true,
  password: vi.fn(),
  ask: vi.fn(),
  single: vi.fn(),
  all: vi.fn(),
  reload: vi.fn(),
  failed: false,
  busy: false,
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: {
      session: {
        id: state.browserId,
        userId: state.wrong ? 'other' : 'customer',
        impersonatedBy: state.actor ? 'staff' : null,
      },
      user: { id: 'customer', banned: state.banned },
    },
  }),
}));
vi.mock('@/core/components/ConnectedApplications', () => ({
  ConnectedApplications: () => null,
}));
vi.mock('@/core/hooks', () => ({ useConfirm: () => state.ask }));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (text: string) => text,
}));
vi.mock('@/core/lib/i18n/IntlClientProvider', () => ({
  usePublicLocale: () => 'en',
}));
vi.mock('@/core/lib/infra/datetime', () => ({
  formatRelativeTime: () => 'now',
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      client: { auth: { changePassword: { mutate: state.password } } },
    }),
    auth: {
      activeSessions: {
        useQuery: () => ({
          isPlaceholderData: state.placeholder,
          isFetchedAfterMount: state.fresh,
          data: [
            { id: 'one', isCurrent: true, userAgent: 'Current' },
            { id: state.other, isCurrent: false, userAgent: 'Other' },
          ],
          refetch: state.reload,
          isError: state.failed,
        }),
      },
      revokeSession: {
        useMutation: (options: { onError: () => void }) => {
          state.options('single', options);
          return {
            mutate: (input: unknown) => {
              state.single(input);
              options.onError();
            },
            isPending: state.busy,
          };
        },
      },
      revokeAllSessions: {
        useMutation: (options: { onSuccess: () => Promise<void> }) => {
          state.options('all', options);
          return {
            mutate: (input: unknown) => {
              state.all(input);
              void options.onSuccess();
            },
          };
        },
      },
    },
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(state, {
    other: 'two',
    placeholder: false,
    actor: false,
    banned: false,
    wrong: false,
  });
  state.browserId = 'one';
  state.fresh = true;
  state.failed = false;
  state.busy = false;
  state.ask.mockResolvedValue(true);
});
afterEach(cleanup);
it('marks this browser, labels password fields and only offers other sessions for revocation', async () => {
  render(<AccountSecurityPage />);
  screen.getByText('This browser');
  for (const label of [
    'Current Password',
    'New Password',
    'Confirm New Password',
  ])
    expect(screen.getByLabelText(label).getAttribute('type')).toBe('password');
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
  await screen.findByRole('alert');
  expect(state.single).toHaveBeenCalledWith({
    sessionId: 'two',
    browserId: 'one',
  });
  expect(state.all).not.toHaveBeenCalled();
});
it('does not send a canceled bulk request and refreshes on success', async () => {
  state.ask.mockResolvedValueOnce(false);
  render(<AccountSecurityPage />);
  const button = screen.getByRole('button', {
    name: 'Revoke all other sessions',
  });
  fireEvent.click(button);
  await waitFor(() => expect(state.ask).toHaveBeenCalledTimes(1));
  expect(state.all).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(state.reload).toHaveBeenCalledTimes(1));
  expect(state.all).toHaveBeenCalledWith({ browserId: 'one' });
  expect(state.all).toHaveBeenCalledTimes(1);
});
it('hides cached session details if an updated read fails and offers a retry', () => {
  state.failed = true;
  render(<AccountSecurityPage />);
  expect(screen.queryByText('Other')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(state.reload).toHaveBeenCalledTimes(1);
});
it('disables both revocation controls during a pending mutation', () => {
  state.busy = true;
  render(<AccountSecurityPage />);
  for (const name of ['Revoke', 'Revoke all other sessions'])
    fireEvent.click(screen.getByRole('button', { name }));
  expect(state.ask).not.toHaveBeenCalled();
});

it('withholds cached session details until a current browser read succeeds', () => {
  state.fresh = false;
  const view = render(<AccountSecurityPage />);
  expect(screen.queryByText('Other')).toBeNull();
  screen.getByRole('status');
  state.fresh = true;
  state.browserId = 'new';
  view.rerender(<AccountSecurityPage />);
  expect(screen.queryByText('Other')).toBeNull();
  screen.getByRole('alert');
});
it('discards the previous password form and an open confirmation on browser change', async () => {
  let finish: (value: boolean) => void = () => {
    throw Error('Missing prompt');
  };
  const answer = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  state.ask.mockReturnValueOnce(answer);
  const view = render(<AccountSecurityPage />);
  fireEvent.change(screen.getByLabelText('Current Password'), {
    target: { value: 'synthetic' },
  });
  const button = screen.getByRole('button', {
    name: 'Revoke all other sessions',
  });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(state.ask).toHaveBeenCalledTimes(1);
  state.browserId = 'new';
  view.rerender(<AccountSecurityPage />);
  await act(async () => {
    finish(true);
    await answer;
  });
  expect(state.all).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Current Password')).toHaveProperty('value', '');
});
it('binds a password change to this browser and clears the fields on exit', () => {
  render(<AccountSecurityPage />);
  for (const label of [
    'Current Password',
    'New Password',
    'Confirm New Password',
  ])
    fireEvent.change(screen.getByLabelText(label), {
      target: { value: label === 'Current Password' ? 'before1' : 'after12' },
    });
  fireEvent.click(screen.getByRole('button', { name: 'Change Password' }));
  expect(state.password).toHaveBeenCalledWith({
    browserId: 'one',
    currentPassword: 'before1',
    newPassword: 'after12',
  });
  fireEvent(window, new Event('pagehide'));
  for (const label of [
    'Current Password',
    'New Password',
    'Confirm New Password',
  ])
    expect(screen.getByLabelText(label)).toHaveProperty('value', '');
});

it.each([
  ['UNAUTHORIZED', 'Sign in again'],
  ['BAD_REQUEST', 'Invalid email or password'],
  ['INTERNAL_SERVER_ERROR', 'Something went wrong. Please try again.'],
])(
  'clears credentials after %s without exposing server details',
  async (code, message) => {
    state.password.mockRejectedValueOnce({
      data: { code },
      message: 'private detail',
    });
    render(<AccountSecurityPage />);
    const fields = [
      'Current Password',
      'New Password',
      'Confirm New Password',
    ].map((label) => screen.getByLabelText(label));
    for (const field of fields)
      fireEvent.change(field, { target: { value: 'synthetic' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change Password' }));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    for (const field of fields) expect(field).toHaveProperty('value', '');
    expect(screen.queryByText('private detail')).toBeNull();
  }
);
it('does not resubmit, cache or replay a password change', async () => {
  let finish = () => {};
  const answer = new Promise<void>((resolve) => {
    finish = resolve;
  });
  state.password.mockReturnValueOnce(answer);
  render(<AccountSecurityPage />);
  const current = screen.getByLabelText('Current Password');
  const form = current.closest('form');
  if (!form) throw Error('Missing form');
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(current).toHaveProperty('disabled', true);
  expect(state.password).toHaveBeenCalledTimes(1);
  await act(async () => {
    finish();
    await answer;
  });
  screen.getByText('Password changed successfully');
  fireEvent.input(current, { target: { value: 'another' } });
  expect(screen.queryByText('Password changed successfully')).toBeNull();
});

it.each(['actor', 'wrong', 'banned'] as const)(
  'does not expose sessions or password edits with %s account context',
  (field) => {
    state[field] = true;
    render(<AccountSecurityPage />);
    expect(screen.queryByText('Other')).toBeNull();
    expect(screen.queryByLabelText('Current Password')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
  }
);
it.each(['placeholder', 'failed', 'other'] as const)(
  'retires an open revocation on %s session list changes',
  async (field) => {
    const answer = Promise.withResolvers<boolean>();
    state.ask.mockReturnValueOnce(answer.promise);
    const view = render(<AccountSecurityPage />);
    fireEvent.click(
      screen.getByRole('button', {
        name: field === 'other' ? 'Revoke all other sessions' : 'Revoke',
      })
    );
    expect(state.ask).toHaveBeenCalledOnce();
    if (field === 'other') state.other = 'replacement';
    else state[field] = true;
    view.rerender(<AccountSecurityPage />);
    state.failed = false;
    state.placeholder = false;
    state.other = 'two';
    view.rerender(<AccountSecurityPage />);
    await act(async () => {
      answer.resolve(true);
      await answer.promise;
    });
    expect(state.single).not.toHaveBeenCalled();
    expect(state.all).not.toHaveBeenCalled();
  }
);
it('does not queue revocation or refresh a detached browser', async () => {
  const view = render(<AccountSecurityPage />);
  for (const kind of ['single', 'all'])
    expect(state.options).toHaveBeenCalledWith(
      kind,
      expect.objectContaining({ retry: false, networkMode: 'always' })
    );
  const bulk = state.options.mock.calls.find(([k]) => k === 'all')?.[1];
  view.unmount();
  await bulk.onSuccess();
  expect(state.reload).not.toHaveBeenCalled();
});
