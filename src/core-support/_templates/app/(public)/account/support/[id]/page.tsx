'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { ArrowLeft, Loader2, Send } from 'lucide-react';
import { useParams } from 'next/navigation';
import type { z } from 'zod';

import { Link } from '@/components/Link';
import { accountRoutes } from '@/config/routes';
import {
  SupportDownload,
  useSupportFile,
} from '@/core-support/components/SupportFile';
import { TicketReadMarker } from '@/core-support/components/TicketReadMarker';
import {
  supportRequest,
  useSupportLifetime,
} from '@/core-support/components/support-request';
import { useReplyAttempt } from '@/core-support/components/useReplyAttempt';
import { useTicketViewer } from '@/core-support/components/useSupportViewer';
import type { seenTicket } from '@/core-support/lib/reply-receipt';
import type { TicketViewer } from '@/core-support/lib/ticket-viewer';
import { topicLabel } from '@/core-support/lib/topic-contract';
import { LoadingState } from '@/core/components/LoadingState';
import { useTabReceipt } from '@/core/hooks/useTabReceipt';
import { useChannel } from '@/core/lib/realtime/ws-client';
import { dataTranslations, useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';

type Seen = z.infer<typeof seenTicket>;

const _d = dataTranslations('General');

const SATISFACTION_OPTIONS = [
  { value: 'negative' as const, emoji: '😞', label: _d('Not satisfied') },
  { value: 'neutral' as const, emoji: '😐', label: _d('It was okay') },
  { value: 'positive' as const, emoji: '😊', label: _d('Satisfied') },
];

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

function isNearBottom(el: HTMLElement, threshold = 150): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
}

export default function TicketDetailPage() {
  const id = useParams().id as string;
  const session = useTicketViewer();
  if (!session?.owner) return null;
  const { owner, organization } = session;
  const viewer = { owner, organization };
  return (
    <CustomerThread
      key={JSON.stringify([id, session.key])}
      appealOnly={session.appealOnly}
      id={id}
      viewer={viewer}
    />
  );
}
function CustomerThread({
  id,
  viewer,
  appealOnly,
}: {
  id: string;
  viewer: TicketViewer;
  appealOnly: boolean;
}) {
  const __ = useBlankTranslations();
  const active = useSupportLifetime();
  const utils = trpc.useUtils();
  const attempt = useReplyAttempt();
  const [refresh] = useState(() => crypto.randomUUID());
  const upload = useSupportFile(__, id, false, viewer);
  const [replyBody, setReplyBody] = useState('');
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const shouldScrollRef = useRef(true);

  const history = trpc.support.get.useInfiniteQuery(
    { id, viewer, refresh },
    {
      gcTime: 0,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      getNextPageParam: (page) => page.nextCursor ?? undefined,
      retry: false,
    }
  );
  const { isLoading } = history;
  const latest = history.data?.pages[0];
  const ticket =
    !history.isError &&
    !history.isPlaceholderData &&
    latest?.id === id &&
    history.data &&
    history.data.pages.every(
      (page) =>
        page.id === id &&
        page.browserKey === latest.browserKey &&
        page.replyScope === latest.replyScope
    )
      ? {
          ...latest,
          messages: history.data.pages
            .slice()
            .reverse()
            .flatMap((page) => page.messages),
        }
      : undefined;
  const lastMessage = ticket?.messages.at(-1)?.id;
  const browserKey = ticket?.browserKey;
  const { pending, mark, clear } = useTabReceipt(
    ticket?.replyScope ? 'support-reply:' + ticket.replyScope : null
  );
  const [submitted, setSubmitted] = useState<string | null>(null);
  const checking = pending && pending !== submitted ? pending : null;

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
      void utils.support.get.invalidate({ id });
  });

  // Auto-scroll only when near bottom
  useEffect(() => {
    if (shouldScrollRef.current && messagesContainerRef.current) {
      messagesContainerRef.current.scrollTop =
        messagesContainerRef.current.scrollHeight;
    }
  }, [lastMessage]);

  const reply = trpc.support.reply.useMutation({
    ...supportRequest,
    onSuccess: (_, input) => {
      if (!active.current) return;
      if (input.requestId) clear(input.requestId);
      setSubmitted(null);
      attempt.clear();
      setReplyBody('');
      upload.reset();
      void utils.support.get.invalidate({ id });
      void utils.support.list.invalidate();
      void utils.support.unreadCount.invalidate();
      shouldScrollRef.current = true;
    },
    onError: (error, input) => {
      if (!active.current) return;
      // Only a definitive conflict permits a new attempt on an unchanged draft.
      if (error.data?.code === 'CONFLICT') {
        if (input.requestId) clear(input.requestId);
        setSubmitted(null);
        attempt.clear();
      }
      void utils.support.get.invalidate({ id });
    },
  });

  const closeTicket = trpc.support.close.useMutation({
    ...supportRequest,
    onSettled: () => {
      if (!active.current) return;
      void utils.support.get.invalidate({ id });
      void utils.support.list.invalidate();
      void utils.support.unreadCount.invalidate();
    },
  });

  if (isLoading || history.isPlaceholderData) {
    return (
      <div className="flex items-center justify-center py-12">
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
  if (!ticket || !browserKey || !ticket.replyScope) {
    return (
      <div className="py-12 text-center">
        <p className="text-(--text-secondary)">{__('Ticket not found.')}</p>
        <Link
          href={accountRoutes.support}
          className="mt-2 inline-block text-sm text-brand-500"
        >
          {__('Back to tickets')}
        </Link>
      </div>
    );
  }

  const isClosed = ticket.status === 'closed' || ticket.status === 'resolved';
  const seen: Seen = {
    status: ticket.status as Seen['status'],
    latest: lastMessage ?? null,
  };

  function handleReply(e: React.FormEvent) {
    e.preventDefault();
    if (
      !browserKey ||
      checking ||
      !replyBody.trim() ||
      history.isFetching ||
      upload.busy ||
      reply.isPending ||
      closeTicket.isPending
    )
      return;
    const next = attempt.prepare({
      ticketId: id,
      seen,
      body: replyBody.trim(),
      fileId: upload.id,
    });
    if (pending && pending !== next.requestId) clear(pending);
    if (pending !== next.requestId && !mark(next.requestId)) return;
    setSubmitted(next.requestId);
    reply.mutate({ ...next, browserKey });
  }

  return (
    <div>
      {/* Header */}
      <div className="mb-6 flex flex-wrap items-start gap-3">
        <Link
          href={accountRoutes.support}
          className="mt-0.5 rounded-lg p-1.5 text-(--text-muted) hover:bg-(--surface-secondary)"
        >
          <ArrowLeft size={20} />
        </Link>
        <div className="min-w-0 flex-1 basis-44 wrap-anywhere">
          <h1 className="text-2xl font-bold">{ticket.subject}</h1>
          {ticket.topic && (
            <p className="text-sm text-(--text-muted)">
              {topicLabel(ticket.topic, __)}
            </p>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-3 text-sm text-(--text-muted)">
            <span
              className={cn(
                'inline-block rounded-full px-2.5 py-0.5 text-xs font-medium',
                STATUS_COLORS[ticket.status] ?? ''
              )}
            >
              {__(STATUS_LABELS[ticket.status] ?? ticket.status)}
            </span>
            <span>
              {__('Priority:')} {ticket.priority}
            </span>
            <span>
              {__('Created:')} {new Date(ticket.createdAt).toLocaleDateString()}
            </span>
          </div>
        </div>
        {!isClosed && (
          <button
            onClick={() =>
              closeTicket.mutate({ ticketId: id, seen, browserKey })
            }
            disabled={
              closeTicket.isPending ||
              reply.isPending ||
              upload.busy ||
              history.isFetching ||
              Boolean(checking) ||
              Boolean(replyBody.trim() || upload.id)
            }
            className="shrink-0 rounded-lg border border-(--border-primary) px-3 py-1.5 text-sm text-(--text-secondary) transition-colors hover:bg-(--surface-secondary) disabled:opacity-50"
          >
            {closeTicket.isPending ? __('Closing...') : __('Close Ticket')}
          </button>
        )}
      </div>

      {!isClosed && closeTicket.error && (
        <p role="alert">{__('Check for newer replies and try again.')}</p>
      )}
      {/* Messages */}
      <div
        ref={messagesContainerRef}
        onScroll={handleScroll}
        className="mb-6 max-h-[60vh] space-y-4 overflow-y-auto"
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
              'rounded-lg p-4',
              msg.isStaff
                ? 'border border-(--border-primary) bg-(--surface-secondary)'
                : 'border border-brand-500/20 bg-brand-500/5'
            )}
          >
            <div className="mb-2 flex items-center gap-2 text-xs text-(--text-muted)">
              <span className="font-medium">
                {msg.isStaff ? __('Staff') : __('You')}
              </span>
              <span>{new Date(msg.createdAt).toLocaleString()}</span>
            </div>
            <div className="text-sm wrap-anywhere whitespace-pre-wrap">
              {msg.body}
              {ticket.unreadMessage === msg.id && lastMessage === msg.id && (
                <TicketReadMarker
                  key={msg.id}
                  ticketId={id}
                  messageId={msg.id}
                  staff={false}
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

      {/* Reply form */}
      {checking ? (
        <ReplyDelivery
          key={checking}
          ticketId={id}
          requestId={checking}
          browserKey={browserKey}
          finish={() => {
            clear(checking);
            void utils.support.get.invalidate({ id });
          }}
        />
      ) : !isClosed ? (
        <form
          onSubmit={handleReply}
          {...upload.drop(reply.isPending || closeTicket.isPending)}
          className="rounded-lg border border-(--border-primary) p-4"
        >
          <textarea
            required
            maxLength={5000}
            rows={3}
            disabled={reply.isPending || closeTicket.isPending}
            aria-label={__('Type your reply...')}
            value={replyBody}
            onChange={(e) => setReplyBody(e.target.value)}
            className="mb-3 w-full resize-y rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm"
            placeholder={__('Type your reply...')}
          />
          {upload.field(reply.isPending || closeTicket.isPending)}
          {reply.error && (
            <p role="alert" className="mb-2 text-sm text-danger-500">
              {reply.error.data?.code === 'CONFLICT'
                ? __('Check for newer replies and try again.')
                : reply.error.data?.code === 'TOO_MANY_REQUESTS'
                  ? __(
                      'Reply limit reached. Wait for a support response or try again later.'
                    )
                  : __('Could not confirm your reply.')}
            </p>
          )}
          <button
            type="submit"
            disabled={
              reply.isPending ||
              closeTicket.isPending ||
              upload.busy ||
              !replyBody.trim() ||
              history.isFetching
            }
            className="inline-flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-600 disabled:opacity-50"
          >
            {reply.isPending ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <Send size={16} />
            )}
            {__('Send Reply')}
          </button>
        </form>
      ) : (
        <>
          {replyBody.trim() && (
            <label className="mb-4 block text-sm">
              {__('Unsent reply')}
              <textarea
                className="mt-1 w-full rounded-lg border p-2"
                readOnly
                value={replyBody}
              />
            </label>
          )}
          {!appealOnly && (
            <ClosedTicketFeedback
              browserKey={browserKey}
              seen={seen}
              ticketId={id}
              satisfaction={ticket.satisfaction}
            />
          )}
        </>
      )}
    </div>
  );
}

function ReplyDelivery({
  ticketId,
  requestId,
  browserKey,
  finish,
}: {
  ticketId: string;
  requestId: string;
  browserKey: string;
  finish: () => void;
}) {
  const __ = useBlankTranslations();
  const [refresh] = useState(() => crypto.randomUUID());
  const status = trpc.support.replyStatus.useQuery(
    { ticketId, requestId, browserKey, refresh },
    {
      retry: false,
      gcTime: 0,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
    }
  );
  if (status.isPlaceholderData || status.isFetching || status.isPending)
    return <LoadingState>{__('Loading...')}</LoadingState>;
  const failed = status.isError || !status.data;
  return (
    <section className="space-y-3 rounded-lg border border-(--border-primary) p-4">
      {failed ? (
        <p role="alert">{__('Could not confirm your reply.')}</p>
      ) : (
        <p role="status">
          {status.data?.delivered
            ? __('Your reply was sent.')
            : __(
                'Your reply may still arrive. Check the conversation before sending again.'
              )}
        </p>
      )}
      <div className="flex flex-wrap gap-4">
        {!failed && (
          <button type="button" className="underline" onClick={finish}>
            {__('Continue')}
          </button>
        )}
        {(failed || !status.data?.delivered) && (
          <button
            type="button"
            className="underline"
            onClick={() => void status.refetch()}
          >
            {__('Retry')}
          </button>
        )}
      </div>
    </section>
  );
}
function ClosedTicketFeedback({
  browserKey,
  seen,
  ticketId,
  satisfaction,
}: {
  browserKey: string;
  seen: Seen;
  ticketId: string;
  satisfaction: string | null;
}) {
  const __ = useBlankTranslations();
  const [selected, setSelected] = useState<
    'negative' | 'neutral' | 'positive' | null
  >(null);
  const [comment, setComment] = useState('');
  const [submitted, setSubmitted] = useState(false);

  const active = useSupportLifetime();
  const utils = trpc.useUtils();
  const feedbackMutation = trpc.support.provideFeedback.useMutation({
    ...supportRequest,
    onSuccess: () => {
      if (active.current) setSubmitted(true);
    },
    onSettled: () => {
      if (!active.current) return;
      void utils.support.get.invalidate({ id: ticketId });
    },
  });

  const handleSubmit = () => {
    if (!selected || feedbackMutation.isPending) return;
    feedbackMutation.mutate({
      browserKey,
      seen,
      ticketId,
      satisfaction: selected,
      comment: comment.trim() || undefined,
    });
  };

  const hasFeedback = satisfaction != null || submitted;

  return (
    <div className="space-y-4 text-center">
      <div className="rounded-lg border border-(--border-primary) p-4 text-sm text-(--text-muted)">
        {seen.status === 'resolved'
          ? __('Resolved')
          : __('This ticket is closed.')}
      </div>

      {!hasFeedback && feedbackMutation.error && (
        <p role="alert">
          {__('Support could not confirm your request. Please try again.')}
        </p>
      )}
      {!hasFeedback ? (
        <div className="rounded-lg border border-(--border-primary) p-4">
          <p className="mb-3 text-sm text-(--text-secondary)">
            {__('How was your experience with our support?')}
          </p>
          <div className="mb-3 flex flex-wrap items-center justify-center gap-4">
            {SATISFACTION_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                disabled={feedbackMutation.isPending}
                aria-pressed={opt.value === selected}
                onClick={() => setSelected(opt.value)}
                className={cn(
                  'flex flex-col items-center gap-1 rounded-lg px-4 py-2 text-sm transition-all',
                  selected === opt.value
                    ? 'scale-110 bg-(--surface-secondary) ring-2 ring-brand-500'
                    : 'hover:bg-(--surface-secondary)'
                )}
              >
                <span className="text-2xl">{opt.emoji}</span>
                <span className="text-xs text-(--text-muted)">
                  {__(opt.label)}
                </span>
              </button>
            ))}
          </div>
          {selected != null && (
            <>
              <textarea
                aria-label={__('Tell us more (optional)...')}
                disabled={feedbackMutation.isPending}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder={__('Tell us more (optional)...')}
                maxLength={2000}
                rows={2}
                className="mb-3 w-full rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm"
              />
              <button
                type="button"
                onClick={handleSubmit}
                disabled={feedbackMutation.isPending}
                className="inline-flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-600 disabled:opacity-50"
              >
                {feedbackMutation.isPending
                  ? __('Sending...')
                  : __('Submit feedback')}
              </button>
            </>
          )}
        </div>
      ) : (
        <p className="text-sm text-(--text-muted)">
          {__('Thank you for your feedback!')}
        </p>
      )}

      <div className="text-sm">
        <Link
          href={accountRoutes.supportNew}
          className="text-brand-500 transition-colors hover:text-brand-600"
        >
          {__('Not satisfied with the outcome? Create a new ticket')}
        </Link>
      </div>
    </div>
  );
}
