import { useState } from 'react';

import { AccountBoundary } from '../account-boundary';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  id: 'first' as string | null,
  organization: 'first-org',
  session: 'one',
  role: 'member',
  verified: false,
  impersonatedBy: null as string | null,
  banned: false,
  guest: false,
  refetch: vi.fn(),
  policy: new Set<() => void>(),
  pending: true,
  error: false,
  reset: vi.fn(),
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: state.id
      ? {
          user: {
            id: state.id,
            role: state.role,
            emailVerified: state.verified,
            banned: state.banned,
            isAnonymous: state.guest,
          },
          session: {
            id: state.session,
            userId: state.id,
            impersonatedBy: state.impersonatedBy,
            activeOrganizationId: state.organization,
          },
        }
      : null,
    refetch: state.refetch,
    isPending: state.pending,
    error: state.error,
  }),
}));
vi.mock('@/core/lib/realtime/ws-client', () => ({
  resetAccountSocket: state.reset,
  onSocketAccessLost: (fn: () => void) => {
    state.policy.add(fn);
    return () => {
      state.policy.delete(fn);
    };
  },
}));
beforeEach(() => {
  state.pending = true;
  state.error = false;
  state.id = 'first';
  state.organization = 'first-org';
  state.session = 'one';
  Object.assign(state, {
    role: 'member',
    verified: false,
    impersonatedBy: null,
    banned: false,
    guest: false,
  });
  vi.clearAllMocks();
});
afterEach(cleanup);

it('remounts the client only for a settled account change or logout', () => {
  let mounts = 0;
  function Scoped() {
    const [instance] = useState(() => ++mounts);
    return <p>{instance}</p>;
  }
  const view = () => (
    <AccountBoundary>
      <Scoped />
    </AccountBoundary>
  );
  const page = render(view());
  state.pending = false;
  page.rerender(view());
  state.error = true;
  state.id = null;
  page.rerender(view());
  expect(state.reset).not.toHaveBeenCalled();
  state.error = false;
  state.id = 'second';
  page.rerender(view());
  page.rerender(view());
  expect(state.reset).toHaveBeenCalledTimes(1);
  expect(page.container.textContent).toBe('2');
  state.id = null;
  page.rerender(view());
  expect(page.container.textContent).toBe('3');
  expect(state.reset).toHaveBeenCalledTimes(2);
});

it('clears private caches on a selected organization or session change, even for the same user', () => {
  state.pending = false;
  let count = 0;
  function Cache() {
    const [id] = useState(() => ++count);
    return <p>{id}</p>;
  }
  const view = () => (
    <AccountBoundary>
      <Cache />
    </AccountBoundary>
  );
  const page = render(view());
  state.organization = 'other';
  state.pending = true;
  page.rerender(view());
  expect(page.container.textContent).toBe('1');
  state.pending = false;
  page.rerender(view());
  page.rerender(view());
  expect(page.container.textContent).toBe('2');
  state.session = 'two';
  page.rerender(view());
  expect(page.container.textContent).toBe('3');
  expect(state.reset).toHaveBeenCalledTimes(2);
});
it('discards the previous client immediately on a policy close and asks for fresh session data', () => {
  state.pending = false;
  let count = 0;
  function Cache() {
    const [id] = useState(() => ++count);
    return <p>{id}</p>;
  }
  const page = render(
    <AccountBoundary>
      <Cache />
    </AccountBoundary>
  );
  act(() => {
    for (const fn of [...state.policy]) fn();
  });
  expect(page.container.textContent).toBe('2');
  expect(state.refetch).toHaveBeenCalledOnce();
  expect(state.reset).toHaveBeenCalledOnce();
  page.unmount();
  expect(state.policy.size).toBe(0);
});

it.each([
  { role: 'staff' },
  { verified: true },
  { impersonatedBy: 'staff' },
  { banned: true },
  { guest: true },
])(
  'partitions a settled change in access %o even when the session id is stable',
  (change) => {
    state.pending = false;
    const view = () => (
      <AccountBoundary>
        <input />
      </AccountBoundary>
    );
    const page = render(view());
    const original = page.container.querySelector('input');
    Object.assign(state, change);
    page.rerender(view());
    expect(page.container.querySelector('input')).not.toBe(original);
    page.rerender(view());
    expect(state.reset).toHaveBeenCalledOnce();
  }
);
