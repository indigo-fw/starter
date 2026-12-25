import { SavedPaymentMethods } from '../components/SavedPaymentMethods';
import {
  MutationCache,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const mutate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (key: string) => key,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    useUtils: () => ({ client: { billing: { listSavedCards: { mutate } } } }),
  },
}));
const cards = {
  cards: [
    {
      last4: '1234',
      brand: 'Visa',
      expiryMonth: 8,
      expiryYear: 2034,
      invoiceDefault: true,
    },
  ],
  hasMore: true,
};
const onError = vi.fn();
const client = new QueryClient({
  mutationCache: new MutationCache({ onError }),
});
const view = (account = 'a', providerId = 'stripe') => (
  <QueryClientProvider client={client}>
    <SavedPaymentMethods account={account} providerId={providerId} />
  </QueryClientProvider>
);
const toggle = () => fireEvent.click(screen.getByRole('button'));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  mutate.mockReset();
  onError.mockReset();
  client.clear();
});
it('loads only on demand and clears on a provider or account change', async () => {
  mutate.mockResolvedValue(cards);
  const page = render(view());
  expect(mutate).not.toHaveBeenCalled();
  toggle();
  expect(await screen.findByText(/1234/)).toBeTruthy();
  expect(mutate).toHaveBeenCalledExactlyOnceWith({
    account: 'a',
    providerId: 'stripe',
  });
  expect(
    client
      .getMutationCache()
      .getAll()
      .map((item) => item.state.data)
  ).toEqual([undefined]);
  expect(screen.getByText('08/2034')).toBeTruthy();
  expect(screen.getByText('Invoice default')).toBeTruthy();
  expect(screen.getByText(/different payment method/)).toBeTruthy();
  expect(screen.getByText(/More cards/)).toBeTruthy();
  page.rerender(view('b'));
  expect(screen.queryByText(/1234/)).toBeNull();
  toggle();
  expect(await screen.findByText(/1234/)).toBeTruthy();
  page.rerender(view('b', 'other'));
  expect(screen.queryByText(/1234/)).toBeNull();
});
it('discards late results after hiding, handles empty replies and never shows raw errors', async () => {
  const pending = Promise.withResolvers<typeof cards>();
  mutate
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ cards: [], hasMore: false })
    .mockRejectedValueOnce(Error('private'));
  render(view());
  await act(async () => {
    toggle();
  });
  expect(mutate).toHaveBeenCalledOnce();
  toggle();
  toggle();
  expect(await screen.findByText(/No cards/)).toBeTruthy();
  await act(async () => pending.resolve(cards));
  expect(screen.queryByText(/1234/)).toBeNull();
  toggle();
  toggle();
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText(/private/)).toBeNull();
});
it('clears on page exit, tab hiding and after one minute', async () => {
  vi.useFakeTimers();
  mutate.mockResolvedValue(cards);
  render(view());
  for (const hide of [
    () => window.dispatchEvent(new Event('pagehide')),
    () => {
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));
      hidden.mockRestore();
    },
    () => vi.advanceTimersByTime(60000),
  ]) {
    await act(async () => {
      toggle();
    });
    expect(screen.getByText(/1234/)).toBeTruthy();
    act(() => {
      hide();
    });
    expect(screen.queryByText(/1234/)).toBeNull();
  }
});

it('hands off a current factor refusal exactly once and never replays on return', async () => {
  const error = { data: { code: 'FORBIDDEN', recentSessionRequired: true } };
  mutate.mockRejectedValueOnce(error);
  const page = render(view());
  toggle();
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(onError).toHaveBeenCalledOnce();
  expect(onError.mock.calls[0]?.[0]).toBe(error);
  page.unmount();
  render(view());
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe(
    'false'
  );
});
it('does not request verification on the next account for a stale refusal', async () => {
  const pending = Promise.withResolvers<typeof cards>();
  mutate.mockReturnValueOnce(pending.promise);
  const page = render(view());
  await act(async () => {
    toggle();
  });
  expect(mutate).toHaveBeenCalledOnce();
  page.rerender(view('b'));
  await act(async () =>
    pending.reject({ data: { code: 'FORBIDDEN', recentSessionRequired: true } })
  );
  expect(onError).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('cancels a request hidden before dispatch', async () => {
  render(view());
  toggle();
  expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('true');
  toggle();
  expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe(
    'false'
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(mutate).not.toHaveBeenCalled();
});
