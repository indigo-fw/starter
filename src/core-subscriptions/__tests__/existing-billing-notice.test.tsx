import { ExistingBillingNotice } from '../components/ExistingBillingNotice';
import type { ExistingMembershipState } from '../types/finite-access';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  mutate: vi.fn(),
  options: vi.fn(),
  pending: false,
  error: null as { message: string } | null,
  state: undefined as string | undefined,
}));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (text: string) => text,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    billing: {
      cancelExistingMembership: {
        useMutation: (options: unknown) => {
          mock.options(options);
          return {
            mutate: mock.mutate,
            isPending: mock.pending,
            error: mock.error,
            data: mock.state ? { state: mock.state } : undefined,
          };
        },
      },
    },
  },
}));
const membership: ExistingMembershipState = {
  access: null,
  collectionHeld: true,
  cancellation: { available: true, state: 'none' },
};
beforeEach(() => {
  mock.mutate.mockClear();
  mock.pending = false;
  mock.error = null;
  mock.state = undefined;
});
afterEach(cleanup);
it('retries the same browser UUID and never silently submits cancellation on render', () => {
  render(
    <ExistingBillingNotice
      account="org"
      browserId="sid"
      membership={membership}
      canManage
      onRefresh={() => {}}
    />
  );
  expect(mock.mutate).not.toHaveBeenCalled();
  const button = screen.getByRole('button', {
    name: 'Cancel existing automatic renewal',
  });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(mock.mutate).toHaveBeenCalledTimes(2);
  expect(mock.mutate.mock.calls[0]).toEqual(mock.mutate.mock.calls[1]);
  expect(mock.mutate.mock.calls[0]?.[0]).toEqual({
    account: 'org',
    browserId: 'sid',
    requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
  });
});
it('shows pending confirmation and an explicit retry error while the collection warning remains visible', () => {
  mock.state = 'pending';
  mock.error = { message: 'private processor diagnostic' };
  render(
    <ExistingBillingNotice
      account="org"
      browserId="sid"
      membership={membership}
      canManage
      onRefresh={() => {}}
    />
  );
  expect(
    screen.getByText(
      'Cancellation is awaiting confirmation. Retrying checks the same request.'
    )
  ).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toBe(
    'Your existing billing agreement needs support review.'
  );
  expect(screen.getByText('Existing billing is being protected')).toBeTruthy();
});
it('does not offer a new cancellation while pending or after confirmation', () => {
  mock.pending = true;
  const { rerender } = render(
    <ExistingBillingNotice
      account="org"
      browserId="sid"
      membership={membership}
      canManage
      onRefresh={() => {}}
    />
  );
  expect(
    screen
      .getByRole('button', { name: 'Checking cancellation...' })
      .hasAttribute('disabled')
  ).toBe(true);
  mock.pending = false;
  mock.state = 'confirmed';
  rerender(
    <ExistingBillingNotice
      account="org"
      browserId="sid"
      membership={membership}
      canManage
      onRefresh={() => {}}
    />
  );
  expect(screen.queryByRole('button')).toBeNull();
  expect(
    screen.getByText(
      'Your existing automatic renewal is canceled. Billing transfer may still require review.'
    )
  ).toBeTruthy();
});
it('keeps the action absent for ordinary members or an unconfigured bridge', () => {
  const { rerender } = render(
    <ExistingBillingNotice
      account="org"
      browserId="sid"
      membership={membership}
      canManage={false}
      onRefresh={() => {}}
    />
  );
  expect(screen.queryByRole('button')).toBeNull();
  rerender(
    <ExistingBillingNotice
      account="org"
      browserId="sid"
      membership={{
        ...membership,
        cancellation: { ...membership.cancellation, available: false },
      }}
      canManage
      onRefresh={() => {}}
    />
  );
  expect(screen.queryByRole('button')).toBeNull();
});

it('refreshes after uncertain results without automatic replay and resets the intent on a scope change', async () => {
  const refresh = vi.fn(async () => {});
  const view = (account: string, browserId: string | null) => (
    <ExistingBillingNotice
      account={account}
      browserId={browserId}
      canManage
      membership={membership}
      onRefresh={refresh}
    />
  );
  const { rerender } = render(view('one', null));
  expect(screen.queryByRole('button')).toBeNull();
  for (const [account, browser] of [
    ['one', 'first'],
    ['two', 'first'],
    ['two', 'second'],
  ] as const) {
    rerender(view(account, browser));
    fireEvent.click(screen.getByRole('button'));
    expect(mock.mutate).toHaveBeenLastCalledWith({
      account,
      browserId: browser,
      requestId: expect.any(String),
    });
  }
  expect(new Set(mock.mutate.mock.calls.map(([v]) => v.requestId)).size).toBe(
    3
  );
  expect(mock.options).toHaveBeenLastCalledWith(
    expect.objectContaining({ retry: false, onSettled: expect.any(Function) })
  );
  await mock.options.mock.calls.at(-1)?.[0].onSettled();
  expect(refresh).toHaveBeenCalledOnce();
});

it('hides a stale pending response and failure after confirmation arrives from the account', () => {
  mock.state = 'pending';
  mock.error = { message: 'lost response' };
  render(
    <ExistingBillingNotice
      account="org"
      browserId="sid"
      membership={{
        ...membership,
        cancellation: { available: true, state: 'confirmed' },
      }}
      canManage
      onRefresh={() => {}}
    />
  );
  expect(screen.getByText(/automatic renewal is canceled/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});
it('does not send an untracked request when the browser cannot generate an ID', () => {
  const source = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
    throw new Error('uuid unavailable');
  });
  try {
    render(
      <ExistingBillingNotice
        account="org"
        browserId="sid"
        membership={membership}
        canManage
        onRefresh={() => {}}
      />
    );
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('alert').textContent).toBe(
      'Your existing billing agreement needs support review.'
    );
    expect(mock.mutate).not.toHaveBeenCalled();
  } finally {
    source.mockRestore();
  }
});

it('does not queue cancellation or refresh a replacement browser', async () => {
  const refresh = vi.fn();
  const panel = (browserId: string) => (
    <ExistingBillingNotice
      account="org"
      browserId={browserId}
      membership={membership}
      canManage
      onRefresh={refresh}
    />
  );
  const view = render(panel('original'));
  const options = mock.options.mock.calls.at(-1)?.[0];
  expect(options).toMatchObject({ retry: false, networkMode: 'always' });
  view.rerender(panel('replacement'));
  await options.onSettled();
  expect(refresh).not.toHaveBeenCalled();
});
