'use client';

import { useLayoutEffect, useState } from 'react';

import { AccountBoundary } from './account-boundary';
import { shouldRedirectAuthError } from './auth-error';
import { trpc } from './client';
import { fetchRpc, isRequestLimited } from './request-limit';
import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import { httpBatchStreamLink } from '@trpc/client';
import superjson from 'superjson';

import { adminRoutes } from '@/config/routes';

function getBaseUrl() {
  if (typeof window !== 'undefined') return '';
  return process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000';
}

/** Keep the default redirect unless the caller owns the sign-in handoff. */
function handleAuthError(
  error: unknown,
  meta?: Readonly<Record<string, unknown>>
) {
  if (typeof window === 'undefined') return;
  if (shouldRedirectAuthError(error, meta)) {
    window.location.href = adminRoutes.login;
  }
}

export function TRPCProvider({ children }: { children: React.ReactNode }) {
  return (
    <AccountBoundary>
      <SessionClient>{children}</SessionClient>
    </AccountBoundary>
  );
}

function createSessionClient() {
  // A discarded client cannot route the next viewer to sign-in or verification.
  let active = false;
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30 * 1000,
        refetchOnWindowFocus: false,
        retry(failureCount, error) {
          const trpcError = error as { data?: { code?: string } } | undefined;
          if (isRequestLimited(error)) return false;
          // Don't retry auth errors — redirect instead
          if (trpcError?.data?.code === 'UNAUTHORIZED') return false;
          if (trpcError?.data?.code === 'FORBIDDEN') return false;
          return failureCount < 2;
        },
      },
      mutations: {
        // A paused write could resume under a different cookie after reconnect.
        networkMode: 'always',
        gcTime: typeof window === 'undefined' ? Infinity : 0,
        retry: false,
      },
    },
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (active) handleAuthError(error, query.meta);
      },
    }),
    mutationCache: new MutationCache({
      onError: (error, _variables, _onMutateResult, mutation) => {
        if (active) handleAuthError(error, mutation.meta);
      },
    }),
  });
  function mount() {
    active = true;
    return () => {
      active = false;
    };
  }
  return { queryClient, mount };
}

function SessionClient({ children }: { children: React.ReactNode }) {
  const [{ queryClient, mount }] = useState(createSessionClient);
  useLayoutEffect(mount, [mount]);

  const [trpcClient] = useState(() =>
    trpc.createClient({
      links: [
        httpBatchStreamLink({
          url: `${getBaseUrl()}/api/trpc`,
          transformer: superjson,
          fetch: fetchRpc,
          headers: () => {
            const headers = new Headers();
            headers.set('x-trpc-source', 'nextjs-react');
            return headers;
          },
        }),
      ],
    })
  );

  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </trpc.Provider>
  );
}
