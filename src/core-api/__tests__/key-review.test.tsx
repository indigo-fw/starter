import { KeyReview } from '../components/KeyReview';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  mutate: vi.fn(),
  read: vi.fn(),
  issue: vi.fn(),
  issued: undefined as { key: string } | undefined,
  error: false,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({}),
    apiKeys: {
      adminIssue: {
        useMutation: () => ({
          mutate: state.issue,
          reset: vi.fn(),
          data: state.issued,
        }),
      },
      adminListKeys: { useQuery: state.read },
      adminRevoke: {
        useMutation: () => ({
          mutate: state.mutate,
          reset: vi.fn(),
          isError: state.error,
        }),
      },
    },
  },
}));
const key = {
  name: 'Local integration',
  id: 'key',
  prefix: 'preview',
  organizationId: 'org',
  createdBy: 'author',
  scopes: ['read:posts'],
  status: 'active',
};
function data(canRevoke = true, entry = key) {
  state.read.mockReturnValue({
    data: { results: [entry], totalPages: 2, canRevoke },
  });
}
beforeEach(() => {
  state.error = false;
  state.issued = undefined;
  data();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it('requires a separate confirmation bound to the displayed organization and prefix', () => {
  const view = render(<KeyReview />);
  fireEvent.click(screen.getByText('Revoke key'));
  expect(state.mutate).not.toHaveBeenCalled();
  data(true, { ...key, prefix: 'changed' });
  view.rerender(<KeyReview />);
  expect(screen.queryByText('Confirm revocation')).toBeNull();
  fireEvent.click(screen.getByText('Revoke key'));
  fireEvent.click(screen.getByText('Confirm revocation'));
  expect(state.mutate).toHaveBeenCalledWith({
    id: key.id,
    organizationId: 'org',
    prefix: 'changed',
  });
});
it('discards pending confirmation on paging and filtering', () => {
  render(<KeyReview />);
  fireEvent.click(screen.getByText('Revoke key'));
  fireEvent.click(screen.getByText('Next'));
  expect(screen.queryByText('Confirm revocation')).toBeNull();
  fireEvent.click(screen.getByText('Revoke key'));
  fireEvent.change(screen.getByLabelText('Key status'), {
    target: { value: 'expiring' },
  });
  expect(state.read).toHaveBeenLastCalledWith(
    { page: 1, pageSize: 20, status: 'expiring' },
    expect.anything()
  );
  expect(screen.queryByText('Confirm revocation')).toBeNull();
});
it('hides actions on read-only, revoked and failed reads', () => {
  data(false);
  const view = render(<KeyReview />);
  expect(screen.queryByText('Revoke key')).toBeNull();
  data(true, { ...key, status: 'revoked' });
  view.rerender(<KeyReview />);
  expect(screen.queryByText('Revoke key')).toBeNull();
  state.read.mockReturnValue({ isError: true });
  view.rerender(<KeyReview />);
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.queryByText('Local integration')).toBeNull();
});

it('keeps revocation available for malformed scope data without showing full access', () => {
  state.read.mockReturnValue({
    data: { results: [{ ...key, scopes: {} }], totalPages: 1, canRevoke: true },
  });
  render(<KeyReview />);
  expect(screen.queryByText('Full access')).toBeNull();
  expect(screen.getByText('No access')).toBeTruthy();
  expect(screen.getByText('Revoke key')).toBeTruthy();
});

it('issues a read-only key for the named account and shows it once', () => {
  state.issued = { key: 'test-key' };
  render(<KeyReview />);
  fireEvent.change(screen.getByLabelText('E-mail of the account'), {
    target: { value: 'staff@example.invalid' },
  });
  fireEvent.change(screen.getByLabelText('Key name'), {
    target: { value: 'Agent' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Issue a key' }));
  expect(state.issue).toHaveBeenCalledWith({
    email: 'staff@example.invalid',
    name: 'Agent',
    expiresInDays: 30,
    readOnly: true,
  });
  expect(screen.getByText('test-key')).toBeTruthy();
});
it('offers no key form without a superadmin browser', () => {
  data(false);
  render(<KeyReview />);
  expect(screen.queryByRole('button', { name: 'Issue a key' })).toBeNull();
});
