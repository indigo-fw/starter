'use client';

import { useState } from 'react';

import { Loader2, Plus } from 'lucide-react';
import { useSearchParams } from 'next/navigation';

import { Link } from '@/components/Link';
import { accountRoutes } from '@/config/routes';
import {
  supportRequest,
  useSupportLifetime,
} from '@/core-support/components/support-request';
import { useTicketViewer } from '@/core-support/components/useSupportViewer';
import { chatLocator, requestSupportChat } from '@/core-support/lib/open-chat';
import { topicLabel } from '@/core-support/lib/topic-contract';
import { dataTranslations, useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';

const _d = dataTranslations('General');

const STATUS_LABELS: Record<string, string> = {
  open: _d('Open'),
  awaiting_user: _d('Awaiting You'),
  awaiting_admin: _d('Awaiting Staff'),
  resolved: _d('Resolved'),
  closed: _d('Closed'),
};

const STATUS_COLORS: Record<string, string> = {
  open: 'bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-400',
  awaiting_user:
    'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-400',
  awaiting_admin:
    'bg-purple-100 text-purple-700 dark:bg-purple-500/20 dark:text-purple-400',
  resolved:
    'bg-green-100 text-green-700 dark:bg-green-500/20 dark:text-green-400',
  closed: 'bg-gray-100 text-gray-600 dark:bg-gray-500/20 dark:text-gray-400',
};

const PRIORITY_LABELS: Record<string, string> = {
  low: _d('Low'),
  normal: _d('Normal'),
  high: _d('High'),
  urgent: _d('Urgent'),
};

export default function AccountSupportPage() {
  const session = useTicketViewer();
  if (!session?.owner) return null;
  const { owner, organization } = session;
  return (
    <Tickets
      key={JSON.stringify([session.key])}
      appealOnly={session.appealOnly}
      owner={owner}
      organization={organization}
    />
  );
}

function ChatNotice({ id }: { id: string | null }) {
  const __ = useBlankTranslations();
  const [failed, setFailed] = useState(false);
  return (
    <div className="mb-4 flex flex-wrap items-center gap-3">
      <span>{__('Support Chat')}</span>
      {id && (
        <button
          type="button"
          className="underline"
          onClick={() => setFailed(!requestSupportChat(id))}
        >
          {__('Open chat')}
        </button>
      )}
      {(!id || failed) && <p role="alert">{__('Chat unavailable')}</p>}
    </div>
  );
}

function Tickets({
  appealOnly,
  owner,
  organization,
}: {
  owner: string;
  organization: string | null;
  appealOnly: boolean;
}) {
  const links = useSearchParams()?.getAll('chat') ?? [];
  const chat = chatLocator(links);
  const __ = useBlankTranslations();
  const [statusFilter, setStatusFilter] = useState<string | undefined>(
    undefined
  );
  const [page, setPage] = useState(1);
  const [refresh] = useState(() => crypto.randomUUID());

  const active = useSupportLifetime();
  const utils = trpc.useUtils();
  const markAll = trpc.support.markAllRead.useMutation({
    ...supportRequest,
    onSettled: async () => {
      if (!active.current) return;
      await Promise.all([
        utils.support.list.invalidate(),
        utils.support.unreadCount.invalidate(),
      ]);
    },
  });
  const {
    data: result,
    isPlaceholderData,
    isLoading,
    isError,
    refetch,
  } = trpc.support.list.useQuery(
    {
      viewer: { owner, organization },
      refresh,
      status: statusFilter as
        | 'open'
        | 'awaiting_user'
        | 'awaiting_admin'
        | 'resolved'
        | 'closed'
        | undefined,
      page,
      pageSize: 20,
    },
    {
      retry: false,
      gcTime: 0,
      refetchInterval: 60000,
      refetchOnWindowFocus: true,
    }
  );
  const data = isError || isPlaceholderData ? undefined : result;
  const revision = data?.inbox?.revision;

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">{__('Support Tickets')}</h1>
        <Link
          href={accountRoutes.supportNew}
          className="inline-flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-600"
        >
          <Plus size={16} />
          {__('New Ticket')}
        </Link>
      </div>

      {!appealOnly && links.length > 0 && <ChatNotice key={chat} id={chat} />}
      {!isError && data?.inbox && revision && (
        <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
          <span aria-live="polite">
            {__('Unread tickets')} ({data.inbox.total})
          </span>
          <button
            type="button"
            className="underline"
            disabled={markAll.isPending}
            onClick={() => markAll.mutate({ revision })}
          >
            {__('Mark all as read')}
          </button>
        </div>
      )}
      {markAll.error && (
        <p role="alert">{__('Check for newer replies and try again.')}</p>
      )}
      {markAll.data?.changed === 0 && revision && !isError && (
        <p role="status">{__('Check for newer replies and try again.')}</p>
      )}
      {/* Filters */}
      <div className="mb-4 flex flex-wrap gap-2">
        {[
          undefined,
          'open',
          'awaiting_user',
          'awaiting_admin',
          'resolved',
          'closed',
        ].map((status) => (
          <button
            key={status ?? 'all'}
            onClick={() => {
              setStatusFilter(status);
              setPage(1);
            }}
            className={cn(
              'rounded-lg px-3 py-1.5 text-sm transition-colors',
              statusFilter === status
                ? 'bg-brand-500 text-white'
                : 'border border-(--border-primary) text-(--text-secondary) hover:bg-(--surface-secondary)'
            )}
          >
            {status ? __(STATUS_LABELS[status] ?? status) : __('All')}
          </button>
        ))}
      </div>

      {/* List */}
      {isError ? (
        <p role="alert">
          {__('Ticket list unavailable. Try again.')}{' '}
          <button
            type="button"
            className="underline"
            onClick={() => void refetch()}
          >
            {__('Retry')}
          </button>
        </p>
      ) : isLoading || isPlaceholderData ? (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-6 w-6 animate-spin text-(--text-muted)" />
        </div>
      ) : !data?.results.length ? (
        <div className="rounded-lg border border-(--border-primary) p-8 text-center">
          <p className="text-(--text-secondary)">{__('No tickets found.')}</p>
          {page > 1 ? (
            <button
              type="button"
              className="mt-3 underline"
              onClick={() =>
                setPage(Math.max(1, Math.min(page - 1, data?.totalPages ?? 1)))
              }
            >
              {__('Previous')}
            </button>
          ) : (
            !statusFilter && (
              <Link
                href={accountRoutes.supportNew}
                className="mt-3 inline-block text-sm text-brand-500 hover:text-brand-600"
              >
                {__('Create your first ticket')}
              </Link>
            )
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {data.results.map((ticket) => (
            <Link
              key={ticket.id}
              href={accountRoutes.supportDetail(ticket.id)}
              className="block rounded-lg border border-(--border-primary) p-4 transition-colors hover:bg-(--surface-secondary)"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  {ticket.hasUnread && (
                    <span className="text-xs font-semibold text-brand-500">
                      {__('Unread')}
                    </span>
                  )}
                  <h3 className="truncate font-medium">{ticket.subject}</h3>
                  {ticket.topic && (
                    <p className="text-sm text-(--text-muted)">
                      {topicLabel(ticket.topic, __)}
                    </p>
                  )}
                  <div className="mt-1.5 flex items-center gap-2 text-xs text-(--text-muted)">
                    <span>
                      {__(PRIORITY_LABELS[ticket.priority] ?? ticket.priority)}
                    </span>
                    <span>·</span>
                    <span>
                      {new Date(ticket.createdAt).toLocaleDateString()}
                    </span>
                  </div>
                </div>
                <span
                  className={cn(
                    'inline-block shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium',
                    STATUS_COLORS[ticket.status] ?? ''
                  )}
                >
                  {__(STATUS_LABELS[ticket.status] ?? ticket.status)}
                </span>
              </div>
            </Link>
          ))}

          {/* Pagination */}
          {data.totalPages > 1 && (
            <div className="flex items-center justify-center gap-2 pt-4">
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page <= 1}
                className="rounded-lg border border-(--border-primary) px-3 py-1.5 text-sm disabled:opacity-40"
              >
                {__('Previous')}
              </button>
              <span className="text-sm text-(--text-secondary)">
                {__('Page')} {page} / {data.totalPages}
              </span>
              <button
                onClick={() => setPage((p) => Math.min(data.totalPages, p + 1))}
                disabled={page >= data.totalPages}
                className="rounded-lg border border-(--border-primary) px-3 py-1.5 text-sm disabled:opacity-40"
              >
                {__('Next')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
