'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { ArrowLeft, Loader2, Send, X } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';

import { adminPanel } from '@/config/routes';
import { useChatAttempt } from '@/core-support/components/useReplyAttempt';
import { useChannel } from '@/core/lib/realtime/ws-client';
import { useSession } from '@/lib/auth-client';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';
import { toast } from '@/store/toast-store';

interface ChatWsEvent {
  type: 'chat_message' | 'chat_status';
  id?: string;
  sessionId: string;
  role?: string;
  body?: string;
  createdAt?: string;
  status?: string;
}

const STATUS_LABELS: Record<string, string> = {
  ai_active: 'AI Active',
  agent_active: 'Agent Active',
  escalated: 'Escalated',
  closed: 'Closed',
};

const ROLE_LABELS: Record<string, string> = {
  user: 'User',
  ai: 'AI',
  agent: 'Agent',
};

function isNearBottom(el: HTMLElement, threshold = 150): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
}

export default function AdminChatDetailPage() {
  const params = useParams();
  const id = params.id as string;
  const { data, isPending, error } = useSession();
  if (isPending || error || !data?.user.id || !data.session?.id) return null;
  const sessionKey = JSON.stringify([
    data.user.id,
    data.session.id,
    data.session.activeOrganizationId,
  ]);
  return <ChatDetail key={JSON.stringify([id, sessionKey])} id={id} />;
}
function ChatDetail({ id }: { id: string }) {
  const __ = useAdminTranslations();
  const utils = trpc.useUtils();
  const shouldScrollRef = useRef(true);
  const [scope] = useState(() => crypto.randomUUID());
  const [pages, setPages] = useState<string[]>([]);
  const before = pages.at(-1);
  function show(next: string[]) {
    shouldScrollRef.current = true;
    setPages(next);
  }
  const { prepare, clear } = useChatAttempt();
  const [replyBody, setReplyBody] = useState('');
  const [status, setStatus] = useState<string>('ai_active');
  const [prevSessionStatus, setPrevSessionStatus] = useState<
    string | undefined
  >(undefined);
  const messagesRef = useRef<HTMLDivElement>(null);

  const {
    data: session,
    isLoading,
    refetch,
    isError,
  } = trpc.supportChat.adminGet.useQuery(
    { id, before, refresh: scope },
    {
      retry: false,
      refetchOnWindowFocus: true,
      gcTime: 0,
      refetchInterval: 30000,
    }
  );
  if (isError && replyBody) setReplyBody('');
  const refresh = () => {
    void utils.supportChat.adminGet.invalidate({ id });
    void utils.supportChat.adminList.invalidate();
    void utils.supportChat.getStats.invalidate();
  };
  const replyMut = trpc.supportChat.adminReply.useMutation({
    onSuccess: (_result, sent) => {
      clear();
      setReplyBody((current) => (current.trim() === sent.body ? '' : current));
      refresh();
    },
    onError: (err) => {
      refresh();
      toast.error(err.message);
    },
  });
  const closeMut = trpc.supportChat.adminClose.useMutation({
    onSuccess: () => {
      setStatus('closed');
      refresh();
      toast.success(__('Chat closed'));
    },
    onError: (err) => {
      refresh();
      toast.error(err.message);
    },
  });

  // Track status — adjust state during render (React docs pattern)
  if (session?.status && session.status !== prevSessionStatus) {
    setPrevSessionStatus(session.status);
    setStatus(session.status);
  }

  // Real-time updates
  useChannel<ChatWsEvent>(
    `supportChat:${id}`,
    useCallback(
      (event: ChatWsEvent) => {
        if (event.type === 'chat_message') {
          utils.supportChat.adminGet.invalidate({ id });
        }
        if (event.type === 'chat_status' && event.status) {
          setStatus(event.status);
          void utils.supportChat.adminGet.invalidate({ id });
        }
      },
      [id, utils]
    )
  );

  // Auto-scroll
  useEffect(() => {
    const el = messagesRef.current;
    if (el && shouldScrollRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [session?.messages]);

  const handleScroll = useCallback(() => {
    if (messagesRef.current) {
      shouldScrollRef.current = isNearBottom(messagesRef.current);
    }
  }, []);

  const latest = session?.messages.at(-1)?.id ?? null;
  const seen = session
    ? {
        status: session.status,
        latest,
        ticketId: session.ticketId,
        emailRequested: session.emailRequested,
      }
    : undefined;
  const handleReply = () => {
    const body = replyBody.trim();
    if (
      !seen ||
      closeMut.isPending ||
      replyMut.isPending ||
      before ||
      !body ||
      session?.ticketId ||
      status === 'closed'
    )
      return;
    replyMut.mutate({ ...prepare(id, body), seen });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleReply();
    }
  };

  if (isLoading) {
    return (
      <main className="dash-main">
        <div className="dash-inner flex items-center justify-center py-20">
          <Loader2 className="h-6 w-6 animate-spin text-(--text-muted)" />
        </div>
      </main>
    );
  }

  if (isError || !session) {
    return (
      <main className="dash-main">
        <div className="dash-inner py-20 text-center text-(--text-muted)">
          {isError
            ? __('Chat unavailable. Refresh to check your access.')
            : __('Chat session not found.')}
          {isError && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void refetch()}
            >
              {__('Retry')}
            </button>
          )}
          {before && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => show([])}
            >
              {__('Latest messages')}
            </button>
          )}
        </div>
      </main>
    );
  }

  const isClosed = status === 'closed';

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
            <h1 className="text-xl font-bold text-(--text-primary)">
              {__('Live Chat')}
            </h1>
            <span
              className={cn(
                'badge',
                status === 'ai_active' && 'badge-published',
                status === 'agent_active' && 'badge-scheduled',
                status === 'escalated' && 'badge-scheduled',
                status === 'closed' && 'badge-draft'
              )}
            >
              {__(STATUS_LABELS[status] ?? status)}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {session.ticketId && (
              <Link
                href={adminPanel.settingsSupportDetail(session.ticketId)}
                className="btn btn-secondary btn-sm"
              >
                {__('View Ticket')}
              </Link>
            )}
            {!before && !isClosed && (
              <button
                onClick={() => closeMut.mutate({ sessionId: id, seen })}
                disabled={closeMut.isPending || replyMut.isPending}
                className="btn btn-danger btn-sm"
              >
                <X className="mr-1 inline h-4 w-4" />
                {__('Close Chat')}
              </button>
            )}
          </div>
        </div>
      </header>
      <main className="dash-main">
        <div className="dash-inner">
          {session.emailRequested && (
            <p className="mt-4 text-sm font-medium">
              {__(
                'The visitor requested a reply by email. The address is unverified. Do not send private account details.'
              )}
            </p>
          )}
          {(session.hasEarlier || before) && (
            <div className="mt-2 flex flex-wrap gap-2">
              {session.hasEarlier && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={replyMut.isPending || closeMut.isPending}
                  onClick={() => {
                    const oldest = session.messages[0]?.id;
                    if (oldest) show([...pages, oldest]);
                  }}
                >
                  {__('Older messages')}
                </button>
              )}
              {pages.length > 1 && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => show(pages.slice(0, -1))}
                >
                  {__('Newer messages')}
                </button>
              )}
              {before && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => show([])}
                >
                  {__('Latest messages')}
                </button>
              )}
            </div>
          )}
          {/* Info bar */}
          <div className="mt-4 flex flex-wrap gap-4 text-sm [overflow-wrap:anywhere] text-(--text-muted)">
            <span>
              <strong>{__('Visitor')}:</strong>{' '}
              {session.creator
                ? `${session.creator.name ?? session.creator.email}`
                : session.email
                  ? session.email
                  : `${session.id.slice(0, 12)}…`}
            </span>
            {session.email &&
              session.creator &&
              session.email !== session.creator.email && (
                <span>
                  <strong>{__('Chat email')}:</strong> {session.email}
                </span>
              )}
            <span>
              <strong>{__('Started')}:</strong>{' '}
              {new Date(session.createdAt).toLocaleString()}
            </span>
            {session.subject && (
              <span>
                <strong>{__('Subject')}:</strong> {session.subject}
              </span>
            )}
          </div>

          {/* Messages */}
          <div
            className="mt-4 flex flex-col"
            style={{ height: 'max(15rem, calc(100dvh - 20rem))' }}
          >
            <div
              ref={messagesRef}
              onScroll={handleScroll}
              className="card flex-1 space-y-3 overflow-y-auto p-4"
            >
              {session.messages.map((msg) => (
                <div
                  key={msg.id}
                  className={cn(
                    'flex',
                    msg.role === 'user' ? 'justify-end' : 'justify-start'
                  )}
                >
                  <div
                    className={cn(
                      'max-w-[70%] min-w-0 rounded-xl px-4 py-2 text-sm [overflow-wrap:anywhere] whitespace-pre-wrap',
                      msg.role === 'user' &&
                        'bg-(--surface-inset) text-(--text-primary)',
                      msg.role === 'ai' &&
                        'border-l-2 border-(--text-muted) bg-(--surface-secondary) text-(--text-primary)',
                      msg.role === 'agent' &&
                        'border-l-2 border-brand-500 bg-(--surface-secondary) text-(--text-primary)'
                    )}
                  >
                    <div className="mb-0.5 text-xs font-semibold text-(--text-muted)">
                      {__(ROLE_LABELS[msg.role] ?? msg.role)}{' '}
                      <span className="font-normal">
                        {new Date(msg.createdAt).toLocaleTimeString()}
                      </span>
                    </div>
                    {msg.body}
                  </div>
                </div>
              ))}
            </div>

            {/* Reply input */}
            {!before && !isClosed && !session.ticketId && (
              <div className="mt-3 flex gap-2">
                <textarea
                  value={replyBody}
                  onChange={(e) => {
                    clear();
                    setReplyBody(e.target.value);
                  }}
                  onKeyDown={handleKeyDown}
                  aria-label={__('Reply as agent...')}
                  placeholder={__('Reply as agent...')}
                  rows={2}
                  className="input min-w-0 flex-1 resize-none"
                />
                <button
                  aria-label={__('Send')}
                  onClick={handleReply}
                  disabled={
                    !replyBody.trim() ||
                    replyMut.isPending ||
                    closeMut.isPending
                  }
                  className="btn btn-primary self-end"
                >
                  {replyMut.isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Send className="h-4 w-4" />
                  )}
                </button>
              </div>
            )}
          </div>
        </div>
      </main>
    </>
  );
}
