'use client';
import { useSupportViewer } from '@/core-support/components/useSupportViewer';
import { useChannel, useWebSocket } from '@/core/lib/realtime/ws-client';
import { trpc } from '@/lib/trpc/client';

export function useSupportUnread() {
  const session = useSupportViewer();
  const owner = session?.owner;
  const organization = session?.organization ?? null;
  const utils = trpc.useUtils();
  const query = trpc.support.unreadCount.useQuery(
    { owner: owner ?? '', organization },
    {
      enabled: Boolean(owner),
      retry: false,
      staleTime: 0,
      gcTime: typeof window === 'undefined' ? Infinity : 0,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      refetchInterval: 60000,
    }
  );
  useWebSocket();
  useChannel<unknown>(owner ? 'user:' + owner : '', (event) => {
    if (
      !owner ||
      !event ||
      typeof event !== 'object' ||
      !('actionUrl' in event) ||
      typeof event.actionUrl !== 'string' ||
      !event.actionUrl.startsWith('/account/support/')
    )
      return;
    void utils.support.unreadCount.invalidate({ owner, organization });
    void utils.support.list.invalidate();
  });
  return owner && query.isSuccess && !query.isPlaceholderData ? query.data : 0;
}
