'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { ArrowLeft, Check, Copy, Loader2, RotateCcw, Send } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';

import { adminPanel } from '@/config/routes';
import { staffTicketSlots } from '@/config/support-slots';
import {
  SupportDownload,
  useSupportFile,
} from '@/core-support/components/SupportFile';
import { TicketReadMarker } from '@/core-support/components/TicketReadMarker';
import type { TicketViewer } from '@/core-support/components/ticket-slots';
import { useReplyAttempt } from '@/core-support/components/useReplyAttempt';
import { useSupportConfirm } from '@/core-support/components/useSupportConfirm';
import { topicLabel } from '@/core-support/lib/topic-contract';
import { useHydrated } from '@/core/hooks/useHydrated';
import { useChannel } from '@/core/lib/realtime/ws-client';
import { useSession } from '@/lib/auth-client';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';
import { toast } from '@/store/toast-store';

const { MessageActions, ThreadExtras, SidebarExtras } = staffTicketSlots;

interface TicketWsEvent {
  type: 'ticket_message' | 'ticket_status';
  hasFile?: boolean;
  id?: string;
  ticketId: string;
  userId?: string;
  isStaff?: boolean;
  body?: string;
  createdAt?: string;
  status?: string;
}

const STATUSES = [
  'open',
  'awaiting_user',
  'awaiting_admin',
  'resolved',
  'closed',
] as const;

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

const SATISFACTION_DISPLAY: Record<
  string,
  { emoji: string; label: string; color: string }
> = {
  positive: { emoji: '😊', label: 'Satisfied', color: 'text-green-500' },
  neutral: { emoji: '😐', label: 'It was okay', color: 'text-amber-500' },
  negative: { emoji: '😞', label: 'Not satisfied', color: 'text-red-500' },
};

function isNearBottom(el: HTMLElement, threshold = 150): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
}

type TicketForCopy = {
  id: string;
  subject: string;
  status: string;
  priority: string;
  createdAt: Date | string;
  creator: { name: string | null; email: string | null } | null;
  messages: Array<{ isStaff: boolean; body: string; createdAt: Date | string }>;
};

/** Render the ticket + thread as plain text optimized for pasting into an LLM. */
function buildTicketConversationText(ticket: TicketForCopy): string {
  const lines: string[] = [
    `# Support Ticket — ${ticket.subject}`,
    '',
    `- ID: ${ticket.id}`,
    `- Status: ${STATUS_LABELS[ticket.status] ?? ticket.status}`,
    `- Priority: ${PRIORITY_LABELS[ticket.priority] ?? ticket.priority}`,
    `- Created: ${new Date(ticket.createdAt).toISOString()}`,
  ];
  if (ticket.creator) {
    lines.push(
      `- Customer: ${ticket.creator.name ?? 'Unknown'} <${ticket.creator.email ?? ''}>`
    );
  }
  lines.push('', `## Conversation (${ticket.messages.length} messages)`, '');
  for (const m of ticket.messages) {
    const role = m.isStaff ? 'STAFF' : 'CUSTOMER';
    const name = m.isStaff
      ? 'Staff'
      : (ticket.creator?.name ?? ticket.creator?.email ?? 'Customer');
    lines.push(
      `### [${role}] ${name} — ${new Date(m.createdAt).toISOString()}`,
      m.body,
      ''
    );
  }
  return lines.join('\n');
}

export default function AdminTicketDetailPage() {
  const id = useParams().id as string;
  const hydrated = useHydrated();
  const { data, isPending, error } = useSession();
  if (!hydrated || isPending || error || !data?.user.id || !data.session?.id)
    return null;
  const sessionKey = JSON.stringify([
    data.user.id,
    data.session.id,
    data.session.activeOrganizationId,
  ]);
  return (
    <StaffThread
      key={JSON.stringify([id, sessionKey])}
      id={id}
      viewer={{ id: data.user.id, role: data.user.role }}
    />
  );
}
function StaffThread({ id, viewer }: { id: string; viewer: TicketViewer }) {
  const __ = useAdminTranslations();
  const confirm = useSupportConfirm();
  const utils = trpc.useUtils();
  const attempt = useReplyAttempt();

  const [edit, setEdit] = useState<{
    id: string;
    body: string;
    base: string | null;
  } | null>(null);
  const upload = useSupportFile(__, id, true);
  const [copied, setCopied] = useState(false);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const shouldScrollRef = useRef(true);

  const [refresh] = useState(() => crypto.randomUUID());
  const history = trpc.support.adminGet.useInfiniteQuery(
    { id, refresh },
    {
      gcTime: typeof window === 'undefined' ? Infinity : 0,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      refetchInterval: 30000,
      getNextPageParam: (page) => page.nextCursor ?? undefined,
      retry: false,
    }
  );
  const { isLoading } = history;
  const latest = history.data?.pages[0];
  const ticket =
    !history.isError && latest && history.data
      ? {
          ...latest,
          messages: history.data.pages
            .slice()
            .reverse()
            .flatMap((page) => page.messages),
        }
      : undefined;
  const lastMessage = ticket?.messages.at(-1)?.id;

  // Track scroll position to decide auto-scroll
  const handleScroll = useCallback(() => {
    if (messagesContainerRef.current) {
      shouldScrollRef.current = isNearBottom(messagesContainerRef.current);
    }
  }, []);

  // A push is a hint. Re-read all visible pages together so no reply is skipped at a page boundary.
  useChannel<TicketWsEvent>(`support:${id}`, (event) => {
    if (
      event.ticketId === id &&
      (event.type === 'ticket_message' || event.type === 'ticket_status')
    )
      void utils.support.adminGet.invalidate({ id });
  });

  // Auto-scroll only when near bottom
  useEffect(() => {
    if (shouldScrollRef.current && messagesContainerRef.current) {
      messagesContainerRef.current.scrollTop =
        messagesContainerRef.current.scrollHeight;
    }
  }, [lastMessage]);

  async function refreshTicket() {
    await Promise.all([
      utils.support.adminGet.invalidate({ id }),
      utils.support.adminList.invalidate(),
    ]);
  }
  const saveDraft = trpc.support.adminDraft.useMutation({
    onSuccess: async (result) => {
      await utils.support.adminGet.invalidate({ id });
      setEdit(null);
      toast.success(
        result.revision ? __('Draft saved') : __('Draft discarded')
      );
    },
    onError: (err) => {
      toast.error(err.message);
      void utils.support.adminGet.invalidate({ id });
    },
  });
  const staffReply = trpc.support.adminReply.useMutation({
    onSuccess: () => {
      attempt.clear();
      setEdit(null);
      shouldScrollRef.current = true;
      toast.success(__('Reply sent'));
      upload.reset();
      void refreshTicket();
    },
    onError: (err) => {
      if (err.data?.code === 'CONFLICT') attempt.clear();
      toast.error(err.message);
      void refreshTicket();
    },
  });

  const changeStatus = trpc.support.changeStatus.useMutation({
    onSuccess: () => {
      toast.success(__('Status updated'));
      void refreshTicket();
    },
    onError: (err) => {
      toast.error(err.message);
      void refreshTicket();
    },
  });

  const assign = trpc.support.assign.useMutation({
    onSuccess: () => {
      toast.success(__('Assignment updated'));
    },
    onSettled: async () => {
      await Promise.all([
        utils.support.adminGet.invalidate({ id }),
        utils.support.adminList.invalidate(),
      ]);
    },
    onError: (err) => toast.error(err.message),
  });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-20">
        <Loader2 className="h-6 w-6 animate-spin text-(--text-muted)" />
      </div>
    );
  }

  if (history.isError)
    return (
      <div role="alert" className="p-4">
        {__('Could not load this ticket.')}{' '}
        <button
          type="button"
          className="underline"
          disabled={history.isFetching}
          onClick={() => void history.refetch()}
        >
          {__('Retry')}
        </button>
      </div>
    );
  if (!ticket) {
    return (
      <div className="py-12 text-center">
        <p className="text-(--text-muted)">{__('Ticket not found.')}</p>
        <Link
          href={adminPanel.settingsSupport}
          className="mt-2 inline-block text-sm text-brand-500"
        >
          {__('Back to tickets')}
        </Link>
      </div>
    );
  }

  const isClosed = ticket.status === 'closed';
  const draft = ticket.staffDraft.draft;
  const local = edit?.id === id ? edit : null;
  const revision = draft?.revision ?? null;
  const stale = !!local && local.base !== revision;
  const replyBody = local?.body ?? draft?.body ?? '';
  const saving =
    saveDraft.isPending || staffReply.isPending || changeStatus.isPending;
  const seen = {
    status: ticket.status as (typeof STATUSES)[number],
    latest: lastMessage ?? null,
  };
  const needsSave = !!draft && draft.body !== replyBody.trim();
  const canSend =
    !upload.busy && !saving && !stale && !needsSave && !!replyBody.trim();

  function handleReply(e: React.FormEvent) {
    e.preventDefault();
    if (!canSend) return;
    staffReply.mutate(
      attempt.prepare({
        ticketId: id,
        body: replyBody.trim(),
        draftRevision: draft?.revision,
        fileId: upload.id,
        seen,
      })
    );
  }

  // Changing status with unsent text in the reply box would silently lose
  // that message — confirm and send it first.
  async function handleStatusChange(status: string) {
    if (!ticket || status === ticket.status || stale || saving) return;
    if (needsSave) {
      toast.error(__('Save your changes to the draft first.'));
      return;
    }
    if (upload.id || upload.busy) {
      toast.error(__('Send or remove the attachment first.'));
      return;
    }
    const typed = draft ? '' : replyBody.trim();
    if (typed) {
      const ok = await confirm({
        title: __('Unsent reply'),
        message: __(
          'You have an unsent reply in the box. Send it before changing the status?'
        ),
        confirmLabel: __('Send & change status'),
      });
      if (!ok) return;
      staffReply.mutate(
        attempt.prepare({
          ticketId: id,
          body: typed,
          seen,
          statusAfter: status as (typeof STATUSES)[number],
        })
      );
      return;
    }
    changeStatus.mutate({
      ticketId: id,
      status: status as (typeof STATUSES)[number],
      seen,
    });
  }

  async function handleCopyConversation() {
    if (!ticket || history.hasNextPage || history.isFetching) return;
    try {
      await navigator.clipboard.writeText(buildTicketConversationText(ticket));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error(__('Failed to copy to clipboard'));
    }
  }

  function handleAssignment(assignedTo: string | null) {
    if (!ticket || assign.isPending || assignedTo === ticket.assignedTo) return;
    assign.mutate({
      ticketId: id,
      assignedTo,
      expectedAssignedTo: ticket.assignedTo,
    });
  }

  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">
          <div className="flex items-center gap-3">
            <Link
              href={adminPanel.settingsSupport}
              className="rounded-md p-1.5 text-(--text-muted) hover:bg-(--surface-secondary)"
            >
              <ArrowLeft className="h-5 w-5" />
            </Link>
            <h1 className="truncate text-2xl font-bold text-(--text-primary)">
              {ticket.subject}
            </h1>
          </div>
        </div>
      </header>
      <main className="dash-main">
        <div className="dash-inner support-detail-page">
          <div className="flex flex-col gap-6 lg:flex-row">
            {/* Main content — messages + reply */}
            <div className="min-w-0 flex-1">
              {/* Conversation header */}
              <div className="mb-3 flex items-center justify-between">
                <h3 className="text-sm font-medium text-(--text-secondary)">
                  {__('Conversation')}
                  {ticket.topic && <> · {topicLabel(ticket.topic, __)}</>}
                </h3>
                <button
                  type="button"
                  onClick={handleCopyConversation}
                  disabled={history.hasNextPage || history.isFetching}
                  className="btn btn-secondary btn-sm"
                  title={__(
                    'Copy the full conversation to clipboard (LLM-friendly format)'
                  )}
                >
                  {copied ? (
                    <Check className="h-4 w-4" />
                  ) : (
                    <Copy className="h-4 w-4" />
                  )}
                  {history.hasNextPage
                    ? __('Load all replies to copy')
                    : copied
                      ? __('Copied!')
                      : __('Copy conversation')}
                </button>
              </div>
              {/* Messages */}
              <div
                ref={messagesContainerRef}
                onScroll={handleScroll}
                className="mb-6 max-h-[60vh] space-y-3 overflow-y-auto"
              >
                {history.hasNextPage && (
                  <button
                    type="button"
                    className="block rounded-md border px-3 py-2 text-sm"
                    disabled={history.isFetching}
                    onClick={() => {
                      shouldScrollRef.current = false;
                      void history.fetchNextPage({ cancelRefetch: false });
                    }}
                  >
                    {__('Load earlier replies')}
                  </button>
                )}
                {ticket.messages.map((msg) => (
                  <div
                    key={msg.id}
                    className={cn(
                      'card p-4',
                      msg.isStaff && 'border-l-2 border-l-brand-500'
                    )}
                  >
                    <div className="mb-2 flex items-center gap-2 text-xs text-(--text-muted)">
                      <span
                        className={cn(
                          'font-medium',
                          msg.isStaff
                            ? 'text-brand-500'
                            : 'text-(--text-primary)'
                        )}
                      >
                        {msg.isStaff
                          ? __('Staff')
                          : (ticket.creator?.name ??
                            ticket.creator?.email ??
                            __('Customer'))}
                      </span>
                      <span>{new Date(msg.createdAt).toLocaleString()}</span>
                    </div>
                    <div className="text-sm whitespace-pre-wrap text-(--text-primary)">
                      {msg.body}
                      {MessageActions && (
                        <MessageActions
                          ticket={ticket}
                          message={msg}
                          viewer={viewer}
                        />
                      )}
                      {ticket.unreadMessage === msg.id &&
                        lastMessage === msg.id && (
                          <TicketReadMarker
                            key={msg.id}
                            ticketId={id}
                            messageId={msg.id}
                            staff={true}
                          />
                        )}
                      <SupportDownload
                        value={msg.attachments}
                        label={__('Download attachment')}
                      />
                    </div>
                  </div>
                ))}
              </div>

              {ThreadExtras && <ThreadExtras ticket={ticket} viewer={viewer} />}

              {draft && (
                <div className="card p-3">
                  <p>
                    {__(
                      'Private staff draft. Only sending it will notify the customer.'
                    )}
                  </p>
                  {isClosed && (
                    <p className="whitespace-pre-wrap">{draft.body}</p>
                  )}
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={
                      saving || stale || needsSave || !!upload.id || upload.busy
                    }
                    onClick={async () => {
                      if (
                        await confirm({
                          title: __('Discard draft?'),
                          message: __('Remove the saved staff reply?'),
                          confirmLabel: __('Discard draft'),
                        })
                      )
                        saveDraft.mutate({
                          ticketId: id,
                          action: 'discard',
                          expected: draft.revision,
                        });
                    }}
                  >
                    {__('Discard draft')}
                  </button>
                </div>
              )}
              {stale && (
                <div role="alert">
                  {__(
                    'The saved draft changed. Copy your text before loading the current version.'
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setEdit(null)}
                  >
                    {__('Load current version')}
                  </button>
                </div>
              )}

              {/* Reply form */}
              {!isClosed ? (
                <form onSubmit={handleReply} className="card p-4">
                  <label className="mb-2 block text-sm font-medium text-(--text-secondary)">
                    {__('Staff Reply')}
                  </label>
                  <textarea
                    required
                    maxLength={5000}
                    rows={4}
                    value={replyBody}
                    disabled={saving}
                    aria-label={__('Staff Reply')}
                    onChange={(e) =>
                      setEdit({
                        id,
                        body: e.target.value,
                        base: local ? local.base : revision,
                      })
                    }
                    className="textarea mb-3"
                    placeholder={__('Type your reply...')}
                  />
                  {upload.field(saving || stale || needsSave)}
                  {ticket.staffDraft.available && (
                    <button
                      type="button"
                      className="btn btn-secondary mr-2"
                      disabled={
                        saving ||
                        upload.busy ||
                        !!upload.id ||
                        stale ||
                        !replyBody.trim() ||
                        (!!draft && !needsSave)
                      }
                      onClick={() =>
                        saveDraft.mutate({
                          ticketId: id,
                          action: 'save',
                          body: replyBody.trim(),
                          expected: revision,
                        })
                      }
                    >
                      {__('Save draft')}
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={!canSend}
                    className="btn btn-primary disabled:opacity-50"
                  >
                    {staffReply.isPending ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Send className="h-4 w-4" />
                    )}
                    {__('Send Reply')}
                  </button>
                </form>
              ) : (
                <div className="card p-4 text-center text-sm text-(--text-muted)">
                  <div>{__('This ticket is closed.')}</div>
                  <button
                    type="button"
                    onClick={() =>
                      changeStatus.mutate({
                        ticketId: id,
                        status: 'awaiting_admin',
                        seen,
                      })
                    }
                    disabled={saving}
                    className="btn btn-secondary btn-sm mt-3 disabled:opacity-50"
                  >
                    <RotateCcw className="h-4 w-4" />
                    {__('Reopen Ticket')}
                  </button>
                  {ticket.satisfaction &&
                    SATISFACTION_DISPLAY[ticket.satisfaction] && (
                      <div className="mt-2 text-xs">
                        {__('User feedback')}:{' '}
                        <span
                          className={
                            SATISFACTION_DISPLAY[ticket.satisfaction].color
                          }
                        >
                          {SATISFACTION_DISPLAY[ticket.satisfaction].emoji}{' '}
                          {__(SATISFACTION_DISPLAY[ticket.satisfaction].label)}
                        </span>
                        {ticket.satisfactionComment && (
                          <p className="mt-1 text-(--text-muted) italic">
                            &ldquo;{ticket.satisfactionComment}&rdquo;
                          </p>
                        )}
                      </div>
                    )}
                </div>
              )}
            </div>

            {/* Sidebar — ticket metadata + actions */}
            <div className="shrink-0 space-y-4 lg:w-72">
              {/* Info card */}
              <div className="card space-y-3 p-4">
                <h3 className="text-sm font-semibold text-(--text-primary)">
                  {__('Details')}
                </h3>
                <div className="stat-grid">
                  <div className="stat-row">
                    <span className="stat-label">{__('Status')}</span>
                    <span className="stat-value text-sm">
                      {__(STATUS_LABELS[ticket.status] ?? ticket.status)}
                    </span>
                  </div>
                  <div className="stat-row">
                    <span className="stat-label">{__('Priority')}</span>
                    <span className="stat-value text-sm">
                      {__(PRIORITY_LABELS[ticket.priority] ?? ticket.priority)}
                    </span>
                  </div>
                  <div className="stat-row">
                    <span className="stat-label">{__('Created')}</span>
                    <span className="stat-value text-sm">
                      {new Date(ticket.createdAt).toLocaleDateString()}
                    </span>
                  </div>
                  {ticket.creator && (
                    <div className="stat-row">
                      <span className="stat-label">{__('From')}</span>
                      <span className="stat-value truncate text-sm">
                        {ticket.creator.name ?? ticket.creator.email}
                      </span>
                    </div>
                  )}
                  {ticket.assignedTo && (
                    <div className="stat-row">
                      <span className="stat-label">{__('Assigned')}</span>
                      <span className="stat-value truncate text-xs">
                        {ticket.assignedTo}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {SidebarExtras && (
                <SidebarExtras ticket={ticket} viewer={viewer} />
              )}

              {/* Status change */}
              <div className="card p-4">
                <h3 className="mb-2 text-sm font-semibold text-(--text-primary)">
                  {__('Change Status')}
                </h3>
                <select
                  value={ticket.status}
                  onChange={(e) => void handleStatusChange(e.target.value)}
                  disabled={saving}
                  className="select w-full"
                >
                  {STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {__(STATUS_LABELS[s])}
                    </option>
                  ))}
                </select>
              </div>

              {/* Assignment */}
              <div className="card p-4">
                <h3 className="mb-2 text-sm font-semibold text-(--text-primary)">
                  {__('Assignment')}
                </h3>
                <select
                  className="select mb-2 w-full"
                  aria-label={__('Assign to staff')}
                  value={ticket.assignedTo ?? ''}
                  onChange={(event) =>
                    handleAssignment(event.target.value || null)
                  }
                  disabled={assign.isPending}
                >
                  <option value="">{__('Not assigned')}</option>
                  {ticket.assignedTo &&
                    !ticket.assignees.some(
                      (staff) => staff.id === ticket.assignedTo
                    ) && (
                      <option value={ticket.assignedTo} disabled>
                        {__('Unavailable staff member')}
                      </option>
                    )}
                  {ticket.assignees.map((staff) => (
                    <option key={staff.id} value={staff.id}>
                      {staff.name} ({staff.id.slice(0, 8)})
                    </option>
                  ))}
                </select>
                {ticket.assignedTo ? (
                  <div className="space-y-2">
                    <p className="truncate text-xs text-(--text-muted)">
                      {ticket.assignedTo}
                    </p>
                    <button
                      onClick={() => handleAssignment(null)}
                      disabled={assign.isPending}
                      className="btn btn-secondary btn-sm w-full disabled:opacity-50"
                    >
                      {__('Unassign')}
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </main>
    </>
  );
}
