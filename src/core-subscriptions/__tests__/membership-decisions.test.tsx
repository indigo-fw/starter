import { MembershipDecisions } from '../components/MembershipDecisions';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  query: vi.fn(),
  save: vi.fn(),
  options: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (s: string) => s,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      billing: {
        getTokenBalance: { invalidate: m.refresh },
        getCustomerBillingState: { invalidate: m.refresh },
        getMembershipHistory: { invalidate: m.refresh },
      },
    }),
    billing: {
      membershipTerms: { useQuery: m.query },
      decideMembership: {
        useMutation: (options: unknown) => {
          m.options(options);
          return { mutate: m.save };
        },
      },
    },
  },
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
const data = {
  price: 1000,
  currency: 'usd',
  nextInterval: 'monthly',
  end: '2026-03-04T00:00:00Z',
  quote: 'sample',
  alternatives: [],
  renewable: true,
  canceled: false,
  bonus: 1000,
  discountPrice: 500,
};
it('lets a member cancel directly or choose a separate offer and never sends an amount', () => {
  m.query.mockReturnValue({ data, isFetchedAfterMount: true });
  render(<MembershipDecisions />);
  fireEvent.click(screen.getByText('Cancel renewal'));
  expect(m.save).not.toHaveBeenCalled();
  expect(screen.getByText(/USD 5.00/)).toBeTruthy();
  fireEvent.click(screen.getByText('Confirm cancellation'));
  expect(m.save).toHaveBeenCalledWith({
    action: 'cancel',
    quote: 'sample',
    id: expect.any(String),
  });
});
it('submits optional feedback only with cancellation and clears it on a fresh review', () => {
  m.query.mockReturnValue({ data, isFetchedAfterMount: true });
  render(<MembershipDecisions />);
  const open = () => {
    fireEvent.click(screen.getByText('Cancel renewal'));
    fireEvent.click(screen.getByText('Why are you leaving?'));
  };
  open();
  fireEvent.change(screen.getByLabelText('Reason'), {
    target: { value: 'technical_issues' },
  });
  fireEvent.change(screen.getByLabelText('Tell us more (optional)...'), {
    target: { value: ' Private example ' },
  });
  fireEvent.click(screen.getByText('Go back'));
  expect(m.save).not.toHaveBeenCalled();
  open();
  expect(screen.getByLabelText('Reason')).toHaveProperty('value', '');
  expect(screen.getByLabelText('Tell us more (optional)...')).toHaveProperty(
    'value',
    ''
  );
  fireEvent.change(screen.getByLabelText('Reason'), {
    target: { value: 'too_expensive' },
  });
  fireEvent.change(screen.getByLabelText('Tell us more (optional)...'), {
    target: { value: ' Example ' },
  });
  fireEvent.click(screen.getByText(/Keep renewal and receive tokens/));
  expect(m.save.mock.calls[0]?.[0]).not.toHaveProperty('feedback');
  fireEvent.click(screen.getByText('Why are you leaving?'));
  fireEvent.click(screen.getByText('Confirm cancellation'));
  expect(m.save.mock.calls[1]?.[0]).not.toHaveProperty('feedback');
  fireEvent.click(screen.getByText('Why are you leaving?'));
  fireEvent.click(screen.getByText('Confirm cancellation'));
  expect(m.save).toHaveBeenLastCalledWith({
    action: 'cancel',
    quote: data.quote,
    id: expect.any(String),
    feedback: { reason: 'too_expensive', note: 'Example' },
  });
});

it('hides offers on a failed renewal and stale controls on failed refresh', () => {
  m.query.mockReturnValue({
    isFetchedAfterMount: true,
    data: { ...data, bonus: null, discountPrice: null, renewable: false },
  });
  const view = render(<MembershipDecisions />);
  fireEvent.click(screen.getByText('Cancel renewal'));
  expect(screen.queryByText(/Keep renewal/)).toBeNull();
  expect(screen.getByText('Confirm cancellation')).toBeTruthy();
  m.query.mockReturnValue({ data, error: Error('denied') });
  view.rerender(<MembershipDecisions />);
  expect(screen.queryByText('Confirm cancellation')).toBeNull();
});

it('quotes a single discounted return without automatic resumption or a bonus', () => {
  m.query.mockReturnValue({
    isFetchedAfterMount: true,
    data: { ...data, canceled: true, bonus: null },
  });
  render(<MembershipDecisions />);
  expect(m.save).not.toHaveBeenCalled();
  expect(screen.queryByText('Resume renewal')).toBeNull();
  fireEvent.click(
    screen.getByRole('button', { name: /Resume with a discount.*USD 5.00/ })
  );
  expect(m.save).toHaveBeenCalledWith({
    id: expect.any(String),
    action: 'discount',
    quote: data.quote,
  });
});
it('keeps normal resumption when the offer has been consumed and hides all renewal changes while held', () => {
  m.query.mockReturnValue({
    isFetchedAfterMount: true,
    data: { ...data, canceled: true, bonus: null, discountPrice: null },
  });
  const view = render(<MembershipDecisions />);
  expect(screen.getByText('Resume renewal')).toBeTruthy();
  m.query.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      ...data,
      canceled: true,
      renewable: false,
      bonus: null,
      discountPrice: null,
    },
  });
  view.rerender(<MembershipDecisions />);
  expect(screen.queryByRole('button')).toBeNull();
});

it('shows pending retries after suspension with cancellation but no offers or access promise', () => {
  const pendingRetry = '2026-03-08T11:00:00.000Z';
  m.query.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      ...data,
      failedRenewal: true,
      accessSuspended: true,
      pendingRetry,
      renewable: false,
    },
  });
  const view = render(<MembershipDecisions />);
  expect(screen.getByText(/Premium access is suspended/)).toBeTruthy();
  expect(screen.queryByText(/Current period ends/)).toBeNull();
  expect(view.container.querySelector('time')?.dateTime).toBe(pendingRetry);
  fireEvent.click(screen.getByText('Cancel renewal'));
  expect(screen.queryByText('Why are you leaving?')).toBeNull();
  expect(screen.queryByText(/Keep renewal/)).toBeNull();
  fireEvent.click(screen.getByText('Confirm cancellation'));
  expect(m.save).toHaveBeenCalledWith({
    id: expect.any(String),
    action: 'cancel',
    quote: data.quote,
  });
  m.query.mockReturnValue({
    isFetchedAfterMount: true,
    data: { ...data, failedRenewal: true, canceled: true, renewable: false },
  });
  view.rerender(<MembershipDecisions />);
  expect(screen.queryByText(/Next scheduled retry/)).toBeNull();
  expect(screen.queryByText(/Cancel renewal/)).toBeNull();
});

it('does not present a cached agreement while a new browser is loading', () => {
  m.query.mockReturnValue({
    data,
    isFetchedAfterMount: false,
    isFetching: true,
  });
  const page = render(<MembershipDecisions />);
  expect(screen.queryByText('Cancel renewal')).toBeNull();
  m.query.mockReturnValue({
    data,
    isFetchedAfterMount: true,
    isPlaceholderData: true,
  });
  page.rerender(<MembershipDecisions />);
  expect(screen.queryByText('Cancel renewal')).toBeNull();
});

it('does not resume a delayed agreement decision or refresh an unrelated login', async () => {
  const refetch = vi.fn();
  m.query.mockReturnValue({ data, isFetchedAfterMount: true, refetch });
  const view = render(<MembershipDecisions />);
  const options = m.options.mock.calls.at(-1)?.[0];
  expect(options).toMatchObject({ retry: false, networkMode: 'always' });
  await options.onSettled();
  expect(refetch).toHaveBeenCalledOnce();
  expect(m.refresh).toHaveBeenCalledTimes(3);
  view.unmount();
  await options.onSettled();
  expect(refetch).toHaveBeenCalledOnce();
  expect(m.refresh).toHaveBeenCalledTimes(3);
});
it('requires a new review after losing current membership terms', () => {
  m.query.mockReturnValue({ data, isFetchedAfterMount: true });
  const view = render(<MembershipDecisions />);
  fireEvent.click(screen.getByText('Cancel renewal'));
  expect(screen.getByText('Confirm cancellation')).toBeTruthy();
  m.query.mockReturnValue({
    data,
    isFetchedAfterMount: true,
    error: Error('unavailable'),
  });
  view.rerender(<MembershipDecisions />);
  m.query.mockReturnValue({ data, isFetchedAfterMount: true });
  view.rerender(<MembershipDecisions />);
  expect(screen.queryByText('Confirm cancellation')).toBeNull();
  expect(screen.getByText('Cancel renewal')).toBeTruthy();
  expect(m.save).not.toHaveBeenCalled();
});
