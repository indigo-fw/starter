'use client';
import { useHydrated } from '@/core/hooks/useHydrated';
import { useSession } from '@/lib/auth-client';
import { trpc } from '@/lib/trpc/client';

export function useNotificationInbox() {
  const hydrated = useHydrated();
  const { data, isPending, error } = useSession();
  if (
    !hydrated ||
    isPending ||
    error ||
    !data?.user?.id ||
    !data.session?.id ||
    data.session.userId !== data.user.id ||
    data.session.impersonatedBy != null ||
    data.user.banned
  )
    return null;
  return { owner: data.user.id, browserId: data.session.id };
}
export type Inbox = NonNullable<ReturnType<typeof useNotificationInbox>>;

export const inboxQuery = {
  refetchOnMount: 'always',
  refetchOnWindowFocus: 'always',
  staleTime: 0,
  retry: false,
  gcTime: typeof window === 'undefined' ? Infinity : 0,
} as const;

export function useInboxActions() {
  const utils = trpc.useUtils();
  const options = {
    networkMode: 'always' as const,
    retry: false,
    onSettled: async () => {
      await Promise.all([
        utils.notifications.list.invalidate(),
        utils.notifications.unreadCount.invalidate(),
      ]);
    },
  };
  const markRead = trpc.notifications.markRead.useMutation(options);
  const markAllRead = trpc.notifications.markAllRead.useMutation(options);
  const remove = trpc.notifications.delete.useMutation(options);
  const actions = [markRead, markAllRead, remove];
  return {
    markRead,
    markAllRead,
    remove,
    busy: actions.some((a) => a.isPending),
    failed: actions.some((a) => a.isError),
    reset: () => actions.forEach((a) => a.reset()),
  };
}
