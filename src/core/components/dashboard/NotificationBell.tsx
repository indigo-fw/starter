'use client';

import { useRef, useState } from 'react';

import { Bell } from 'lucide-react';
import { useLocale } from 'next-intl';

import { useCloseOnClickOutside } from '@/core/hooks/useCloseOnClickOutside';
import {
  type Inbox,
  inboxQuery,
  useInboxActions,
  useNotificationInbox,
} from '@/core/hooks/useNotificationInbox';
import { useAdminTranslations } from '@/core/lib/i18n/translations';
import { formatRelativeTime } from '@/core/lib/infra/datetime';
import { notificationPath } from '@/core/lib/notification-path';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';

interface NotificationBellProps {
  notificationsHref: string;
}

export function NotificationBell({ notificationsHref }: NotificationBellProps) {
  const inbox = useNotificationInbox();
  return inbox ? (
    <ScopedBell
      key={JSON.stringify(inbox)}
      inbox={inbox}
      notificationsHref={notificationsHref}
    />
  ) : null;
}
function ScopedBell({
  notificationsHref,
  inbox,
}: NotificationBellProps & { inbox: Inbox }) {
  const __ = useAdminTranslations();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useCloseOnClickOutside(ref, () => setOpen(false), { enabled: open });
  const count = trpc.notifications.unreadCount.useQuery(
    { inbox },
    { ...inboxQuery, refetchInterval: 30000 }
  );
  const unreadCount =
    count.isError ||
    count.isFetching ||
    !count.isFetchedAfterMount ||
    count.isPlaceholderData
      ? 0
      : (count.data ?? 0);
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="dash-rail-btn relative"
        title={__('Notifications')}
      >
        <Bell className="h-5 w-5" />
        {unreadCount > 0 && (
          <span className="absolute -top-0.5 -right-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-danger-500 px-1 text-[10px] font-bold text-white">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <InboxMenu
          inbox={inbox}
          notificationsHref={notificationsHref}
          unreadCount={unreadCount}
        />
      )}
    </div>
  );
}

function InboxMenu({
  notificationsHref,
  inbox,
  unreadCount,
}: NotificationBellProps & { inbox: Inbox; unreadCount: number }) {
  const __ = useAdminTranslations();
  const locale = useLocale();
  const list = trpc.notifications.list.useQuery(
    { inbox, limit: 10 },
    inboxQuery
  );
  const notifications =
    list.isError ||
    list.isFetching ||
    !list.isFetchedAfterMount ||
    list.isPlaceholderData
      ? undefined
      : list.data;
  const { markRead, markAllRead, busy, failed, reset } = useInboxActions();
  return (
    <div className="card absolute bottom-0 left-full z-50 ml-2 w-80 overflow-hidden shadow-lg">
      <div className="flex items-center justify-between border-b border-(--border-primary) px-4 py-3">
        <span className="text-sm font-semibold">{__('Notifications')}</span>
        {notifications &&
          (unreadCount > 0 || notifications.items.some((n) => !n.read)) && (
            <button
              type="button"
              disabled={busy}
              onClick={() => markAllRead.mutate({ inbox })}
              className="text-xs text-brand-500 hover:underline"
            >
              {__('Mark all read')}
            </button>
          )}
      </div>

      <div className="max-h-80 overflow-y-auto">
        {(list.isError || failed) && (
          <div role="alert" className="p-3">
            {__('Error')}{' '}
            <button
              type="button"
              className="underline"
              disabled={list.isFetching}
              onClick={() => {
                reset();
                void list.refetch();
              }}
            >
              {__('Retry')}
            </button>
          </div>
        )}
        {list.isFetching && (
          <p role="status" className="p-3">
            {__('Loading...')}
          </p>
        )}
        {notifications?.items.length === 0 && (
          <div className="px-4 py-8 text-center text-sm text-(--text-secondary)">
            {__('No notifications')}
          </div>
        )}
        {notifications?.items.map((n) => (
          <button
            key={n.id}
            type="button"
            onClick={() => {
              if (!n.read && !busy) markRead.mutate({ inbox, id: n.id });
              const path = notificationPath(n.actionUrl);
              if (path) window.location.assign(path);
            }}
            className={cn(
              'w-full border-b border-(--border-primary) px-4 py-3 text-left transition-colors hover:bg-(--surface-secondary)',
              !n.read && 'bg-(--surface-secondary)'
            )}
          >
            <div className="flex items-start gap-2">
              {!n.read && (
                <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-brand-500" />
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{n.title}</p>
                <p className="mt-0.5 line-clamp-2 text-xs text-(--text-secondary)">
                  {n.body}
                </p>
                <p className="mt-1 text-xs text-(--text-tertiary)">
                  {formatRelativeTime(n.createdAt, locale)}
                </p>
              </div>
            </div>
          </button>
        ))}
      </div>

      <div className="border-t border-(--border-primary)">
        <a
          href={notificationsHref}
          className="block border-t border-(--border-primary) px-4 py-2 text-center text-xs text-brand-500 hover:underline"
        >
          {__('View all notifications')}
        </a>
      </div>
    </div>
  );
}
