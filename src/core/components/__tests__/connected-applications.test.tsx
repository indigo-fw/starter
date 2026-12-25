import { ConnectedApplications } from '../ConnectedApplications';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  ask: vi.fn(),
  end: vi.fn(),
  refetch: vi.fn(),
  data: [] as { clientId: string; name: string; allowedAt: Date | null }[],
  listFailed: false,
  endFailed: false,
}));
vi.mock('@/core/hooks', () => ({ useConfirm: () => state.ask }));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations:
    () =>
    (text: string, values: Record<string, string> = {}) =>
      text.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? ''),
}));
vi.mock('@/core/lib/i18n/IntlClientProvider', () => ({
  usePublicLocale: () => 'en',
}));
vi.mock('@/core/lib/infra/datetime', () => ({
  formatRelativeTime: () => 'yesterday',
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    auth: {
      connectedApplications: {
        useQuery: () => ({
          data: state.data,
          isError: state.listFailed,
          refetch: state.refetch,
        }),
      },
      disconnectApplication: {
        useMutation: (options: { onSettled: () => void }) => ({
          isError: state.endFailed,
          mutate: (input: unknown) => {
            state.end(input);
            options.onSettled();
          },
        }),
      },
    },
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
  state.data = [
    { clientId: 'client-1', name: 'Synthetic tool', allowedAt: new Date() },
  ];
  state.listFailed = state.endFailed = false;
  state.ask.mockResolvedValue(true);
});
afterEach(cleanup);

it('shows nothing to an account without applications', () => {
  state.data = [];
  const { container } = render(<ConnectedApplications browserId="one" />);
  expect(container.innerHTML).toBe('');
});

it('ends an application only after a confirmation that names it', async () => {
  render(<ConnectedApplications browserId="one" />);
  screen.getByText('Allowed yesterday');
  const button = screen.getByRole('button', { name: 'Disconnect' });
  state.ask.mockResolvedValueOnce(false);
  fireEvent.click(button);
  await waitFor(() =>
    expect(state.ask).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Synthetic tool loses access to your account at once.',
      })
    )
  );
  expect(state.end).not.toHaveBeenCalled();
  await waitFor(() => {
    fireEvent.click(button);
    expect(state.end).toHaveBeenCalledWith({
      clientId: 'client-1',
      browserId: 'one',
    });
  });
  expect(state.refetch).toHaveBeenCalled();
});

it('says when the list or the disconnection failed', () => {
  state.endFailed = true;
  const view = render(<ConnectedApplications browserId="one" />);
  screen.getByText('Could not disconnect the application. Please try again.');
  state.listFailed = true;
  view.rerender(<ConnectedApplications browserId="one" />);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(state.refetch).toHaveBeenCalledOnce();
});
