'use client';
import { useEffect } from 'react';

import {
  subscribeWsState,
  useChannel,
  useWebSocket,
} from '@/core/lib/realtime/ws-client';
import { trpc } from '@/lib/trpc/client';

// Treat socket delivery strictly as a hint. Delayed or reordered events cannot set a balance.
export function useWalletBalance(scope?: {
  owner: string;
  organization: string | null;
}) {
  const result = trpc.billing.getTokenBalance.useQuery(scope, {
    staleTime: 0,
    gcTime: typeof window === 'undefined' ? Infinity : 0,
    refetchOnMount: 'always',
    retry: false,
    refetchOnWindowFocus: 'always',
    refetchOnReconnect: 'always',
    refetchInterval: typeof window === 'undefined' ? false : 60000,
  });
  // Wallet delivery must work without the optional support widget.
  useWebSocket();
  const data =
    result.isFetchedAfterMount && !result.isError && !result.isPlaceholderData
      ? result.data
      : undefined;
  const orgId = data?.orgId;
  const refetch = result.refetch;
  useChannel<{ orgId?: unknown; balance?: unknown; refreshWallet?: unknown }>(
    orgId ? 'org:' + orgId : '',
    (event) => {
      if (
        orgId &&
        event?.orgId === orgId &&
        (event.refreshWallet === true ||
          (typeof event.balance === 'number' &&
            Number.isSafeInteger(event.balance)))
      )
        void refetch();
    }
  );
  useEffect(() => {
    if (!orgId) return;
    return subscribeWsState((state) => {
      if (state === 'connected') void refetch();
    });
  }, [orgId, refetch]);
  return {
    data,
    fresh: result.isFetchedAfterMount && !result.isPlaceholderData,
    isError: result.isError,
    dataUpdatedAt: result.dataUpdatedAt,
    refetch,
  };
}
