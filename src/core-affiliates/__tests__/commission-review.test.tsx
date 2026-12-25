import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import AffiliatesAdminPage from '@/app/dashboard/(panel)/settings/affiliates/page';

const state = vi.hoisted(() => ({
  query: vi.fn(),
  list: vi.fn(),
  change: vi.fn(),
  rate: vi.fn(),
  resetRate: vi.fn(),
  resetStatus: vi.fn(),
  options: vi.fn(),
  invites: vi.fn(),
  report: vi.fn(),
}));
vi.mock('../components/PartnerNetworks', () => ({
  PartnerNetworks: () => null,
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (text: string) => text,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({}),
    attributions: { breakdown: { useQuery: state.report } },
    affiliates: {
      adminList: {
        useQuery: () =>
          state.list() ?? {
            data: {
              browserId: 'staff-session',
              results: [
                {
                  id: 'one',
                  code: 'ReferralA',
                  status: 'active',
                  totalEarningsCents: 20,
                  commissionPercent: 40,
                },
              ],
            },
          },
      },
      updateCommission: {
        useMutation: (options: unknown) => {
          state.options('rate', options);
          return { mutate: state.rate, reset: state.resetRate };
        },
      },
      updateStatus: {
        useMutation: (options: unknown) => {
          state.options('status', options);
          return { mutate: state.change, reset: state.resetStatus };
        },
      },
      inviteReview: { useQuery: state.invites },
      commissionReview: { useQuery: state.query },
    },
  },
}));
afterEach(() => {
  state.list.mockReset();
  cleanup();
  vi.clearAllMocks();
});
it('requests checks on demand and separates captured rates and held entries', () => {
  const data = {
    active: true,
    countersMatch: false,
    rows: [
      {
        id: 'ref1',
        state: 'reversed',
        rate: 20,
        purchaseCents: 600,
        commissionCents: 120,
        recoveredCents: 120,
      },
      { id: 'ref2', state: 'held' },
    ],
    next: 'ref2',
  };
  state.query.mockImplementation(({ after }) => ({
    data: after ? { ...data, rows: [], next: null } : data,
  }));
  render(<AffiliatesAdminPage />);
  expect(state.query).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Check receipts'));
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Partner totals disagree'
  );
  for (const name of ['Affiliates', 'Commission review'])
    expect(screen.getByRole('group', { name })).toHaveAttribute(
      'tabindex',
      '0'
    );
  expect(screen.getByText('Reversed')).toBeInTheDocument();
  expect(screen.getByText('20%')).toBeInTheDocument();
  expect(screen.getByText('Needs review')).toBeInTheDocument();
  expect(screen.getAllByText('1.20')).toHaveLength(2);
  fireEvent.click(screen.getByText('Next referrals'));
  expect(screen.getByText('No referrals found.')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Close'));
  expect(screen.queryByText('First page')).toBeNull();
});
it('hides stale evidence if a session no longer has access', () => {
  state.query.mockReturnValue({
    error: new Error('access'),
    data: { active: true, countersMatch: true, rows: [{ id: 'hidden' }] },
  });
  render(<AffiliatesAdminPage />);
  fireEvent.click(screen.getByText('Check receipts'));
  expect(screen.getByRole('alert')).toHaveTextContent('Cannot verify');
  expect(screen.queryByText('hidden')).toBeNull();
});

it('reports two currencies separately and hides stale evidence after a failed staff read', () => {
  const data = [
    {
      label: 'Example',
      signups: 4,
      guests: 17,
      paidUsers: 1,
      conversionRate: 25,
      recorded: {
        usd: 1234,
        eur: 567,
        refundedUsd: 500,
        refundedEur: 0,
        held: 2,
      },
    },
  ];
  state.report.mockReturnValue({ data });
  const view = render(<AffiliatesAdminPage />);
  expect(state.report).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Acquisition report'));
  expect(
    screen.getByRole('group', { name: 'Acquisition report' })
  ).toHaveAttribute('tabindex', '0');
  expect(screen.getByText('12.34')).toBeInTheDocument();
  expect(screen.getByText('17')).toBeInTheDocument();
  for (const groupBy of ['referrer', 'landing_page', 'offer_id']) {
    fireEvent.change(screen.getByLabelText('Group by'), {
      target: { value: groupBy },
    });
    expect(state.report).toHaveBeenLastCalledWith(
      expect.objectContaining({ groupBy, includeGuests: true }),
      expect.objectContaining({ gcTime: 0 })
    );
  }
  state.report.mockReturnValue({ data, isPlaceholderData: true });
  view.rerender(<AffiliatesAdminPage />);
  expect(screen.queryByText('Example')).toBeNull();
  state.report.mockReturnValue({ data });
  view.rerender(<AffiliatesAdminPage />);
  expect(screen.getByText('5.67')).toBeInTheDocument();
  expect(screen.getByText('5.00')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Group by'), {
    target: { value: 'ref_code' },
  });
  expect(state.report).toHaveBeenLastCalledWith(
    expect.objectContaining({ groupBy: 'ref_code' }),
    expect.anything()
  );
  state.report.mockReturnValue({ data, error: new Error('Access') });
  view.rerender(<AffiliatesAdminPage />);
  expect(screen.queryByText('Example')).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Acquisition report unavailable.'
  );
});

it('checks invite claims only on request, pages the results and clears stale cases on denial', () => {
  const data = {
    rows: [
      { reference: '0011223344556677', day: '2026-12-17', state: 'account' },
    ],
    more: true,
  };
  state.invites.mockImplementation(({ page }) => ({
    data: page === 1 ? data : { rows: [], more: false },
  }));
  const view = render(<AffiliatesAdminPage />);
  expect(state.invites).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Check member invites'));
  expect(
    screen.getByRole('group', { name: 'Member invite review' })
  ).toHaveAttribute('tabindex', '0');
  expect(screen.getByText('Check ownership and account status')).toBeVisible();
  fireEvent.click(screen.getByText('Next invites'));
  expect(screen.getByText('No invite claims found.')).toBeVisible();
  fireEvent.click(screen.getByText('Previous invites'));
  expect(screen.getByText('0011223344556677')).toBeVisible();
  state.invites.mockReturnValue({ error: new Error('Forbidden'), data });
  view.rerender(<AffiliatesAdminPage />);
  expect(screen.queryByText('0011223344556677')).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Invite checks unavailable'
  );
});

it('sends the displayed status and hides the partner and review after a failed refresh', () => {
  state.query.mockReturnValue({
    data: { active: true, countersMatch: true, rows: [] },
  });
  const view = render(<AffiliatesAdminPage />);
  expect(screen.getByRole('row', { name: /ReferralA/ })).toHaveTextContent(
    'Active'
  );
  fireEvent.click(screen.getByText('Suspend'));
  expect(state.resetRate).toHaveBeenCalledOnce();
  expect(state.change).toHaveBeenCalledWith({
    id: 'one',
    browserId: 'staff-session',
    expectedStatus: 'active',
    status: 'suspended',
  });
  fireEvent.click(screen.getByText('Check receipts'));
  expect(screen.getByLabelText('Commission review')).toBeVisible();
  const data = {
    browserId: 'staff-session',
    results: [
      {
        id: 'one',
        code: 'ReferralA',
        status: 'active',
        totalEarningsCents: 20,
        commissionPercent: 40,
      },
    ],
  };
  const refetch = vi.fn();
  state.list.mockReturnValue({ data, error: Error('Revoked'), refetch });
  view.rerender(<AffiliatesAdminPage />);
  expect(screen.queryByLabelText('Commission review')).toBeNull();
  expect(screen.queryByText('ReferralA')).toBeNull();
  fireEvent.click(screen.getByText('Retry'));
  expect(refetch).toHaveBeenCalledOnce();
  state.list.mockReturnValue({ data, isPlaceholderData: true });
  view.rerender(<AffiliatesAdminPage />);
  expect(screen.queryByText('ReferralA')).toBeNull();
});
it('can leave an emptied last page', () => {
  state.list.mockReturnValue({
    data: {
      browserId: 'staff-session',
      results: [
        {
          id: 'one',
          code: 'ReferralA',
          status: 'active',
          totalEarningsCents: 20,
          commissionPercent: 40,
        },
      ],
      totalPages: 2,
    },
  });
  const view = render(<AffiliatesAdminPage />);
  fireEvent.click(screen.getByText('Next'));
  state.list.mockReturnValue({
    data: { browserId: 'staff-session', results: [], totalPages: 1 },
  });
  view.rerender(<AffiliatesAdminPage />);
  fireEvent.click(screen.getByText('Previous'));
  expect(screen.queryByText('Previous')).toBeNull();
});

it('splits a channel by entry page, keeps anonymous paths private and resets pagination', () => {
  state.report.mockReturnValue({
    data: [
      {
        label: 'Publisher',
        signups: 1,
        guests: 2,
        paidUsers: null,
        conversionRate: null,
        hasMore: true,
        recorded: null,
      },
    ],
  });
  const view = render(<AffiliatesAdminPage />);
  fireEvent.click(screen.getByText('Acquisition report'));
  fireEvent.change(screen.getByLabelText('Group by'), {
    target: { value: 'referrer' },
  });
  fireEvent.click(screen.getByText('Next'));
  expect(state.report).toHaveBeenLastCalledWith(
    expect.objectContaining({ page: 2 }),
    expect.anything()
  );
  fireEvent.click(screen.getByLabelText('Break down by entry page'));
  expect(state.report).toHaveBeenLastCalledWith(
    expect.objectContaining({
      groupBy: 'referrer',
      splitByEntry: true,
      page: 1,
    }),
    expect.anything()
  );
  const row = {
    label: 'Publisher',
    signups: 1,
    guests: 0,
    paidUsers: null,
    conversionRate: null,
    recorded: null,
  };
  state.report.mockReturnValue({
    data: [
      { ...row, entryPage: '/explore' },
      { ...row, entryPage: null },
    ],
  });
  view.rerender(<AffiliatesAdminPage />);
  expect(screen.getAllByText('Publisher')).toHaveLength(2);
  expect(screen.getByText('/explore')).toBeInTheDocument();
  expect(screen.getByText('Unavailable')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Group by'), {
    target: { value: 'landing_page' },
  });
  expect(screen.queryByLabelText('Break down by entry page')).toBeNull();
  expect(screen.queryByText('/explore')).toBeNull();
  expect(state.report).toHaveBeenLastCalledWith(
    expect.objectContaining({ groupBy: 'landing_page', splitByEntry: false }),
    expect.anything()
  );
});

it('requires a separate review before changing a rate and binds it to the displayed value and session', () => {
  render(<AffiliatesAdminPage />);
  fireEvent.click(screen.getByRole('button', { name: /Edit.*Commission/ }));
  const rate = screen.getByRole('spinbutton', { name: /Commission/ });
  const next = screen.getByRole('button', { name: 'Next' });
  for (const value of ['', '-1', '1.5', '101', '40']) {
    fireEvent.change(rate, { target: { value } });
    expect(next).toBeDisabled();
  }
  fireEvent.change(rate, { target: { value: '0' } });
  fireEvent.click(next);
  expect(state.rate).not.toHaveBeenCalled();
  expect(screen.getByText(/40%.*0%/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(state.resetStatus).toHaveBeenCalledOnce();
  expect(state.rate).toHaveBeenCalledWith({
    browserId: 'staff-session',
    id: 'one',
    expectedCommissionPercent: 40,
    commissionPercent: 0,
  });
});
it('closes a pending rate edit when the staff session or displayed partner rate changes', () => {
  const view = render(<AffiliatesAdminPage />);
  const partner = {
    id: 'one',
    code: 'ReferralA',
    status: 'active',
    totalEarningsCents: 20,
    commissionPercent: 40,
  };
  for (const [browserId, commissionPercent] of [
    ['staff-session', 20],
    ['replacement', 20],
  ]) {
    fireEvent.click(screen.getByRole('button', { name: /Edit.*Commission/ }));
    fireEvent.change(screen.getByRole('spinbutton'), {
      target: { value: '100' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeVisible();
    state.list.mockReturnValue({
      data: { browserId, results: [{ ...partner, commissionPercent }] },
    });
    view.rerender(<AffiliatesAdminPage />);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  }
  expect(state.rate).not.toHaveBeenCalled();
});

it.each([{ isFetchedAfterMount: false }, { isPaused: true }])(
  'hides cached staff data until fresh %j',
  (waiting) => {
    const data = {
      browserId: 'old-browser',
      results: [
        {
          id: 'old',
          code: 'PreviousPartner',
          status: 'active',
          commissionPercent: 45,
          totalEarningsCents: 90,
        },
      ],
    };
    state.list.mockReturnValue({ data, ...waiting });
    const view = render(<AffiliatesAdminPage />);
    expect(screen.queryByText('PreviousPartner')).toBeNull();
    expect(screen.queryByText('Check member invites')).toBeNull();
    expect(screen.queryByText('Acquisition report')).toBeNull();
    expect(screen.queryByText('Suspend')).toBeNull();
    state.list.mockReturnValue({ data });
    state.query.mockReturnValue({
      data: { active: true, countersMatch: true, rows: [] },
      ...waiting,
    });
    state.report.mockReturnValue({
      data: [{ label: 'Cached campaign', signups: 1, guests: 1 }],
      ...waiting,
    });
    state.invites.mockReturnValue({
      data: {
        rows: [
          { reference: 'Cached invite', day: '2026-12-17', state: 'account' },
        ],
      },
      ...waiting,
    });
    view.rerender(<AffiliatesAdminPage />);
    for (const name of [
      'Check receipts',
      'Check member invites',
      'Acquisition report',
    ])
      fireEvent.click(screen.getByText(name));
    expect(screen.queryByText(/agree with the journal/)).toBeNull();
    expect(screen.queryByText('Cached campaign')).toBeNull();
    expect(screen.queryByText('Cached invite')).toBeNull();
    state.list.mockReturnValue({ data: { ...data, browserId: 'new-browser' } });
    view.rerender(<AffiliatesAdminPage />);
    expect(screen.queryByLabelText('Commission review')).toBeNull();
    expect(screen.getByText('Check member invites')).toBeVisible();
    expect(screen.getByText('Acquisition report')).toBeVisible();
  }
);

it('does not queue or retry staff edits and clears old failures when filtering', () => {
  render(<AffiliatesAdminPage />);
  for (const kind of ['rate', 'status'])
    expect(state.options).toHaveBeenCalledWith(
      kind,
      expect.objectContaining({
        networkMode: 'always',
        retry: false,
        onSettled: expect.any(Function),
      })
    );
  fireEvent.change(screen.getByLabelText('Status'), {
    target: { value: 'active' },
  });
  expect(state.resetRate).toHaveBeenCalledOnce();
  expect(state.resetStatus).toHaveBeenCalledOnce();
});
