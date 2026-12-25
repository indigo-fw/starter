import {
  AgeVerificationPanel,
  DEFAULT_AGE_VERIFICATION_LABELS,
  STATUS_REFRESH_MS,
} from '../AgeVerificationPanel';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

interface StatusData {
  level: number;
  providers: { id: string; level: number }[];
  open: { provider: string; status: string } | null;
  canRetry: boolean;
  retryAvailableAt: Date | null;
}
const state = vi.hoisted(() => ({
  data: undefined as StatusData | undefined,
  queryError: null as { message: string } | null,
  mutate: vi.fn(),
  startError: null as { message: string } | null,
  pending: false,
  queryOptions: undefined as
    | { refetchInterval: (q: { state: { data?: StatusData } }) => unknown }
    | undefined,
  mutationOptions: undefined as
    { onSuccess: (value: { url: string }) => void } | undefined,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    ageVerification: {
      status: {
        useQuery: (_input: unknown, options: typeof state.queryOptions) => {
          state.queryOptions = options;
          return { data: state.data, error: state.queryError };
        },
      },
      start: {
        useMutation: (options: typeof state.mutationOptions) => {
          state.mutationOptions = options;
          return {
            mutate: state.mutate,
            isPending: state.pending,
            error: state.startError,
          };
        },
      },
    },
  },
}));

const yoti = [{ id: 'yoti', level: 4 }];
function status(extra: Partial<StatusData> = {}): StatusData {
  return {
    level: 0,
    providers: yoti,
    open: null,
    canRetry: true,
    retryAvailableAt: null,
    ...extra,
  };
}
const assign = vi.fn();
beforeEach(() => {
  state.data = undefined;
  state.queryError = null;
  state.startError = null;
  state.pending = false;
  state.mutate.mockReset();
  assign.mockReset();
  vi.stubGlobal('location', { ...window.location, assign });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('starts verification and navigates to the provider session', () => {
  state.data = status();
  render(<AgeVerificationPanel />);
  fireEvent.click(screen.getByRole('button', { name: 'Verify my age' }));
  expect(state.mutate).toHaveBeenCalledTimes(1);
  state.mutationOptions?.onSuccess({ url: 'https://verify.example.test/s/1' });
  expect(assign).toHaveBeenCalledWith('https://verify.example.test/s/1');
});

it('offers to continue an open session and refreshes only while one is open', () => {
  state.data = status({ open: { provider: 'yoti', status: 'in_progress' } });
  render(<AgeVerificationPanel />);
  expect(
    screen.getByRole('button', { name: 'Continue verification' })
  ).toBeTruthy();
  const interval = state.queryOptions?.refetchInterval;
  expect(interval?.({ state: { data: state.data } })).toBe(STATUS_REFRESH_MS);
  expect(STATUS_REFRESH_MS).toBe(10_000);
  expect(interval?.({ state: { data: status() } })).toBe(false);
  expect(interval?.({ state: {} })).toBe(false);
});

it('shows a verified account without a start button', () => {
  state.data = status({ level: 4 });
  render(<AgeVerificationPanel outcome="success" />);
  expect(screen.getAllByText('Your age is verified.')).toHaveLength(1);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it('disables starting after too many attempts and says when to retry', () => {
  state.data = status({
    canRetry: false,
    retryAvailableAt: new Date('2026-10-24T10:00:00Z'),
  });
  render(<AgeVerificationPanel outcome="failed" />);
  expect(screen.getByRole('status').textContent).toBe(
    'Verification did not succeed.'
  );
  expect(
    screen.getByRole('alert').textContent?.startsWith('Too many attempts.')
  ).toBe(true);
  const button = screen.getByRole('button', { name: 'Verify my age' });
  expect((button as HTMLButtonElement).disabled).toBe(true);
});

it('explains when no provider is configured and surfaces start errors', () => {
  state.data = status({ providers: [] });
  const { unmount } = render(<AgeVerificationPanel />);
  expect(
    screen.getByText('Age verification is not available right now.')
  ).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  unmount();
  state.data = status();
  state.startError = { message: 'Age verification is temporarily unavailable' };
  render(<AgeVerificationPanel />);
  expect(screen.getByRole('alert').textContent).toBe(
    'Age verification is temporarily unavailable'
  );
});

it('renders the translated labels it is given, filling in the retry time', () => {
  const retry = new Date('2026-10-24T10:00:00Z');
  state.data = status({ canRetry: false, retryAvailableAt: retry });
  render(
    <AgeVerificationPanel
      outcome="failed"
      labels={{
        ...DEFAULT_AGE_VERIFICATION_LABELS,
        title: 'Altersverifizierung',
        start: 'Mein Alter bestätigen',
        tooManyAttempts: 'Zu viele Versuche. Erneut möglich ab {time}.',
        outcomes: {
          ...DEFAULT_AGE_VERIFICATION_LABELS.outcomes,
          failed: 'Die Verifizierung war nicht erfolgreich.',
        },
      }}
    />
  );
  expect(screen.getByRole('heading').textContent).toBe('Altersverifizierung');
  expect(screen.getByRole('status').textContent).toBe(
    'Die Verifizierung war nicht erfolgreich.'
  );
  expect(screen.getByRole('alert').textContent).toBe(
    `Zu viele Versuche. Erneut möglich ab ${retry.toLocaleString()}.`
  );
  expect(
    screen.getByRole('button', { name: 'Mein Alter bestätigen' })
  ).toBeTruthy();
});

it('ignores an outcome it does not know', () => {
  state.data = status();
  render(<AgeVerificationPanel outcome="granted-level-99" />);
  expect(screen.queryByRole('status')).toBeNull();
});
