import '@testing-library/jest-dom/vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { StaffWallet } from '@/app/dashboard/(panel)/settings/billing/components/StaffWallet';

const api = vi.hoisted(() => ({
  add: vi.fn(),
  debit: vi.fn(),
  read: vi.fn(),
  refetch: vi.fn(),
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (s: string) => s,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      client: {
        billing: {
          addTokens: { mutate: api.add },
          deductTokens: { mutate: api.debit },
        },
      },
    }),
    billing: { reviewWallet: { useQuery: api.read } },
  },
}));
const data = {
  organizationId: crypto.randomUUID(),
  browserId: 'test-session',
  purchased: 7,
  plan: 3,
  name: 'Private customer',
  revision: 'a'.repeat(64),
  receiptScope: 'scope',
  adjustments: [],
};
beforeEach(() => {
  api.read.mockReturnValue({ data, refetch: api.refetch });
});
afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.resetAllMocks();
});
const click = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }));
function enter() {
  const view = render(<StaffWallet />);
  expect(api.read).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Organization ID'), {
    target: { value: data.organizationId },
  });
  click('Search');
  expect(api.read).toHaveBeenCalledWith(
    { organizationId: data.organizationId },
    expect.objectContaining({ retry: false, gcTime: 0 })
  );
  return view;
}
function fill() {
  fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '4' } });
  fireEvent.change(screen.getByLabelText('Reason'), {
    target: { value: '  ticket  ' },
  });
  click('Review adjustment');
}
it('reviews the exact account and discards a confirmation after a different owner revision or access loss', () => {
  const view = enter();
  fill();
  expect(screen.getByText('Confirm adjustment')).toBeVisible();
  expect(api.add).not.toHaveBeenCalled();
  api.read.mockReturnValue({ data: { ...data, revision: 'b'.repeat(64) } });
  view.rerender(<StaffWallet />);
  expect(screen.queryByText('Confirm adjustment')).toBeNull();
  expect(screen.getByLabelText('Reason')).toHaveValue('');
  fill();
  api.read.mockReturnValue({
    data,
    isError: true,
    error: { message: 'unfiltered report' },
  });
  view.rerender(<StaffWallet />);
  expect(screen.queryByText('Private customer')).toBeNull();
  expect(screen.queryByText('Confirm adjustment')).toBeNull();
  expect(screen.getByRole('alert')).not.toHaveTextContent('unfiltered report');
  expect(api.add).not.toHaveBeenCalled();
});
it('submits one reviewed permanent credit and checks the ledger without retry after an interrupted response', async () => {
  api.add.mockRejectedValue(new Error('raw response'));
  const view = enter();
  fill();
  click('Confirm adjustment');
  await screen.findByRole('alert');
  expect(api.add).toHaveBeenCalledTimes(1);
  expect(api.add).toHaveBeenCalledWith({
    amount: 4,
    browserId: data.browserId,
    organizationId: data.organizationId,
    expectedRevision: data.revision,
    requestId: expect.any(String),
    reason: 'ticket',
    bucket: 'purchased',
  });
  expect(api.refetch).toHaveBeenCalledOnce();
  const { requestId } = api.add.mock.calls[0]?.[0];
  expect(screen.getByRole('alert')).toHaveTextContent(requestId);
  expect(screen.queryByText('Review adjustment')).toBeNull();
  expect(window.sessionStorage.getItem('wallet-adjustment:scope')).toBe(
    requestId
  );
  expect(JSON.stringify(window.sessionStorage)).not.toMatch(
    /ticket|Private customer|test-session/
  );
  view.unmount();
  api.read.mockClear();
  const resumed = enter();
  expect(screen.getByRole('alert')).toHaveTextContent(requestId);
  expect(screen.queryByText('Review adjustment')).toBeNull();
  expect(api.read).toHaveBeenCalledWith(
    { organizationId: data.organizationId, requestId },
    expect.objectContaining({ enabled: true })
  );
  api.read.mockReturnValue({
    refetch: api.refetch,
    data: {
      ...data,
      recordedRequest: requestId,
      revision: 'b'.repeat(64),
      adjustments: [{ id: requestId, amount: 4, createdAt: new Date() }],
    },
  });
  resumed.rerender(<StaffWallet />);
  expect(window.sessionStorage.getItem('wallet-adjustment:scope')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('Adjustment recorded.');
  expect(api.add).toHaveBeenCalledOnce();
});
it('rejects invalid debits and cancellation before submitting a reviewed debit without a bucket', async () => {
  enter();
  fireEvent.change(screen.getByRole('combobox'), {
    target: { value: 'debit' },
  });
  expect(screen.getByText('Plan tokens are deducted first.')).toBeVisible();
  for (const amount of ['11', '0', '1.2', '-4']) {
    fireEvent.change(screen.getByLabelText('Amount'), {
      target: { value: amount },
    });
    fireEvent.change(screen.getByLabelText('Reason'), {
      target: { value: 'case' },
    });
    expect(screen.getByText('Review adjustment')).toBeDisabled();
  }
  fill();
  click('Cancel');
  expect(api.debit).not.toHaveBeenCalled();
  click('Review adjustment');
  click('Confirm adjustment');
  await waitFor(() => expect(api.refetch).toHaveBeenCalledOnce());
  expect(api.debit).toHaveBeenCalledOnce();
  expect(api.debit.mock.calls[0]?.[0]).not.toHaveProperty('bucket');
  expect(api.add).not.toHaveBeenCalled();
});

it('clears only a definite server refusal and requires a fresh review after a stale quote', async () => {
  api.add.mockRejectedValue({
    data: { code: 'CONFLICT' },
    message: 'raw private error',
  });
  enter();
  fill();
  click('Confirm adjustment');
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Manual review required.'
  );
  expect(window.sessionStorage.getItem('wallet-adjustment:scope')).toBeNull();
  expect(screen.getByLabelText('Reason')).toHaveValue('');
  expect(screen.getByText('Review adjustment')).toBeDisabled();
  expect(api.refetch).toHaveBeenCalledOnce();
  expect(api.add).toHaveBeenCalledOnce();
});
