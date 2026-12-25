import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import AffiliatesPage from '@/app/(public)/account/affiliates/page';

const state = vi.hoisted(() => ({
  user: 'first',
  locale: 'en',
  browser: 'one',
  query: vi.fn(),
  mutate: vi.fn(),
}));
vi.mock('@/core/hooks/useLocale', () => ({ useLocale: () => state.locale }));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: { user: { id: state.user }, session: { id: state.browser } },
  }),
}));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (text: string) => text,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({}),
    affiliates: {
      getStats: { useQuery: state.query },
      register: { useMutation: () => ({ mutate: state.mutate }) },
    },
  },
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  state.browser = 'one';
  state.user = 'first';
  state.locale = 'en';
  vi.unstubAllGlobals();
});
const affiliate = {
  userId: 'first',
  code: 'test+code',
  status: 'active',
  totalEarningsCents: 1000,
  commissionPercent: 20,
  totalReferrals: 1,
};
it('describes first sale credit, binds enrollment to the displayed account and never offers it on a failed read', () => {
  state.query.mockReturnValue({ data: null });
  const view = render(<AffiliatesPage />);
  expect(screen.getByText(/first eligible purchase/)).toBeVisible();
  fireEvent.click(screen.getByText('Join Affiliate Program'));
  expect(state.mutate).toHaveBeenCalledWith({ owner: 'first' });
  const refetch = vi.fn();
  state.query.mockReturnValue({ data: null, error: Error('offline'), refetch });
  view.rerender(<AffiliatesPage />);
  expect(screen.queryByText('Join Affiliate Program')).toBeNull();
  fireEvent.click(screen.getByText('Retry'));
  expect(refetch).toHaveBeenCalledOnce();
});
it('hides withdrawn and stale links and only reports a successful clipboard write after confirmation', async () => {
  const writeText = vi
    .fn()
    .mockRejectedValueOnce(Error('denied'))
    .mockResolvedValueOnce(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  state.query.mockReturnValue({ data: { affiliate, programEnabled: true } });
  const view = render(<AffiliatesPage />);
  fireEvent.click(screen.getByText('Copy'));
  expect(await screen.findByText(/Could not copy/)).toBeVisible();
  expect(writeText).toHaveBeenCalledWith(
    window.location.origin + '/?ref=test%2Bcode'
  );
  fireEvent.click(screen.getByText('Copy'));
  expect(await screen.findByText('Copied!')).toBeVisible();
  state.query.mockReturnValue({
    data: {
      programEnabled: true,
      affiliate: { ...affiliate, status: 'suspended' },
    },
  });
  view.rerender(<AffiliatesPage />);
  expect(screen.queryByText(/test%2Bcode/)).toBeNull();
  expect(screen.queryByText('Copied!')).toBeNull();
  expect(screen.getByText(/inactive/)).toBeVisible();
  state.query.mockReturnValue({
    data: { affiliate, programEnabled: true },
    error: Error('denied'),
  });
  view.rerender(<AffiliatesPage />);
  expect(screen.queryByText(/test%2Bcode/)).toBeNull();
  state.user = 'other';
  state.query.mockReturnValue({ data: { affiliate, programEnabled: true } });
  view.rerender(<AffiliatesPage />);
  expect(state.query).toHaveBeenLastCalledWith(
    { owner: 'other' },
    expect.objectContaining({ gcTime: 0 })
  );
  expect(screen.queryByText(/test%2Bcode/)).toBeNull();
  expect(screen.queryByText(/10\.00/)).toBeNull();
});

it('shows existing earnings without an active link or new enrollment when paused', () => {
  state.query.mockReturnValue({ data: { affiliate, programEnabled: false } });
  const view = render(<AffiliatesPage />);
  expect(screen.getByText(/10\.00/)).toBeVisible();
  expect(screen.queryByText('Copy')).toBeNull();
  state.query.mockReturnValue({
    data: null,
    error: { data: { code: 'PRECONDITION_FAILED' } },
  });
  view.rerender(<AffiliatesPage />);
  expect(screen.getByText(/Inactive/)).toBeVisible();
  expect(screen.queryByText('Join Affiliate Program')).toBeNull();
});

it('waits for the new login and discards copied state across replacement and account changes', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const data = { affiliate, programEnabled: true };
  state.query.mockReturnValue({ data, isFetchedAfterMount: false });
  const view = render(<AffiliatesPage />);
  expect(screen.queryByText(/10\.00/)).toBeNull();
  expect(screen.queryByText('Copy')).toBeNull();
  state.query.mockReturnValue({ data, isFetchedAfterMount: true });
  view.rerender(<AffiliatesPage />);
  fireEvent.click(screen.getByText('Copy'));
  expect(await screen.findByText('Copied!')).toBeVisible();
  state.browser = 'two';
  view.rerender(<AffiliatesPage />);
  expect(screen.getByText('Copy')).toBeVisible();
  fireEvent.click(screen.getByText('Copy'));
  expect(await screen.findByText('Copied!')).toBeVisible();
  state.query.mockReturnValue({
    data: { ...data, affiliate: { ...affiliate, code: 'new-link' } },
    isFetchedAfterMount: true,
    isFetching: true,
  });
  view.rerender(<AffiliatesPage />);
  expect(screen.getByText('Copy')).toBeDisabled();
  expect(screen.queryByText('Copied!')).toBeNull();
  state.browser = '';
  view.rerender(<AffiliatesPage />);
  expect(screen.queryByText(/10\.00/)).toBeNull();
  expect(screen.getByRole('alert')).toBeVisible();
});
it('does not enroll on a stale or refreshing account result', () => {
  state.query.mockReturnValue({ data: null, isFetchedAfterMount: false });
  const view = render(<AffiliatesPage />);
  expect(screen.queryByText('Join Affiliate Program')).toBeNull();
  state.query.mockReturnValue({
    data: null,
    isFetchedAfterMount: true,
    isFetching: true,
  });
  view.rerender(<AffiliatesPage />);
  expect(screen.getByText('Join Affiliate Program')).toBeDisabled();
  expect(state.mutate).not.toHaveBeenCalled();
});

it('formats USD, dates and rates in the interface language and hides internal status values', () => {
  state.locale = 'de';
  const date = new Date(2026, 1, 18, 12);
  state.query.mockReturnValue({
    data: {
      affiliate,
      programEnabled: true,
      referrals: ['converted', 'pending', 'internal-only'].map((status) => ({
        id: status,
        createdAt: date,
        status,
      })),
    },
  });
  render(<AffiliatesPage />);
  expect(screen.getByText(/10,00/)).toHaveTextContent(/10,00.*\$/);
  expect(screen.getByText(/20\s+%/)).toBeVisible();
  expect(screen.getAllByText('18.2.2026')).toHaveLength(3);
  for (const label of ['Pending', 'Conversion', 'Unknown'])
    expect(screen.getByText(label)).toBeVisible();
  expect(screen.queryByText('internal-only')).toBeNull();
});
