import { PaymentReviewInbox } from '../components/PaymentReviewInbox';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  query: vi.fn(),
  mutate: vi.fn(),
  reset: vi.fn(),
  placeholder: false,
  error: false,
  denial: '' as string,
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (text: string) => text,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({ billing: { paymentInbox: { invalidate: vi.fn() } } }),
    billing: {
      paymentInbox: {
        useQuery: (input: { acknowledged: boolean }) => {
          state.query(input);
          return {
            isPlaceholderData: state.placeholder,
            error: state.error ? { message: 'no access' } : null,
            data: {
              browserId: 'shown',
              items: [
                {
                  id: 'one',
                  revision: 4,
                  provider: 'stripe',
                  account: 'platform',
                  event: 'evt_example',
                  charge: 'ch_example',
                  payment: 'pi_example',
                  dispute: null,
                  status: null,
                  kind: 'charge.refunded',
                  amount: 250,
                  original: 900,
                  currency: 'USD',
                  occurred: '2026-01-03',
                  acknowledged: input.acknowledged ? '2026-01-04' : null,
                },
              ],
              next: 'page2',
            },
          };
        },
      },
      reviewPaymentNotice: {
        useMutation: () => ({
          mutate: state.mutate,
          reset: state.reset,
          error: state.denial ? { data: { code: state.denial } } : null,
        }),
      },
    },
  },
}));
beforeEach(() => {
  state.placeholder = false;
  state.error = false;
  state.denial = '';
  vi.clearAllMocks();
});
afterEach(cleanup);
it('filters, pages, acknowledges and reopens only the displayed notice revision', () => {
  render(<PaymentReviewInbox browserId="shown" />);
  expect(state.query).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Refunds and disputes'));
  expect(state.query).toHaveBeenLastCalledWith({
    browserId: 'shown',
    acknowledged: false,
    environment: 'live',
  });
  expect(screen.getByText(/USD 250.*900/)).toBeTruthy();
  expect(
    screen.getByRole('option', { name: 'Live payments' }).getAttribute('value')
  ).toBe('live');
  expect(
    screen.getByRole('option', { name: 'Test payments' }).getAttribute('value')
  ).toBe('test');
  fireEvent.click(screen.getByText('Older notices'));
  expect(state.query).toHaveBeenLastCalledWith(
    expect.objectContaining({ after: 'page2' })
  );
  fireEvent.change(screen.getByLabelText('Environment'), {
    target: { value: 'test' },
  });
  fireEvent.change(screen.getByLabelText('Exact charge ID'), {
    target: { value: 'ch_example' },
  });
  fireEvent.click(screen.getByText('Filter'));
  expect(state.query).toHaveBeenLastCalledWith({
    browserId: 'shown',
    acknowledged: false,
    environment: 'test',
    charge: 'ch_example',
    after: undefined,
  });
  fireEvent.click(screen.getByText('Mark reviewed'));
  expect(state.mutate).toHaveBeenCalledWith({
    id: 'one',
    browserId: 'shown',
    revision: 4,
    environment: 'test',
    acknowledged: true,
  });
  fireEvent.click(screen.getByLabelText('Show reviewed notices'));
  fireEvent.click(screen.getByText('Reopen notice'));
  expect(state.mutate).toHaveBeenLastCalledWith({
    id: 'one',
    browserId: 'shown',
    revision: 4,
    environment: 'test',
    acknowledged: false,
  });
});
it('hides cached payment data and controls on loss of access', () => {
  const ui = render(<PaymentReviewInbox browserId="shown" />);
  fireEvent.click(screen.getByText('Refunds and disputes'));
  expect(screen.getByText(/ch_example/)).toBeTruthy();
  state.error = true;
  ui.rerender(<PaymentReviewInbox browserId="shown" />);
  expect(screen.queryByText(/ch_example/)).toBeNull();
  expect(screen.queryByText('Mark reviewed')).toBeNull();
  expect(screen.getByRole('alert')).toBeTruthy();
});

it.each(['FORBIDDEN', 'UNAUTHORIZED'])(
  'keeps the previous buyer and exact charge filter hidden after %s',
  (code) => {
    const ui = render(<PaymentReviewInbox browserId="shown" />);
    fireEvent.click(screen.getByText('Refunds and disputes'));
    fireEvent.change(screen.getByLabelText('Exact charge ID'), {
      target: { value: 'ch_example' },
    });
    state.denial = code;
    ui.rerender(<PaymentReviewInbox browserId="shown" />);
    expect(screen.queryByText(/ch_example/)).toBeNull();
    expect(screen.queryByDisplayValue('ch_example')).toBeNull();
    expect(screen.queryByText('Mark reviewed')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
  }
);

it('clears the previous charge search on a staff browser switch and rejects stale rows', () => {
  const view = render(<PaymentReviewInbox browserId="shown" />);
  fireEvent.click(screen.getByText('Refunds and disputes'));
  fireEvent.change(screen.getByLabelText('Exact charge ID'), {
    target: { value: 'ch_previous' },
  });
  fireEvent.click(screen.getByText('Filter'));
  expect(state.query).toHaveBeenLastCalledWith(
    expect.objectContaining({ browserId: 'shown', charge: 'ch_previous' })
  );
  view.rerender(<PaymentReviewInbox browserId="different" />);
  expect(screen.queryByDisplayValue('ch_previous')).toBeNull();
  expect(screen.queryByText(/ch_example/)).toBeNull();
  expect(
    screen
      .getByRole('button', { name: 'Refunds and disputes' })
      .getAttribute('aria-expanded')
  ).toBe('false');
  fireEvent.click(screen.getByText('Refunds and disputes'));
  expect(state.query).toHaveBeenLastCalledWith(
    expect.objectContaining({
      browserId: 'different',
      charge: undefined,
      after: undefined,
    })
  );
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.queryByText(/ch_example/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Mark reviewed' })).toBeNull();
  expect(state.mutate).not.toHaveBeenCalled();
});

it('does not present a previous filter result as a current refund', () => {
  const page = render(<PaymentReviewInbox browserId="shown" />);
  fireEvent.click(screen.getByText('Refunds and disputes'));
  state.placeholder = true;
  page.rerender(<PaymentReviewInbox browserId="shown" />);
  expect(screen.queryByText(/ch_example/)).toBeNull();
  expect(screen.queryByText('Mark reviewed')).toBeNull();
  expect(state.mutate).not.toHaveBeenCalled();
});
