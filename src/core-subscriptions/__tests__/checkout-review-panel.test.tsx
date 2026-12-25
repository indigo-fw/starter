import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { CheckoutReviewPanel } from '@/core-subscriptions/components/CheckoutReviewPanel';

const state = vi.hoisted(() => ({
  browserId: 'shown',
  result: null as { inspection: string } | null,
  reference: 'cs_synthetic' as string | null,
  providerId: 'stripe',
  pending: false,
  placeholder: false,
  fetching: false,
  queryError: null as { message: string } | null,
  options: vi.fn(),
  reset: vi.fn(),
  erased: false,
  recoveryBlocked: false,
  erasedRecoveryAvailable: false,
  error: null as { message: string; data?: { code: string } } | null,
  mutation: vi.fn(),
  query: vi.fn(),
  refetch: vi.fn(),
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (text: string) => text,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    billing: {
      listCheckoutReviews: {
        useQuery: (input: unknown) => {
          state.query(input);
          return {
            data: {
              browserId: state.browserId,
              rows: [
                {
                  id: '11111111-1111-4111-8111-111111111111',
                  organizationId: '22222222-2222-4222-8222-222222222222',
                  organizationName: 'Synthetic buyer',
                  providerId: state.providerId,
                  providerReference: state.reference,
                  erased: state.erased,
                  recoveryBlocked: state.recoveryBlocked,
                  erasedRecoveryAvailable: state.erasedRecoveryAvailable,
                  kind: 'token_pack',
                  packId: 'small',
                  planId: null,
                  interval: null,
                  status: 'pending',
                  paymentStatus: 'unknown',
                  expectedAllowance: 1000,
                  allowanceCredited: false,
                  createdAt: new Date(),
                  lastInspectionAt: null,
                  lastInspectionState: null,
                },
              ],
              total: 1,
              page: 1,
              pageSize: 25,
            },
            isLoading: false,
            isPlaceholderData: state.placeholder,
            isFetching: state.fetching,
            error: state.queryError,
            refetch: state.refetch,
          };
        },
      },
      reconcileCheckout: {
        useMutation: (options: unknown) => {
          state.options(options);
          return {
            reset: state.reset,
            mutate: state.mutation,
            isPending: state.pending,
            error: state.error,
            variables: { browserId: 'shown' },
            data: state.result,
          };
        },
      },
    },
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
  state.browserId = 'shown';
  state.result = null;
  state.reference = 'cs_synthetic';
  state.providerId = 'stripe';
  state.pending = false;
  state.queryError = null;
  state.placeholder = false;
  state.fetching = false;
  state.erased = false;
  state.recoveryBlocked = false;
  state.erasedRecoveryAvailable = false;
  state.error = null;
});
afterEach(cleanup);
it('keeps the separate notice inbox closed until requested', () => {
  render(<CheckoutReviewPanel />);
  expect(
    screen
      .getByRole('button', { name: 'Refunds and disputes' })
      .getAttribute('aria-expanded')
  ).toBe('false');
});
it('shows erased review as payment-only and gives no recovery action without a retained reference', () => {
  state.erased = true;
  state.erasedRecoveryAvailable = true;
  const view = render(<CheckoutReviewPanel />);
  expect(screen.queryByText('Synthetic buyer')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Inspect payment only' }));
  expect(state.mutation).toHaveBeenCalledWith({
    browserId: 'shown',
    id: '11111111-1111-4111-8111-111111111111',
  });
  state.reference = null;
  state.erasedRecoveryAvailable = false;
  view.rerender(<CheckoutReviewPanel />);
  expect(screen.getByText('Separate financial review required')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /inspect/i })).toBeNull();
});
it('shows independent payment and credit facts and never recovers automatically', () => {
  render(<CheckoutReviewPanel />);
  expect(screen.getByRole('cell', { name: /Payment:\s*unknown/ })).toBeTruthy();
  expect(
    screen.getByRole('cell', { name: /Tokens credited:\s*No/ })
  ).toBeTruthy();
  expect(screen.getByText('cs_synthetic')).toBeTruthy();
  expect(state.mutation).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Inspect and recover' }));
  expect(state.mutation).toHaveBeenCalledWith({
    browserId: 'shown',
    id: '11111111-1111-4111-8111-111111111111',
  });
});
it('lets the operator supply only a missing reference, without editable paid or credited flags', () => {
  state.reference = null;
  render(<CheckoutReviewPanel />);
  fireEvent.change(screen.getByLabelText('Processor checkout reference'), {
    target: { value: 'cs_verified' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Inspect and recover' }));
  expect(state.mutation).toHaveBeenCalledWith({
    browserId: 'shown',
    id: '11111111-1111-4111-8111-111111111111',
    providerReference: 'cs_verified',
  });
  expect(
    screen.queryByRole('button', { name: /mark paid|reset|release/i })
  ).toBeNull();
});
it('adds a separate crypto payment lookup without replacing the stored order reference', () => {
  state.providerId = 'nowpayments';
  state.reference = '22222222-2222-4222-8222-222222222222';
  render(<CheckoutReviewPanel />);
  fireEvent.change(
    screen.getByLabelText(
      'NOWPayments payment ID (optional if already recorded)'
    ),
    { target: { value: '12345' } }
  );
  fireEvent.click(screen.getByRole('button', { name: 'Inspect and recover' }));
  expect(state.mutation).toHaveBeenCalledWith({
    browserId: 'shown',
    id: '11111111-1111-4111-8111-111111111111',
    paymentReference: '12345',
  });
});
it('disables recovery while it runs and displays a safe failure', () => {
  state.pending = true;
  state.error = { message: 'Verified payment needs financial review' };
  render(<CheckoutReviewPanel />);
  expect(screen.getByRole('alert').textContent).toBe(
    'Separate financial review required'
  );
  fireEvent.click(screen.getByRole('button', { name: 'Inspect and recover' }));
  expect(state.mutation).not.toHaveBeenCalled();
});

it.each(['FORBIDDEN', 'UNAUTHORIZED', 'query'])(
  'hides cached buyers and recovery actions after %s',
  (reason) => {
    const view = render(<CheckoutReviewPanel />);
    expect(screen.getByText('Synthetic buyer')).toBeTruthy();
    if (reason === 'query')
      state.queryError = { message: 'raw query diagnostic' };
    else
      state.error = {
        message: 'raw recovery diagnostic',
        data: { code: reason },
      };
    view.rerender(<CheckoutReviewPanel />);
    expect(screen.getByRole('alert').textContent).toBe(
      'Payment review is unavailable.'
    );
    expect(screen.queryByText('Synthetic buyer')).toBeNull();
    expect(screen.queryByText('cs_synthetic')).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Inspect and recover' })
    ).toBeNull();
    expect(screen.queryByText(/raw .* diagnostic/)).toBeNull();
    expect(state.mutation).not.toHaveBeenCalled();
  }
);
it('does not resubmit a form during the mandatory refresh', async () => {
  state.fetching = true;
  render(<CheckoutReviewPanel />);
  const form = screen
    .getByRole('button', { name: 'Inspect and recover' })
    .closest('form');
  if (!form) throw Error('Missing fixture form');
  fireEvent.submit(form);
  expect(state.mutation).not.toHaveBeenCalled();
  expect(state.options).toHaveBeenLastCalledWith(
    expect.objectContaining({ retry: false, networkMode: 'always', gcTime: 0 })
  );
  const promise = Promise.resolve();
  state.refetch.mockReturnValue(promise);
  await state.options.mock.calls
    .at(-1)?.[0]
    .onSettled(undefined, null, { browserId: 'shown' });
  expect(state.refetch).toHaveBeenCalledOnce();
});

it('withdraws the recovery form for held checkouts without implying erasure', () => {
  const view = render(<CheckoutReviewPanel />);
  expect(screen.getByRole('button', { name: /inspect/i })).toBeTruthy();
  state.recoveryBlocked = true;
  view.rerender(<CheckoutReviewPanel />);
  expect(screen.getByText('Separate financial review required')).toBeTruthy();
  expect(screen.queryByText('Erased account')).toBeNull();
  expect(screen.queryByRole('button', { name: /inspect/i })).toBeNull();
  expect(state.mutation).not.toHaveBeenCalled();
});

it('discards unsent references as soon as the checkout is held', () => {
  state.reference = null;
  const view = render(<CheckoutReviewPanel />);
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'cs_old_reference' },
  });
  state.recoveryBlocked = true;
  view.rerender(<CheckoutReviewPanel />);
  expect(screen.queryByRole('textbox')).toBeNull();
  state.recoveryBlocked = false;
  view.rerender(<CheckoutReviewPanel />);
  expect(screen.getByRole('textbox').getAttribute('value')).toBe('');
  expect(state.mutation).not.toHaveBeenCalled();
});

it('hides a previous browser inspection and ignores its late failure after login changes', () => {
  state.result = { inspection: 'synthetic-inspection' };
  const view = render(<CheckoutReviewPanel />);
  expect(screen.getByRole('status').textContent).toContain(
    'synthetic-inspection'
  );
  state.browserId = 'replacement';
  view.rerender(<CheckoutReviewPanel />);
  expect(screen.queryByText(/synthetic-inspection/)).toBeNull();
  state.result = null;
  state.error = { message: 'old', data: { code: 'FORBIDDEN' } };
  view.rerender(<CheckoutReviewPanel />);
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Inspect and recover' }));
  expect(state.mutation).toHaveBeenCalledWith(
    expect.objectContaining({ browserId: 'replacement' })
  );
});

it('removes placeholder results and never repeats inspection for a new browser', async () => {
  state.result = { inspection: 'previous-inspection' };
  const page = render(<CheckoutReviewPanel />);
  const old = state.options.mock.calls.at(-1)?.[0];
  state.placeholder = true;
  page.rerender(<CheckoutReviewPanel />);
  expect(screen.queryByText('Synthetic buyer')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  expect(
    screen.queryByRole('button', { name: 'Inspect and recover' })
  ).toBeNull();
  state.placeholder = false;
  state.browserId = 'replacement';
  page.rerender(<CheckoutReviewPanel />);
  await old.onSettled(undefined, null, { browserId: 'shown' });
  expect(state.refetch).not.toHaveBeenCalled();
});
it('never carries an invisible crypto payment reference into a card inspection', () => {
  state.providerId = 'nowpayments';
  const page = render(<CheckoutReviewPanel />);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '54321' } });
  state.providerId = 'stripe';
  page.rerender(<CheckoutReviewPanel />);
  fireEvent.click(screen.getByText('Inspect and recover'));
  expect(state.mutation).toHaveBeenCalledOnce();
  expect(state.mutation.mock.calls[0]?.[0]).not.toHaveProperty(
    'paymentReference'
  );
});
