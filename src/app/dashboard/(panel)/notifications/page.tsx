'use client';

import { useState } from 'react';

import { Bell, Check, Trash2 } from 'lucide-react';
import { useLocale } from 'next-intl';

import { DeviceNotifications } from '@/components/public/DeviceNotifications';
import {
  type Inbox,
  inboxQuery,
  useInboxActions,
  useNotificationInbox,
} from '@/core/hooks/useNotificationInbox';
import { formatRelativeTime } from '@/core/lib/infra/datetime';
import { notificationPath } from '@/core/lib/notification-path';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';

export default function NotificationsPage() {
  const inbox = useNotificationInbox();
  return inbox ? <InboxPage key={JSON.stringify(inbox)} inbox={inbox} /> : null;
}
function InboxPage({ inbox }: { inbox: Inbox }) {
  const __ = useAdminTranslations();
  const locale = useLocale();
  const [history, setHistory] = useState<string[]>([]);
  const list = trpc.notifications.list.useQuery(
    { inbox, limit: 50, cursor: history.at(-1) },
    inboxQuery
  );
  const { isLoading, isFetching, isError, refetch } = list;
  const data =
    isError || isFetching || !list.isFetchedAfterMount || list.isPlaceholderData
      ? undefined
      : list.data;
  const next = data?.nextCursor;
  const { markRead, markAllRead, remove, busy, failed, reset } =
    useInboxActions();
  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">
          <h1 className="text-2xl font-bold text-(--text-primary)">
            {__('Notifications')}
          </h1>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!data || busy}
              onClick={() => markAllRead.mutate({ inbox })}
              className="btn btn-secondary btn-sm"
            >
              {__('Mark all read')}
            </button>
          </div>
        </div>
      </header>
      <main className="dash-main">
        <div className="dash-inner">
          <DeviceNotifications
            copy={{
              title: __('Notifications on this browser'),
              hint: __(
                'Only a generic alert appears on the lock screen. Anyone using this browser can see it.'
              ),
              enable: __('Turn on browser alerts'),
              disable: __('Turn off browser alerts'),
              denied: __(
                'Notifications are blocked. Allow them in your browser settings first.'
              ),
              failed: __(
                'Could not update browser alerts. Check your account and browser settings.'
              ),
              retry: __('Check again'),
              busy: __('Checking this browser...'),
              off: __('Browser alerts are off'),
              on: __('Browser alerts are on'),
            }}
          />
          {(isLoading || isFetching) && (
            <div className="text-(--text-secondary)">{__('Loading...')}</div>
          )}

          {(isError || failed) && (
            <div role="alert" className="flex items-center gap-2">
              <span>{__('Error')}</span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={isFetching}
                onClick={() => {
                  reset();
                  void refetch();
                }}
              >
                {__('Retry')}
              </button>
            </div>
          )}
          {data?.items.length === 0 && !isLoading && !isError && (
            <div className="empty-state">
              <Bell size={48} className="mx-auto mb-4 text-(--text-tertiary)" />
              <p>{__('No notifications yet')}</p>
            </div>
          )}

          <div className="space-y-2">
            {data?.items.map((n) => {
              const href = notificationPath(n.actionUrl);
              return (
                <div
                  key={n.id}
                  className={cn(
                    'card flex items-start gap-3 px-4 py-3',
                    !n.read && 'border-l-3 border-l-brand-500'
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium wrap-anywhere">
                      {href ? (
                        <a
                          href={href}
                          className="underline underline-offset-2"
                          onClick={() => {
                            if (!n.read && !busy)
                              markRead.mutate({ inbox, id: n.id });
                          }}
                        >
                          {n.title}
                        </a>
                      ) : (
                        n.title
                      )}
                    </p>
                    <p className="mt-0.5 text-sm wrap-anywhere text-(--text-secondary)">
                      {n.body}
                    </p>
                    <div className="mt-2 flex items-center gap-3">
                      <span className="text-xs text-(--text-tertiary)">
                        {formatRelativeTime(n.createdAt, locale)}
                      </span>
                      <span className="badge text-xs">{n.category}</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {!n.read && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => markRead.mutate({ inbox, id: n.id })}
                        className="action-btn"
                        title={__('Mark read')}
                      >
                        <Check size={16} />
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => remove.mutate({ inbox, id: n.id })}
                      className="action-btn"
                      title={__('Delete')}
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          {(history.length > 0 || next) && (
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={!history.length}
                onClick={() => setHistory((items) => items.slice(0, -1))}
              >
                {__('Previous')}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={!next || isFetching || isError}
                onClick={() => {
                  if (next) setHistory((items) => [...items, next]);
                }}
              >
                {__('Next')}
              </button>
            </div>
          )}
        </div>
      </main>
    </>
  );
}
