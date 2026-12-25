import AccountSettingsPage from '../page';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AccountSettingsSections } from '@/core/components/AccountSettingsSections';

const state = vi.hoisted(() => ({
  data: null as {
    session: { id: string };
    user: { id: string; name: string; email: string };
  } | null,
  pending: true,
  update: vi.fn(),
  confirm: vi.fn(),
  erase: vi.fn(),
  inbox: vi.fn(),
  inboxOptions: vi.fn(),
  profileOptions: vi.fn(),
  deleteOptions: vi.fn(),
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({ data: state.data, isPending: state.pending }),
  signOut: vi.fn(),
}));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (text: string) => text,
}));
vi.mock('@/core/hooks', () => ({ useConfirm: () => state.confirm }));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    auth: {
      changeEmail: {
        useMutation: (options: unknown) => {
          state.inboxOptions(options);
          return { mutate: state.inbox, isPending: false, reset: vi.fn() };
        },
      },
      updateProfile: {
        useMutation: (options: unknown) => {
          state.profileOptions(options);
          return { mutate: state.update, isPending: false };
        },
      },
      deleteAccount: {
        useMutation: (options: unknown) => {
          state.deleteOptions(options);
          return { mutate: state.erase, isPending: false };
        },
      },
    },
  },
}));

beforeEach(() => {
  state.data = null;
  state.pending = true;
  state.update.mockReset();
  state.confirm.mockReset();
  state.erase.mockReset();
});
afterEach(cleanup);

it('fills an asynchronously loaded profile name, preserves an edit and scopes it to the current account', () => {
  const view = render(<AccountSettingsPage />);
  state.data = {
    session: { id: 'first' },
    user: {
      id: 'synthetic-one',
      name: 'Original name',
      email: 'one@example.test',
    },
  };
  state.pending = false;
  view.rerender(<AccountSettingsPage />);
  const input = screen.getByDisplayValue('Original name');
  fireEvent.change(input, { target: { value: 'Edited name' } });
  state.data = {
    ...state.data,
    user: { ...state.data.user, name: 'Refreshed name' },
  };
  view.rerender(<AccountSettingsPage />);
  expect(screen.getByDisplayValue('Edited name')).toBe(input);
  fireEvent.submit(input.closest('form') ?? input);
  expect(state.update).toHaveBeenCalledWith({
    browserId: 'first',
    name: 'Edited name',
  });
  state.data = {
    session: { id: 'second' },
    user: {
      id: 'synthetic-two',
      name: 'Second account',
      email: 'two@example.test',
    },
  };
  view.rerender(<AccountSettingsPage />);
  expect(screen.getByDisplayValue('Second account')).toBeDefined();
  expect(input.isConnected).toBe(false);
  expect(screen.queryByDisplayValue('Edited name')).toBeNull();
});

it('does not submit an unresolved account even through a programmatic submit', () => {
  render(<AccountSettingsPage />);
  const input = screen.getByLabelText('Name');
  expect(input.hasAttribute('disabled')).toBe(true);
  fireEvent.submit(input.closest('form') ?? input);
  expect(state.update).not.toHaveBeenCalled();
});

it('drops the draft and pending confirmation on a fresh login for the same user', async () => {
  state.pending = false;
  state.data = {
    session: { id: 'first' },
    user: { id: 'one', name: 'Original', email: 'synthetic@example.test' },
  };
  const view = render(<AccountSettingsPage />);
  fireEvent.change(screen.getByDisplayValue('Original'), {
    target: { value: 'Private edit' },
  });
  let accept = () => {};
  state.confirm.mockReturnValueOnce(
    new Promise<boolean>((resolve) => {
      accept = () => resolve(true);
    })
  );
  fireEvent.click(screen.getByRole('button', { name: 'Delete Account' }));
  expect(state.confirm).toHaveBeenCalledOnce();
  state.data = { ...state.data, session: { id: 'new' } };
  view.rerender(<AccountSettingsPage />);
  await act(async () => accept());
  expect(state.erase).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue('Original')).toBeDefined();
  state.confirm.mockResolvedValueOnce(true);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Delete Account' }));
  });
  expect(state.erase).toHaveBeenCalledWith({ browserId: 'new' });
});

it('disables private downloads until the displayed login is known and submits that login outside the URL', () => {
  const view = render(<AccountSettingsPage />);
  const getButton = (name: string) =>
    screen.getByRole<HTMLButtonElement>('button', { name });
  for (const name of ['Download My Data', 'Download My Data With Media'])
    expect(getButton(name).disabled).toBe(true);
  state.pending = false;
  for (const id of ['first', 'second']) {
    state.data = {
      session: { id },
      user: { id: 'customer', name: 'Member', email: 'member@example.test' },
    };
    view.rerender(<AccountSettingsPage />);
    const json = getButton('Download My Data'),
      zip = getButton('Download My Data With Media');
    expect(json.disabled).toBe(false);
    expect(zip.disabled).toBe(false);
    const form = json.form;
    if (!form) throw new Error('Expected private download form');
    expect(zip.form).toBe(form);
    expect(form.method).toBe('post');
    expect(form.getAttribute('action')).toBe('/api/gdpr-export');
    expect(zip.getAttribute('formaction')).toBe('/api/gdpr-export?format=zip');
    expect(new FormData(form).get('browserId')).toBe(id);
  }
});

it('warns about separate billing and never queues or duplicates deletion when confirmation or delivery stalls', async () => {
  state.pending = false;
  state.data = {
    session: { id: 'login' },
    user: { id: 'customer', name: 'Alex', email: 'synthetic@example.test' },
  };
  let resolve = (_: boolean) => {};
  state.confirm.mockReturnValueOnce(
    new Promise<boolean>((done) => {
      resolve = done;
    })
  );
  render(<AccountSettingsPage />);
  const button = screen.getByRole('button', { name: 'Delete Account' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(state.confirm).toHaveBeenCalledOnce();
  expect(state.confirm.mock.calls[0]?.[0].message).toContain(
    'may not stop recurring charges'
  );
  const input = screen.getByLabelText('Name');
  fireEvent.submit(input.closest('form') ?? input);
  expect(state.update).not.toHaveBeenCalled();
  await act(async () => resolve(true));
  fireEvent.click(button);
  expect(state.confirm).toHaveBeenCalledOnce();
  expect(state.erase).toHaveBeenCalledOnce();
  const options = state.deleteOptions.mock.calls.at(-1)?.[0];
  expect(options).toMatchObject({ retry: false, networkMode: 'always' });
  act(() => {
    options.onError(Error('private fault'));
    options.onSettled();
  });
  expect(screen.getByRole('alert').textContent).toContain(
    'could not confirm account deletion'
  );
  expect(screen.queryByText(/private fault/)).toBeNull();
  state.confirm.mockResolvedValueOnce(false);
  await act(async () => fireEvent.click(button));
  expect(state.confirm).toHaveBeenCalledTimes(2);
  expect(state.erase).toHaveBeenCalledOnce();
});
it('prevents a concurrent removal and keeps the profile draft private on an interrupted save', () => {
  state.pending = false;
  state.data = {
    session: { id: 'login' },
    user: { id: 'customer', name: 'Alex', email: 'synthetic@example.test' },
  };
  render(<AccountSettingsPage />);
  const input = screen.getByLabelText('Name');
  fireEvent.change(input, { target: { value: 'Draft' } });
  for (let i = 0; i < 2; i++) fireEvent.submit(input.closest('form') ?? input);
  fireEvent.click(screen.getByRole('button', { name: 'Delete Account' }));
  expect(state.update).toHaveBeenCalledOnce();
  expect(state.confirm).not.toHaveBeenCalled();
  const options = state.profileOptions.mock.calls.at(-1)?.[0];
  expect(options).toMatchObject({ retry: false, networkMode: 'always' });
  act(() => {
    options.onError(Error('private fault'));
    options.onSettled();
  });
  expect(screen.getByRole('alert').textContent).toContain(
    'could not confirm the profile update'
  );
  expect(screen.getByDisplayValue('Draft')).toBe(input);
  expect(screen.queryByText(/private fault/)).toBeNull();
});

it('places optional panels before deletion, hides them until authenticated and discards edits across accounts', () => {
  const tree = () => (
    <AccountSettingsSections
      panels={<input aria-label="Panel" defaultValue="fresh" />}
    >
      <AccountSettingsPage />
    </AccountSettingsSections>
  );
  const view = render(tree());
  expect(screen.queryByLabelText('Panel')).toBeNull();
  state.pending = false;
  state.data = {
    session: { id: 's1' },
    user: { id: 'u1', name: 'One', email: 'one@example.test' },
  };
  view.rerender(tree());
  const panel = screen.getByLabelText('Panel');
  expect(
    panel.compareDocumentPosition(screen.getByText('Danger Zone')) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(panel.closest('form')).toBeNull();
  fireEvent.change(panel, { target: { value: 'private draft' } });
  expect(screen.getByDisplayValue('private draft')).toBeTruthy();
  state.data = {
    session: { id: 's2' },
    user: { id: 'u2', name: 'Two', email: 'two@example.test' },
  };
  view.rerender(tree());
  expect(screen.queryByDisplayValue('private draft')).toBeNull();
  expect(screen.getByDisplayValue('fresh')).toBeTruthy();
});

vi.mock('@/config/site', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/site')>();
  return {
    ...actual,
    siteConfig: { ...actual.siteConfig, guestEmailDomain: 'internal.test' },
  };
});

it('never offers an internal mailbox in the profile and restores the real one after conversion', () => {
  state.pending = false;
  state.data = {
    session: { id: 'guest' },
    user: { id: 'owner', name: 'Guest', email: 'anonymous@internal.test' },
  };
  const view = render(<AccountSettingsPage />);
  expect(view.container.querySelector('#profile-email')).toBeNull();
  expect(screen.getByDisplayValue('Guest')).toBeTruthy();
  state.data = {
    session: { id: 'member' },
    user: { id: 'owner', name: 'Member', email: 'member@notinternal.test' },
  };
  view.rerender(<AccountSettingsPage />);
  expect(screen.getByDisplayValue('member@notinternal.test')).toBeTruthy();
});

it('keeps new email confirmation tied to one browser and never replays passwords', () => {
  state.pending = false;
  state.data = {
    session: { id: 'b1' },
    user: { id: 'one', name: 'Member', email: 'current@example.test' },
  };
  const view = render(<AccountSettingsPage />);
  fireEvent.click(screen.getByText('Change email'));
  fireEvent.change(screen.getByLabelText('New email'), {
    target: { value: 'next@example.test' },
  });
  const password = screen.getByLabelText('Current password');
  fireEvent.change(password, { target: { value: 'synthetic password' } });
  fireEvent.submit(password.closest('form') ?? password);
  expect(state.inbox).toHaveBeenCalledWith({
    browserId: 'b1',
    action: 'request',
    newEmail: 'next@example.test',
    currentPassword: 'synthetic password',
  });
  expect(screen.queryByDisplayValue('synthetic password')).toBeNull();
  act(() => {
    const options = state.inboxOptions.mock.calls.at(-1)?.[0];
    options.onSuccess(
      { step: 'confirm', verified: true, requestId: 'challenge' },
      state.inbox.mock.calls[0]?.[0]
    );
    options.onSettled();
  });
  const code = screen.getByLabelText('Code from your new email');
  fireEvent.change(code, { target: { value: '1111111111' } });
  fireEvent.change(screen.getByLabelText('Code from your current email'), {
    target: { value: '2222222222' },
  });
  fireEvent.submit(code.closest('form') ?? code);
  expect(state.inbox).toHaveBeenLastCalledWith({
    browserId: 'b1',
    action: 'confirm',
    newEmail: 'next@example.test',
    requestId: 'challenge',
    currentCode: '2222222222',
    newCode: '1111111111',
  });
  state.data = { ...state.data, session: { id: 'b2' } };
  view.rerender(<AccountSettingsPage />);
  expect(screen.queryByText('next@example.test')).toBeNull();
  expect(code.isConnected).toBe(false);
});
