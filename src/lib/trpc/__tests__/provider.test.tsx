import { TRPCProvider } from '../provider';
import {
  onlineManager,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const redirect = vi.hoisted(() => vi.fn(() => false));
vi.mock('../auth-error', () => ({ shouldRedirectAuthError: redirect }));
vi.mock('@/config/routes', () => ({ adminRoutes: { login: '/login' } }));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({ data: null, isPending: false, refetch: vi.fn() }),
}));
vi.mock('@/core/lib/realtime/ws-client', () => ({
  resetAccountSocket: vi.fn(),
  onSocketAccessLost: () => () => {},
}));
const originalOnline = onlineManager.isOnline();
afterEach(() => {
  cleanup();
  onlineManager.setOnline(originalOnline);
  vi.clearAllMocks();
});

it('settles an offline action immediately and does not send it again when the connection returns', async () => {
  onlineManager.setOnline(false);
  const send = vi.fn(async () => {
    throw new Error('Offline');
  });
  const { result } = renderHook(
    () => ({
      mutation: useMutation({ mutationFn: send }),
      client: useQueryClient(),
    }),
    { wrapper: TRPCProvider }
  );
  act(() => result.current.mutation.mutate());
  await waitFor(() =>
    expect(
      result.current.mutation.isPaused || result.current.mutation.isError
    ).toBe(true)
  );
  expect(result.current.mutation.isError).toBe(true);
  expect(redirect).toHaveBeenCalledOnce();
  await act(async () => {
    onlineManager.setOnline(true);
    await result.current.client.resumePausedMutations();
  });
  expect(send).toHaveBeenCalledOnce();
  expect(result.current.client.getDefaultOptions().mutations).toMatchObject({
    retry: false,
    networkMode: 'always',
    gcTime: 0,
  });
});

it.each(['mutation', 'query'])(
  'ignores a late %s authentication failure from a discarded client',
  async (kind) => {
    onlineManager.setOnline(true);
    const reply = Promise.withResolvers<string>();
    const request = vi.fn(() => reply.promise);
    const { result, unmount } = renderHook(
      () => ({
        mutation: useMutation({ mutationFn: request }),
        client: useQueryClient(),
      }),
      { wrapper: TRPCProvider }
    );
    const pending =
      kind === 'mutation'
        ? result.current.mutation.mutateAsync()
        : result.current.client.fetchQuery({
            queryKey: ['test'],
            queryFn: request,
            retry: false,
          });
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    unmount();
    reply.reject(new Error('Unauthorized'));
    await expect(pending).rejects.toThrow('Unauthorized');
    expect(redirect).not.toHaveBeenCalled();
  }
);
