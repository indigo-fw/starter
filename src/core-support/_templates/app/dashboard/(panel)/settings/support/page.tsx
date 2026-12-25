'use client';

import { useState } from 'react';

import { ArrowLeft, Loader2, MessageCircle, Star } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';

import { adminPanel } from '@/config/routes';
import { OutboundDrafts } from '@/core-support/components/OutboundDrafts';
import { TicketSearch } from '@/core-support/components/TicketSearch';
import { useSupportConfirm } from '@/core-support/components/useSupportConfirm';
import {
  type TicketTopic,
  ticketTopics,
  topicLabel,
} from '@/core-support/lib/topic-contract';
import { useHydrated } from '@/core/hooks/useHydrated';
import { IS_ACTIVE, activeAria } from '@/core/lib/active-props';
import { useSession } from '@/lib/auth-client';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';

// ─── Shared constants ───────────────────────────────────────────────────────

const TICKET_STATUSES = [
  'open',
  'awaiting_user',
  'awaiting_admin',
  'resolved',
  'closed',
] as const;
const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;

const STATUS_LABELS: Record<string, string> = {
  open: 'Open',
  awaiting_user: 'Awaiting User',
  awaiting_admin: 'Awaiting Admin',
  resolved: 'Resolved',
  closed: 'Closed',
};

const PRIORITY_LABELS: Record<string, string> = {
  low: 'Low',
  normal: 'Normal',
  high: 'High',
  urgent: 'Urgent',
};

const PRIORITY_COLORS: Record<string, string> = {
  low: '',
  normal: '',
  high: 'text-amber-600 dark:text-amber-400',
  urgent: 'text-red-600 dark:text-red-400 font-semibold',
};

const CHAT_STATUS_LABELS: Record<string, string> = {
  ai_active: 'AI Active',
  agent_active: 'Agent Active',
  escalated: 'Escalated',
  closed: 'Closed',
};

// ─── Tickets Tab ────────────────────────────────────────────────────────────

function QueuePages({
  page,
  totalPages,
  setPage,
  t,
}: {
  page: number;
  totalPages: number;
  setPage: (page: number) => void;
  t: (s: string) => string;
}) {
  // The last row on this page may have left the queue during a refresh.
  if (page > totalPages && page > 1)
    return (
      <button
        type="button"
        className="btn btn-secondary btn-sm mt-4"
        onClick={() => setPage(Math.max(1, totalPages))}
      >
        {t('Previous')}
      </button>
    );
  if (totalPages <= 1) return null;
  return (
    <div className="pagination mt-4">
      <button
        onClick={() => setPage(page - 1)}
        disabled={page <= 1}
        className="btn btn-secondary btn-sm disabled:opacity-40"
      >
        {t('Previous')}
      </button>
      <span className="text-sm text-(--text-secondary)">
        {t('Page')} {page} / {totalPages}
      </span>
      <button
        onClick={() => setPage(page + 1)}
        disabled={page >= totalPages}
        className="btn btn-secondary btn-sm disabled:opacity-40"
      >
        {t('Next')}
      </button>
    </div>
  );
}

const SWEEP_DAYS = [7, 14, 30, 60, 90];

/** Closes tickets whose member never answered our last reply. */
function CloseWaiting() {
  const t = useAdminTranslations();
  const confirm = useSupportConfirm();
  const utils = trpc.useUtils();
  const [days, setDays] = useState(30);
  const count = trpc.support.waitingTickets.useQuery(
    { olderThanDays: days },
    { retry: false }
  );
  const close = trpc.support.closeWaiting.useMutation({
    onSettled: () => utils.support.invalidate(),
  });
  const total = count.data?.total ?? 0;
  return (
    <div className="mt-4 flex flex-wrap items-center gap-2 text-sm">
      <label>
        {t('Member silent for')}{' '}
        <select
          className="filter-select"
          value={days}
          onChange={(event) => setDays(Number(event.target.value))}
        >
          {SWEEP_DAYS.map((value) => (
            <option key={value} value={value}>
              {t('{count} days', { count: value })}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        disabled={!total || count.isFetching || close.isPending}
        onClick={async () => {
          if (
            await confirm({
              title: t('Close {count} tickets?', { count: total }),
              message: t(
                'Their members did not answer our last reply. They can still write again.'
              ),
              confirmLabel: t('Close tickets'),
            })
          )
            close.mutate({ olderThanDays: days, expected: total });
        }}
      >
        {t('Close {count} tickets', { count: total })}
      </button>
      {close.isError && (
        <span role="alert">
          {t('Nothing was closed. Check the number again.')}
        </span>
      )}
      {close.isSuccess && (
        <span role="status">
          {t('{count} tickets closed.', { count: close.data.closed })}
        </span>
      )}
    </div>
  );
}

function TicketsTab({ __: t }: { __: (s: string) => string }) {
  const params = useSearchParams();
  const member = params.get('user') ?? undefined;
  const recipient = params.get('to') ?? undefined;
  const [statusFilter, setStatusFilter] = useState<string | undefined>(
    undefined
  );
  const [topic, setTopic] = useState<TicketTopic>();
  const [priorityFilter, setPriorityFilter] = useState<string | undefined>(
    undefined
  );
  const [page, setPage] = useState(1);

  const { data: stats, isError: statsError } = trpc.support.getStats.useQuery();
  const confirm = useSupportConfirm();
  const [unread, setUnread] = useState(false);
  const [starred, setStarred] = useState(false);
  const [refresh] = useState(() => crypto.randomUUID());
  const utils = trpc.useUtils();
  const mark = trpc.support.setFollowUp.useMutation({
    onSettled: async () => {
      await utils.support.adminList.invalidate();
    },
  });
  const clear = trpc.support.adminMarkAllRead.useMutation({
    onSettled: async () => {
      await utils.support.adminList.invalidate();
    },
  });
  const { data, isLoading, isError, refetch } = trpc.support.adminList.useQuery(
    {
      refresh,
      starred,
      unread,
      topic,
      userId: member,
      status: statusFilter as (typeof TICKET_STATUSES)[number] | undefined,
      priority: priorityFilter as (typeof PRIORITIES)[number] | undefined,
      page,
      pageSize: 20,
    },
    {
      retry: false,
      gcTime: typeof window === 'undefined' ? Infinity : 0,
      refetchInterval: 60000,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
    }
  );
  const revision = data?.teamInbox?.revision;

  return (
    <>
      {data?.outboundDrafts && !isError && (
        <OutboundDrafts recipient={recipient} />
      )}
      {member && (
        <p className="mt-2 text-sm">
          {t('Tickets of one member.')}{' '}
          <Link className="underline" href={adminPanel.settingsSupport}>
            {t('Show all tickets')}
          </Link>
        </p>
      )}
      {!isError && <TicketSearch />}
      {/* Stats */}
      {!isError && !statsError && stats && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <div className="card p-3 text-center">
            <div className="text-2xl font-bold tabular-nums">
              {stats.total ?? 0}
            </div>
            <div className="text-xs text-(--text-muted)">{t('Total')}</div>
          </div>
          {TICKET_STATUSES.map((s) => (
            <div key={s} className="card p-3 text-center">
              <div className="text-2xl font-bold tabular-nums">
                {stats[s] ?? 0}
              </div>
              <div className="text-xs text-(--text-muted)">
                {t(STATUS_LABELS[s])}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Filters */}
      <div className="mt-4 flex flex-wrap gap-3">
        <select
          value={statusFilter ?? ''}
          onChange={(e) => {
            setStatusFilter(e.target.value || undefined);
            setPage(1);
          }}
          className="filter-select"
        >
          <option value="">{t('All Statuses')}</option>
          {TICKET_STATUSES.map((s) => (
            <option key={s} value={s}>
              {t(STATUS_LABELS[s])}
            </option>
          ))}
        </select>
        <select
          value={priorityFilter ?? ''}
          onChange={(e) => {
            setPriorityFilter(e.target.value || undefined);
            setPage(1);
          }}
          className="filter-select"
        >
          <option value="">{t('All Priorities')}</option>
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {t(PRIORITY_LABELS[p])}
            </option>
          ))}
        </select>
        {(data?.topics || topic) && (
          <select
            aria-label={t('Topic')}
            value={topic ?? ''}
            onChange={(event) => {
              setTopic(ticketTopics.find((key) => key === event.target.value));
              setPage(1);
            }}
            className="filter-select"
          >
            <option value="">{t('All topics')}</option>
            {ticketTopics.map((key) => (
              <option key={key} value={key}>
                {topicLabel(key, t)}
              </option>
            ))}
          </select>
        )}
        {(data?.reads || unread) && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            aria-pressed={unread}
            onClick={() => {
              setUnread(!unread);
              setPage(1);
            }}
          >
            {t('Unread tickets')}{' '}
            {data?.teamInbox && !isError
              ? '(' + data.teamInbox.total + ')'
              : ''}
          </button>
        )}
        {!isError && revision && (
          <button
            className="btn btn-secondary btn-sm"
            type="button"
            disabled={clear.isPending}
            onClick={async () => {
              if (
                await confirm({
                  title: t('Mark all as read'),
                  message: t(
                    'Clear unread markers for the whole support team, including tickets outside these filters?'
                  ),
                  confirmLabel: t('Mark all as read'),
                })
              ) {
                setPage(1);
                clear.mutate({ revision });
              }
            }}
          >
            {t('Mark all as read')}
          </button>
        )}
        {(data?.followUps || starred) && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            aria-pressed={starred}
            onClick={() => {
              setStarred(!starred);
              setPage(1);
            }}
          >
            <Star
              className="size-4"
              aria-hidden="true"
              fill={starred ? 'currentColor' : 'none'}
            />
            {t('Starred tickets')}
          </button>
        )}
      </div>
      {!member && <CloseWaiting />}
      {clear.isError && (
        <p role="alert">{t('Check for newer replies and try again.')}</p>
      )}
      {mark.isError && (
        <p role="alert">
          {t('Could not update this star. Check the latest ticket list.')}
        </p>
      )}

      {/* Table */}
      <div className="card mt-4 overflow-x-auto">
        {isError ? (
          <p role="alert">
            {t('Ticket list unavailable. Try again.')}{' '}
            <button
              type="button"
              className="ml-2 underline"
              onClick={() => void refetch()}
            >
              {t('Retry')}
            </button>
          </p>
        ) : isLoading ? (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="h-6 w-6 animate-spin text-(--text-muted)" />
          </div>
        ) : !data?.results.length ? (
          <p className="py-12 text-center text-sm text-(--text-muted)">
            {t('No tickets found.')}
          </p>
        ) : (
          <table className="w-full">
            <thead className="table-thead">
              <tr>
                <th className="table-th">{t('Subject')}</th>
                <th className="table-th w-28">{t('Status')}</th>
                <th className="table-th w-24">{t('Priority')}</th>
                <th className="table-th w-20">{t('Source')}</th>
                <th className="table-th w-32">{t('Created')}</th>
                <th className="table-th w-32">{t('Updated')}</th>
              </tr>
            </thead>
            <tbody>
              {data.results.map((ticket) => (
                <tr key={ticket.id} className="table-tr">
                  <td className="table-td">
                    {data.followUps && (
                      <button
                        type="button"
                        className="mr-2 inline-flex size-9 items-center justify-center rounded hover:bg-(--surface-secondary)"
                        aria-label={
                          (ticket.followUp
                            ? t('Unstar ticket')
                            : t('Star ticket')) +
                          ' ' +
                          ticket.subject
                        }
                        aria-pressed={!!ticket.followUp}
                        disabled={mark.isPending}
                        onClick={() => {
                          if (starred && page > 1 && data.results.length === 1)
                            setPage(page - 1);
                          mark.mutate({
                            ticketId: ticket.id,
                            expected: ticket.followUp,
                          });
                        }}
                      >
                        <Star
                          className="size-4"
                          aria-hidden="true"
                          fill={ticket.followUp ? 'currentColor' : 'none'}
                        />
                      </button>
                    )}
                    <Link
                      href={adminPanel.settingsSupportDetail(ticket.id)}
                      className="font-medium text-(--text-primary) hover:text-brand-500"
                    >
                      {ticket.hasUnread && (
                        <span className="mr-2 text-xs font-semibold text-brand-500">
                          {t('Unread')}
                        </span>
                      )}
                      {ticket.subject}
                    </Link>
                    {ticket.topic && (
                      <p className="text-xs text-(--text-muted)">
                        {topicLabel(ticket.topic, t)}
                      </p>
                    )}
                  </td>
                  <td className="table-td">
                    <span
                      className={cn(
                        'badge',
                        ticket.status === 'open' && 'badge-published',
                        ticket.status === 'closed' && 'badge-draft',
                        ticket.status === 'resolved' && 'badge-published',
                        (ticket.status === 'awaiting_user' ||
                          ticket.status === 'awaiting_admin') &&
                          'badge-scheduled'
                      )}
                    >
                      {t(STATUS_LABELS[ticket.status] ?? ticket.status)}
                    </span>
                  </td>
                  <td
                    className={cn(
                      'table-td text-sm',
                      PRIORITY_COLORS[ticket.priority] ?? ''
                    )}
                  >
                    {t(PRIORITY_LABELS[ticket.priority] ?? ticket.priority)}
                  </td>
                  <td className="table-td text-sm text-(--text-muted)">
                    {ticket.source ?? 'form'}
                  </td>
                  <td className="table-td text-sm text-(--text-muted)">
                    {new Date(ticket.createdAt).toLocaleDateString()}
                  </td>
                  <td className="table-td text-sm text-(--text-muted)">
                    {new Date(ticket.updatedAt).toLocaleDateString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {!isError && !isLoading && data && (
        <QueuePages
          page={page}
          totalPages={data.totalPages}
          setPage={setPage}
          t={t}
        />
      )}
    </>
  );
}

// ─── Live Chats Tab ─────────────────────────────────────────────────────────

function LiveChatsTab({ __ }: { __: (s: string) => string }) {
  const t = __;
  const [statusFilter, setStatusFilter] = useState<string | undefined>(
    undefined
  );
  const [page, setPage] = useState(1);

  const [scope] = useState(() => crypto.randomUUID());
  const refresh = {
    retry: false,
    refetchOnWindowFocus: true,
    gcTime: 0,
    refetchInterval: 30000,
  };
  const {
    data: stats,
    isError: statsError,
    refetch: refreshStats,
  } = trpc.supportChat.getStats.useQuery(undefined, refresh);
  const { data, isLoading, isError, refetch } =
    trpc.supportChat.adminList.useQuery(
      {
        refresh: scope,
        status: statusFilter as
          | 'ai_active'
          | 'agent_active'
          | 'escalated'
          | 'closed'
          | 'follow_up'
          | undefined,
        page,
        pageSize: 20,
      },
      refresh
    );

  if (isError || statsError)
    return (
      <p role="alert">
        {__('Chat unavailable. Refresh to check your access.')}{' '}
        <button
          type="button"
          className="ml-2 underline"
          onClick={() => {
            void refreshStats();
            void refetch();
          }}
        >
          {__('Retry')}
        </button>
      </p>
    );
  return (
    <>
      {/* Stats */}
      {!isError && !statsError && stats && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {(['ai_active', 'agent_active', 'escalated', 'closed'] as const).map(
            (s) => (
              <div key={s} className="card p-3 text-center">
                <div className="text-2xl font-bold tabular-nums">
                  {stats[s] ?? 0}
                </div>
                <div className="text-xs text-(--text-muted)">
                  {t(CHAT_STATUS_LABELS[s])}
                </div>
              </div>
            )
          )}
        </div>
      )}

      {/* Filters */}
      <div className="mt-4 flex flex-wrap gap-3">
        <select
          aria-label={__('Chat status')}
          value={statusFilter ?? ''}
          onChange={(e) => {
            setStatusFilter(e.target.value || undefined);
            setPage(1);
          }}
          className="filter-select"
        >
          <option value="">{t('Active (non-closed)')}</option>
          <option value="follow_up">{__('Email reply requested')}</option>
          <option value="ai_active">{t('AI Active')}</option>
          <option value="agent_active">{t('Agent Active')}</option>
          <option value="escalated">{t('Escalated')}</option>
          <option value="closed">{t('Closed')}</option>
        </select>
      </div>

      {/* Table */}
      <div className="card mt-4 overflow-x-auto">
        {isLoading ? (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="h-6 w-6 animate-spin text-(--text-muted)" />
          </div>
        ) : !data?.results.length ? (
          <p className="py-12 text-center text-sm text-(--text-muted)">
            {page > 1 || statusFilter
              ? __('No results found.')
              : t('No active chats.')}
          </p>
        ) : (
          <table className="w-full">
            <thead className="table-thead">
              <tr>
                <th className="table-th">{t('Visitor / User')}</th>
                <th className="table-th w-28">{t('Status')}</th>
                <th className="table-th">{t('Last Message')}</th>
                <th className="table-th w-32">{t('Started')}</th>
              </tr>
            </thead>
            <tbody>
              {data.results.map((session) => (
                <tr key={session.id} className="table-tr">
                  <td className="table-td">
                    <Link
                      href={`${adminPanel.settingsSupport}/chat/${session.id}`}
                      className="font-medium text-(--text-primary) hover:text-brand-500"
                    >
                      {session.userName ||
                        session.userEmail ||
                        session.email ||
                        `${__('Visitor')} ${session.id.slice(0, 8)}…`}
                    </Link>
                    {session.emailRequested && (
                      <div className="text-xs font-medium text-(--text-muted)">
                        {__('Email reply requested')}
                      </div>
                    )}
                    {session.ticketId && (
                      <Link
                        href={adminPanel.settingsSupportDetail(
                          session.ticketId
                        )}
                        className="ml-2 text-xs text-brand-500 hover:underline"
                      >
                        → Ticket
                      </Link>
                    )}
                  </td>
                  <td className="table-td">
                    <span
                      className={cn(
                        'badge',
                        session.status === 'ai_active' && 'badge-published',
                        session.status === 'agent_active' && 'badge-scheduled',
                        session.status === 'escalated' && 'badge-scheduled',
                        session.status === 'closed' && 'badge-draft'
                      )}
                    >
                      {t(CHAT_STATUS_LABELS[session.status] ?? session.status)}
                    </span>
                  </td>
                  <td className="table-td max-w-xs truncate text-sm text-(--text-muted)">
                    {session.lastMessage ? (
                      <span>
                        <span className="font-medium">
                          {session.lastMessage.role === 'user'
                            ? __('User')
                            : session.lastMessage.role === 'ai'
                              ? 'AI'
                              : 'Agent'}
                          :
                        </span>{' '}
                        {session.lastMessage.body}
                      </span>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="table-td text-sm text-(--text-muted)">
                    {new Date(session.createdAt).toLocaleDateString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {!isError && !isLoading && data && (
        <QueuePages
          page={page}
          totalPages={data.totalPages}
          setPage={setPage}
          t={t}
        />
      )}
    </>
  );
}

// ─── Main Page ──────────────────────────────────────────────────────────────

type Tab = 'tickets' | 'chats';

export default function AdminSupportPage() {
  const { data, isPending, error } = useSession();
  const hydrated = useHydrated();
  if (!hydrated || isPending || error || !data?.user.id || !data.session?.id)
    return null;
  const sessionKey = JSON.stringify([
    data.user.id,
    data.session.id,
    data.session.activeOrganizationId,
  ]);
  return <StaffDesk key={sessionKey} />;
}
function StaffDesk() {
  const __ = useAdminTranslations();
  const [activeTab, setActiveTab] = useState<Tab>('tickets');

  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">
          <div className="flex items-center gap-3">
            <Link
              href={adminPanel.settings}
              className="rounded-md p-1.5 text-(--text-muted) hover:bg-(--surface-secondary)"
            >
              <ArrowLeft className="h-5 w-5" />
            </Link>
            <h1 className="text-2xl font-bold text-(--text-primary)">
              {__('Support')}
            </h1>
          </div>
        </div>
      </header>
      <main className="dash-main">
        <div className="dash-inner support-page">
          {/* Tab bar */}
          <div role="tablist" className="status-tabs mt-4">
            <button
              className={cn('status-tab', activeTab === 'tickets' && IS_ACTIVE)}
              onClick={() => setActiveTab('tickets')}
              {...activeAria(activeTab === 'tickets', 'tab')}
            >
              {__('Tickets')}
            </button>
            <button
              className={cn('status-tab', activeTab === 'chats' && IS_ACTIVE)}
              onClick={() => setActiveTab('chats')}
              {...activeAria(activeTab === 'chats', 'tab')}
            >
              <MessageCircle className="mr-1.5 inline h-4 w-4" />
              {__('Live Chats')}
            </button>
          </div>

          {/* Content */}
          <div className="mt-4">
            {activeTab === 'tickets' ? (
              <TicketsTab __={__} />
            ) : (
              <LiveChatsTab __={__} />
            )}
          </div>
        </div>
      </main>
    </>
  );
}
