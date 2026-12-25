import { fireEvent, render as mount } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import UserDetailPage from '@/app/dashboard/(panel)/users/[id]/page';
import UsersPage from '@/app/dashboard/(panel)/users/page';
import { Role } from '@/core/policy';

const staff = vi.hoisted(() => ({
  id: 'staff-session',
  target: 'first',
  send: vi.fn(),
  review: vi.fn(),
  load: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: staff.target }),
  useRouter: () => ({}),
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: { user: { id: 'staff' }, session: { id: staff.id } },
  }),
}));
const list = vi.hoisted(() => vi.fn());
vi.mock('@/lib/trpc/client', () => {
  const action = { useMutation: () => ({}) };
  return {
    trpc: {
      useUtils: () => ({}),
      audit: { list: { useQuery: () => ({}) } },
      users: {
        get: {
          useQuery: () => ({
            data: {
              id: staff.target,
              name: 'First',
              email: 'synthetic@example.test',
              role: 'user',
              createdAt: new Date(),
            },
          }),
        },
        loginHistory: { useQuery: () => ({}) },
        update: action,
        list: { useQuery: list },
        counts: { useQuery: () => ({}) },
        ban: action,
        unban: action,
        updateRole: action,
        gdprAnonymize: {
          useMutation: () => ({ mutate: staff.send, reset: vi.fn() }),
        },
        pendingErasures: {
          useMutation: () => ({
            mutate: staff.load,
            reset: vi.fn(),
            ...staff.review(),
          }),
        },
      },
    },
  };
});
vi.mock('@/core/lib/i18n/IntlClientProvider', () => ({
  usePublicLocale: () => 'en',
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (label: string) => label,
}));
vi.mock('@/components/ui/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    onConfirm,
  }: {
    open: boolean;
    onConfirm: () => void;
  }) => (open ? <button onClick={onConfirm}>Confirm deletion</button> : null),
}));
// Project sections load their own data and have their own tests.
vi.mock('@/config/user-detail-panels', () => ({
  USER_DETAIL_PANELS: [],
  BLOCK_REASONS: [],
}));
vi.mock('@/store/toast-store', () => ({ toast: {} }));
const at = new Date('2026-03-03T11:30:00Z');
function render(
  options: { hidden?: boolean; isError?: boolean; isFetching?: boolean } = {}
) {
  list.mockReturnValue({
    ...options,
    data: {
      results: ['first', 'second'].map((id) => ({
        id,
        name: id,
        role: Role.USER,
        createdAt: at,
      })),
      activity: options.hidden
        ? undefined
        : [
            { id: 'second', lastMessageAt: at },
            { id: 'first', lastMessageAt: null },
          ],
    },
  });
  // The list appears only in the browser, so it has to be mounted.
  const ui = mount(<UsersPage />);
  const doc = new DOMParser().parseFromString(
    ui.container.innerHTML,
    'text/html'
  );
  ui.unmount();
  return doc;
}
it('maps the reviewed dates by user ID and never displays stale activity after a failed or pending refresh', () => {
  const doc = render();
  expect(doc.querySelector('thead')?.textContent).toContain('Last Message');
  expect(doc.querySelector('tbody tr:first-child time')).toBeNull();
  expect(
    doc.querySelector('tbody tr:nth-child(2) time')?.getAttribute('datetime')
  ).toBe(at.toISOString());
  for (const state of [
    { hidden: true },
    { isError: true },
    { isFetching: true },
  ]) {
    const next = render(state);
    expect(next.querySelector('thead')?.textContent).not.toContain(
      'Last Message'
    );
    expect(next.querySelector('time')).toBeNull();
    expect(next.querySelectorAll('tbody tr')).toHaveLength(2);
  }
});

it.each(['list', 'detail'])(
  'drops an open %s deletion on a session change and binds a new confirmation to that login',
  (screen) => {
    staff.id = 'first-login';
    staff.target = 'first';
    staff.send.mockClear();
    render();
    const Page = screen === 'list' ? UsersPage : UserDetailPage;
    const ui = mount(<Page />);
    const open = () =>
      fireEvent.click(
        screen === 'list'
          ? ui.getAllByTitle('Anonymize (GDPR)')[0]
          : ui.getByText('Anonymize')
      );
    try {
      open();
      expect(ui.getByText('Confirm deletion')).toBeTruthy();
      staff.id = 'second-login';
      ui.rerender(<Page />);
      expect(ui.queryByText('Confirm deletion')).toBeNull();
      if (screen === 'detail') {
        open();
        staff.target = 'second';
        ui.rerender(<Page />);
        expect(ui.queryByText('Confirm deletion')).toBeNull();
      }
      expect(staff.send).not.toHaveBeenCalled();
      open();
      fireEvent.click(ui.getByText('Confirm deletion'));
      expect(staff.send).toHaveBeenCalledOnce();
      expect(staff.send).toHaveBeenCalledWith({
        browserId: 'second-login',
        id: staff.target,
      });
    } finally {
      ui.unmount();
    }
  }
);

it('requires a new confirmation after loading pending accounts and only retries the recorded mode', () => {
  staff.send.mockClear();
  staff.review.mockReset();
  const id = crypto.randomUUID();
  render();
  const ui = mount(<UsersPage />);
  try {
    fireEvent.click(ui.getByText('Pending account deletions'));
    fireEvent.click(ui.getByText('Load pending requests'));
    expect(staff.load).toHaveBeenLastCalledWith({
      browserId: staff.id,
      after: undefined,
    });
    staff.review.mockReturnValue({
      isSuccess: true,
      data: {
        items: [{ id, mode: 'pseudonymize', requestedAt: at }],
        next: id,
      },
    });
    ui.rerender(<UsersPage />);
    expect(ui.getByText(id)).toBeTruthy();
    fireEvent.click(ui.getByText('Retry pseudonymization'));
    expect(staff.send).not.toHaveBeenCalled();
    fireEvent.click(ui.getByText('Next page'));
    expect(staff.load).toHaveBeenLastCalledWith({
      browserId: staff.id,
      after: id,
    });
    expect(ui.queryByText('Confirm deletion')).toBeNull();
    fireEvent.click(ui.getByText('Retry pseudonymization'));
    fireEvent.click(ui.getByText('Confirm deletion'));
    expect(staff.send).toHaveBeenCalledOnce();
    expect(staff.send).toHaveBeenCalledWith({
      browserId: staff.id,
      id,
      mode: 'pseudonymize',
      resume: true,
    });
    staff.review.mockReturnValue({
      isError: true,
      data: {
        items: [{ id, mode: 'pseudonymize', requestedAt: at }],
        next: id,
      },
    });
    ui.rerender(<UsersPage />);
    expect(ui.queryByText(id)).toBeNull();
    expect(ui.getByRole('alert')).toBeTruthy();
  } finally {
    ui.unmount();
  }
});
