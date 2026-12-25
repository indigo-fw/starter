'use client';

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { defaultSupportGreeting, defaultSupportPlaceholder } from '../config';
import './SupportChatWidget.css';
import {
  ArrowUpRight,
  Loader2,
  Mail,
  MessageCircle,
  Send,
  X,
} from 'lucide-react';

import { supportRequest } from '@/core-support/components/support-request';
import { useChatAttempt } from '@/core-support/components/useReplyAttempt';
import { chatLocator, openChatEvent } from '@/core-support/lib/open-chat';
import { useChannel } from '@/core/lib/realtime/ws-client';
import {
  getLocalStorageItem,
  setLocalStorageItem,
} from '@/core/lib/storage/local-storage';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';

// ─── Types ──────────────────────────────────────────────────────────────────

interface SupportChatMessage {
  id: string;
  role: string;
  body: string;
  createdAt: string;
}

interface SupportChatWsEvent {
  type: 'chat_message' | 'chat_status';
  sessionId: string;
}
export interface SupportChatWidgetProps {
  /** Translation function — pass useBlankTranslations() or a real translator */
  __: (s: string) => string;
  /** Greeting shown when the chat panel opens */
  welcomeMessage?: string;
  /** Input placeholder */
  placeholder?: string;
  /** Support tickets page URL — for "View Ticket" link */
  supportUrl?: (ticketId: string) => string;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

const visitorKey = 'indigo-visitor-id';
function getVisitorId(temporary: { current: string | null }): string {
  if (typeof window === 'undefined') return '';
  let id = getLocalStorageItem(visitorKey);
  if (!id) {
    // Keep an ephemeral credential only when storage was unavailable at creation.
    // Clearing a previously stored credential must still revoke this tab's access.
    if (temporary.current) return temporary.current;
    id = crypto.randomUUID();
    setLocalStorageItem(visitorKey, id);
    if (getLocalStorageItem(visitorKey) !== id) temporary.current = id;
  } else temporary.current = null;
  return id;
}

function isNearBottom(el: HTMLElement, threshold = 120): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
}

// ─── Component ──────────────────────────────────────────────────────────────

export function SupportChatWidget(props: SupportChatWidgetProps) {
  const [generation, setGeneration] = useState(0);
  const [open, setOpen] = useState(false);
  const retire = useCallback(() => setGeneration((value) => value + 1), []);
  return (
    <VisitorChat
      key={generation}
      {...props}
      open={open}
      setOpen={setOpen}
      retire={retire}
    />
  );
}

function VisitorChat({
  open,
  setOpen,
  retire,
  __,
  welcomeMessage,
  placeholder,
  supportUrl = (id) => `/account/support/${id}`,
}: SupportChatWidgetProps & {
  open: boolean;
  setOpen: (value: boolean) => void;
  retire: () => void;
}) {
  const panelId = useId();
  const temporary = useRef<string | null>(null);
  const bubble = useRef<HTMLButtonElement>(null);
  function closePanel() {
    setOpen(false);
    bubble.current?.focus();
  }
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionStatus, setSessionStatus] = useState<string>('ai_active');
  const [messages, setMessages] = useState<SupportChatMessage[]>([]);
  const { prepare, clear } = useChatAttempt();
  const [input, setInput] = useState('');
  const [isAiTyping, setIsAiTyping] = useState(false);
  const [ticketId, setTicketId] = useState<string | null>(null);
  const [startError, setStartError] = useState(open);
  const opening = useRef(false);
  const retryLink = useRef<string | null>(null);
  const memberLink = useRef(false);
  const [unread, setUnread] = useState(0);
  const [emailInput, setEmailInput] = useState('');
  const [emailCaptured, setEmailCaptured] = useState(false);
  const [needsEmail, setNeedsEmail] = useState(false);
  const [visitor, setVisitor] = useState(false);
  const [handoffError, setHandoffError] = useState<false | 'retry' | 'long'>(
    false
  );

  const messagesRef = useRef<HTMLDivElement>(null);
  const shouldScrollRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const startSession =
    trpc.supportChat.startSession.useMutation(supportRequest);
  const sendMessage = trpc.supportChat.sendMessage.useMutation(supportRequest);
  const escalateMut = trpc.supportChat.escalate.useMutation(supportRequest);
  const closeMut = trpc.supportChat.close.useMutation(supportRequest);

  const { mutateAsync: read } =
    trpc.supportChat.refreshSession.useMutation(supportRequest);
  const revision = useRef(0);
  const writing = useRef(0);
  const reading = useRef<number | null>(null);
  const queued = useRef(false);
  const active = useRef(false);
  useLayoutEffect(() => {
    const generation = revision;
    active.current = true;
    return () => {
      active.current = false;
      generation.current++;
      queued.current = false;
    };
  }, []);
  // Bind all requests to the visitor that opened this thread. Discard the whole
  // view before a new visitor can inherit an in-flight reply, history or draft.
  const owner = useRef<string | null>(null);
  const invalidateVisitor = useCallback(() => {
    if (!active.current) return;
    active.current = false;
    revision.current++;
    queued.current = false;
    retire();
  }, [retire]);
  const stillCurrent = useCallback(() => {
    if (!active.current) return false;
    const id = owner.current;
    if (id === null) return true;
    const stored = getLocalStorageItem(visitorKey);
    if ((stored || temporary.current) === id) return true;
    invalidateVisitor();
    return false;
  }, [invalidateVisitor]);
  useLayoutEffect(() => {
    function changed(event: StorageEvent) {
      if (!owner.current || (event.key !== visitorKey && event.key !== null))
        return;
      // A clear followed by a restore can happen before either event arrives.
      if (
        event.key === null ||
        (event.oldValue === owner.current && event.newValue !== owner.current)
      )
        invalidateVisitor();
      else stillCurrent();
    }
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [invalidateVisitor, stillCurrent]);
  const history = useRef<string[]>([]);
  const [pages, setPages] = useState<string[]>([]);
  const [hasEarlier, setHasEarlier] = useState(false);
  const [paging, setPaging] = useState(false);
  const [pageError, setPageError] = useState(false);
  const navigating = useRef(false);
  // A denied write is authoritative even when the subsequent read is offline.
  const forgetDenied = useCallback(
    (error: unknown) => {
      const code = (error as { data?: { code?: string } })?.data?.code;
      if (
        code !== 'NOT_FOUND' &&
        code !== 'FORBIDDEN' &&
        code !== 'UNAUTHORIZED' &&
        code !== 'PRECONDITION_FAILED'
      )
        return false;
      queued.current = false;
      setSessionStatus('ai_active');
      setVisitor(false);
      revision.current++;
      history.current = [];
      setPages([]);
      setHasEarlier(false);
      setPageError(false);
      setTicketId(null);
      clear();
      setSessionId(null);
      setMessages([]);
      setInput('');
      setEmailInput('');
      setNeedsEmail(false);
      setEmailCaptured(false);
      setIsAiTyping(false);
      setStartError(true);
      setUnread(0);
      setHandoffError(false);

      return true;
    },
    [clear]
  );

  const refresh = useCallback(
    async (destination?: string[]) => {
      if (!sessionId || opening.current || !stillCurrent() || !owner.current)
        return;
      if (writing.current) {
        if (!destination) queued.current = true;
        return;
      }
      if (destination) {
        if (navigating.current) return;
        navigating.current = true;
        setPaging(true);
        setPageError(false);
        revision.current++;
      }
      // A hung read from an older page must not suppress a new authorization check.
      const stamp = revision.current;
      if (!destination && (reading.current === stamp || navigating.current)) {
        queued.current = true;
        return;
      }
      if (!destination) reading.current = stamp;
      let target = destination;
      try {
        do {
          queued.current = false;
          // A queued refresh rechecks whichever page actually remained visible.
          const page = target;
          target = undefined;
          try {
            const before = (page ?? history.current).at(-1);
            const data = await read({
              sessionId,
              visitorId: owner.current,
              ...(memberLink.current ? { memberOnly: true as const } : {}),
              ...(before ? { before } : {}),
            });
            if (
              !stillCurrent() ||
              stamp !== revision.current ||
              writing.current
            )
              return;
            if (data.id !== sessionId) {
              forgetDenied({ data: { code: 'FORBIDDEN' } });
              return;
            }
            if (page) {
              if (before && !data.messages.length) {
                setPageError(true);
                setHasEarlier(false);
                continue;
              }
              history.current = page;
              setPages(page);
              shouldScrollRef.current = true;
            }
            setHasEarlier(data.hasEarlier);
            setPageError(false);
            setSessionStatus(data.status);
            setTicketId(data.ticketId);
            if (data.emailCaptured) {
              setEmailCaptured(true);
              setEmailInput('');
              setNeedsEmail(false);
              setHandoffError(false);
            }
            if (
              data.status !== 'ai_active' ||
              data.messages.at(-1)?.role !== 'user'
            )
              setIsAiTyping(false);
            setMessages(
              data.messages.map((m) => ({
                ...m,
                createdAt: new Date(m.createdAt).toISOString(),
              }))
            );
          } catch (error) {
            if (!stillCurrent() || stamp !== revision.current) return;
            if (forgetDenied(error)) return;
            if (page) setPageError(true);
          }
        } while (queued.current && (destination || !navigating.current));
      } finally {
        if (destination) {
          navigating.current = false;
          setPaging(false);
        } else if (reading.current === stamp) reading.current = null;
      }
    },
    [read, sessionId, forgetDenied, stillCurrent]
  );

  useChannel<SupportChatWsEvent>(
    sessionId ? `supportChat:${sessionId}` : '',
    useCallback(
      (event: SupportChatWsEvent) => {
        if (!sessionId || sessionId !== event.sessionId) return;
        if (!open && event.type === 'chat_message') setUnread((c) => c + 1);
        void refresh();
      },
      [open, refresh, sessionId]
    )
  );
  useLayoutEffect(() => {
    if (!open || !sessionId) return;
    const visible = () => {
      if (!document.hidden) void refresh();
    };
    const timer = setInterval(visible, 20000);
    window.addEventListener('focus', visible);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', visible);
    };
  }, [open, sessionId, refresh]);

  // ─── Typing indicator timeout (30s safety net if WS/AI fails) ──────────
  useEffect(() => {
    if (!isAiTyping) return;
    const timer = setTimeout(() => {
      setIsAiTyping(false);
    }, 30_000);
    return () => clearTimeout(timer);
  }, [isAiTyping]);

  // ─── Auto-scroll ────────────────────────────────────────────────────────
  useEffect(() => {
    const el = messagesRef.current;
    if (el && shouldScrollRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, isAiTyping]);

  const handleScroll = useCallback(() => {
    if (messagesRef.current) {
      shouldScrollRef.current = isNearBottom(messagesRef.current);
    }
  }, []);

  // ─── Open panel → start/resume session ──────────────────────────────────
  const start = useCallback(
    async (fresh: boolean, linked?: string) => {
      if (
        !stillCurrent() ||
        opening.current ||
        navigating.current ||
        writing.current
      )
        return;
      retryLink.current = linked ?? null;
      if (linked) {
        setSessionId(null);
        setSessionStatus('ai_active');
        setTicketId(null);
        setMessages([]);
        setEmailCaptured(false);
        setNeedsEmail(false);
        setIsAiTyping(false);
        history.current = [];
        setPages([]);
        setHasEarlier(false);
        setPageError(false);
      }
      revision.current++;
      opening.current = true;
      setStartError(false);
      try {
        const visitorId = owner.current ?? getVisitorId(temporary);
        owner.current = visitorId;
        if (!stillCurrent()) return;
        if (fresh && sessionId)
          await closeMut.mutateAsync({ sessionId, visitorId });
        if (!stillCurrent()) return;
        const result = linked
          ? await read({ sessionId: linked, visitorId, memberOnly: true })
          : await startSession.mutateAsync({ visitorId });
        if (!stillCurrent()) return;
        if (linked && result.id !== linked) throw new Error('Chat unavailable');
        memberLink.current = Boolean(linked);
        history.current = [];
        setPages([]);
        setHasEarlier(result.hasEarlier);
        setPageError(false);
        shouldScrollRef.current = true;
        clear();
        setSessionId(result.id);
        setSessionStatus(result.status);
        setTicketId('ticketId' in result ? (result.ticketId ?? null) : null);
        setMessages(
          result.messages.map((m) => ({
            id: m.id,
            role: m.role,
            body: m.body,
            createdAt: new Date(m.createdAt).toISOString(),
          }))
        );
        setIsAiTyping(false);
        setInput('');
        setEmailInput('');
        setEmailCaptured(result.emailCaptured === true);
        setVisitor('visitor' in result && result.visitor === true);
        setHandoffError(false);
        setNeedsEmail(false);
      } catch (error) {
        if (stillCurrent() && !forgetDenied(error)) setStartError(true);
      } finally {
        opening.current = false;
      }
    },
    [closeMut, sessionId, startSession, clear, read, forgetDenied, stillCurrent]
  );
  useEffect(() => {
    function onLink(event: Event) {
      if (!(event instanceof CustomEvent) || typeof event.detail !== 'string')
        return;
      const id = chatLocator([event.detail]);
      if (!id || opening.current || navigating.current || writing.current)
        return;
      // Preserve unfinished work. The link can be tried again after sending.
      if (sessionId !== id && (input || emailInput || needsEmail)) {
        setOpen(true);
        return;
      }
      event.preventDefault();
      setOpen(true);
      setUnread(0);
      if (sessionId === id) {
        memberLink.current = true;
        retryLink.current = id;
        shouldScrollRef.current = true;
        void refresh([]);
      } else void start(false, id);
    }
    window.addEventListener(openChatEvent, onLink);
    return () => window.removeEventListener(openChatEvent, onLink);
  }, [sessionId, input, emailInput, needsEmail, refresh, start, setOpen]);
  const handleOpen = useCallback(() => {
    setOpen(true);
    setUnread(0);
    if (!sessionId) void start(false, retryLink.current ?? undefined);
    else void refresh();
  }, [sessionId, start, refresh, setOpen]);

  // ─── Send message ───────────────────────────────────────────────────────
  const handleSend = useCallback(async () => {
    const body = input.trim();
    if (
      navigating.current ||
      history.current.length ||
      !body ||
      !sessionId ||
      isAiTyping ||
      ticketId ||
      writing.current
    )
      return;
    const visitorId = owner.current;
    if (!visitorId || !stillCurrent()) return;
    revision.current++;
    writing.current++;

    let refused = false;
    const request = prepare(sessionId, body);
    const tempId = request.requestId;
    const userMsg: SupportChatMessage = {
      id: tempId,
      role: 'user',
      body,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, userMsg]);
    setInput('');
    shouldScrollRef.current = true;

    if (sessionStatus === 'ai_active') {
      setIsAiTyping(true);
    }

    try {
      const result = await sendMessage.mutateAsync({
        ...request,
        visitorId,
      });
      if (!stillCurrent()) return;
      clear();

      // Update optimistic message with server ID
      setMessages((prev) =>
        prev.map((m) =>
          m.id === tempId ? { ...m, id: result.userMessageId } : m
        )
      );

      // A confirmed handoff must also work if the socket is offline.
      if (
        'status' in result &&
        (result.status === 'escalated' || result.status === 'agent_active')
      ) {
        setSessionStatus((current) =>
          current === 'ai_active' ? result.status : current
        );
        setIsAiTyping(false);
      }
    } catch (error) {
      if (!stillCurrent()) return;
      refused = forgetDenied(error);
      if (refused) return;
      setMessages((prev) => prev.filter((m) => m.id !== tempId));
      setInput((value) => value || body);
      setIsAiTyping(false);
    } finally {
      writing.current--;
      if (active.current && !refused) void refresh();
    }
  }, [
    input,
    forgetDenied,
    sessionId,
    isAiTyping,
    sessionStatus,
    prepare,
    clear,
    sendMessage,
    stillCurrent,
    ticketId,
    refresh,
  ]);

  // ─── Escalate to ticket ─────────────────────────────────────────────────
  const handleEscalate = useCallback(
    async (email?: string) => {
      if (
        !sessionId ||
        navigating.current ||
        history.current.length ||
        writing.current
      )
        return;
      const visitorId = owner.current;
      if (!visitorId || !stillCurrent()) return;
      revision.current++;
      writing.current++;
      setHandoffError(false);
      try {
        const result = await escalateMut.mutateAsync({
          sessionId,
          visitorId,
          email: email || undefined,
        });
        if (!stillCurrent()) return;
        if (result.ticketId) setTicketId(result.ticketId);
        if (result.emailCaptured) {
          setEmailCaptured(true);
          setEmailInput('');
          setNeedsEmail(false);
        }
        setSessionStatus('escalated');
      } catch (err) {
        if (!stillCurrent() || forgetDenied(err)) return;
        // Anonymous without email → show email form (BAD_REQUEST = email required)
        // Don't change sessionStatus — keep server and client in sync
        const code = (err as { data?: { code?: string } })?.data?.code;
        if (code === 'BAD_REQUEST' && !email && visitor) setNeedsEmail(true);
        else setHandoffError(code === 'PAYLOAD_TOO_LARGE' ? 'long' : 'retry');
      } finally {
        writing.current--;
        if (queued.current) void refresh();
      }
    },
    [sessionId, escalateMut, visitor, forgetDenied, refresh, stillCurrent]
  );

  const handleEmailSubmit = useCallback(async () => {
    const email = emailInput.trim();
    if (!email || !sessionId) return;
    await handleEscalate(email);
  }, [emailInput, sessionId, handleEscalate]);

  // ─── Close session & start new ──────────────────────────────────────────
  // ─── Key handler ────────────────────────────────────────────────────────
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSend();
      }
    },
    [handleSend]
  );

  // Focus input when panel opens
  useEffect(() => {
    if (open && sessionId && inputRef.current) {
      inputRef.current.focus();
    }
  }, [open, sessionId]);

  const isClosed = sessionStatus === 'closed';
  const isEscalated = sessionStatus === 'escalated';
  // Wrappers also pass the stock configuration. Only custom copy is literal.
  const welcomeText =
    welcomeMessage == null || welcomeMessage === defaultSupportGreeting
      ? __('Hi! How can I help you today?')
      : welcomeMessage;
  const placeholderText =
    placeholder == null || placeholder === defaultSupportPlaceholder
      ? __('Type your message...')
      : placeholder;

  return (
    <>
      {/* ═══ Chat Panel ═══ */}
      <div
        data-floating-support=""
        id={panelId}
        inert={!open}
        aria-hidden={!open}
        onKeyDown={(event) => {
          if (
            event.key === 'Escape' &&
            !event.defaultPrevented &&
            !event.nativeEvent.isComposing
          ) {
            event.stopPropagation();
            closePanel();
          }
        }}
        className={cn('support-chat-panel', open && 'support-chat-panel-open')}
      >
        {/* Header */}
        <div className="support-chat-header">
          <div className="flex items-center gap-2">
            <MessageCircle className="h-5 w-5" />
            <span className="font-semibold">{__('Support Chat')}</span>
            {sessionStatus === 'agent_active' && (
              <span className="support-chat-live-dot" />
            )}
          </div>
          <button
            onClick={closePanel}
            aria-label={__('Close chat')}
            className="support-chat-close-btn"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {(hasEarlier || pages.length > 0 || pageError) && (
          <div
            className="flex flex-wrap items-center justify-center gap-1"
            aria-busy={paging}
          >
            {hasEarlier && (
              <button
                type="button"
                className="px-2 py-2 text-xs underline"
                disabled={paging}
                onClick={() => {
                  const oldest = messages[0]?.id;
                  if (oldest) void refresh([...pages, oldest]);
                }}
              >
                {__('Older messages')}
              </button>
            )}
            {pages.length > 1 && (
              <button
                type="button"
                className="px-2 py-2 text-xs underline"
                disabled={paging}
                onClick={() => void refresh(pages.slice(0, -1))}
              >
                {__('Newer messages')}
              </button>
            )}
            {pages.length > 0 && (
              <button
                type="button"
                className="px-2 py-2 text-xs underline"
                disabled={paging}
                onClick={() => void refresh([])}
              >
                {__('Latest messages')}
              </button>
            )}
            {pageError && (
              <p role="alert">
                {__('Unable to open support chat. Please try again.')}
              </p>
            )}
          </div>
        )}
        {/* Messages */}
        <div
          ref={messagesRef}
          onScroll={handleScroll}
          className="support-chat-messages"
        >
          {!hasEarlier && (
            <div className="support-chat-msg support-chat-msg-ai">
              <div className="support-chat-bubble support-chat-bubble-ai">
                {welcomeText}
              </div>
            </div>
          )}

          {messages.map((msg) => (
            <div
              key={msg.id}
              className={cn(
                'support-chat-msg',
                msg.role === 'user'
                  ? 'support-chat-msg-user'
                  : 'support-chat-msg-ai'
              )}
            >
              <div
                className={cn(
                  'support-chat-bubble',
                  msg.role === 'user'
                    ? 'support-chat-bubble-user'
                    : msg.role === 'agent'
                      ? 'support-chat-bubble-agent'
                      : 'support-chat-bubble-ai'
                )}
              >
                {msg.role === 'agent' && (
                  <span className="support-chat-agent-label">
                    {__('Support Agent')}
                  </span>
                )}
                {msg.body}
              </div>
            </div>
          ))}

          {!pages.length && !paging && (
            <>
              {isAiTyping && (
                <div className="support-chat-msg support-chat-msg-ai">
                  <div className="support-chat-bubble support-chat-bubble-ai support-chat-typing">
                    <span />
                    <span />
                    <span />
                  </div>
                </div>
              )}

              {handoffError && !ticketId && !emailCaptured && (
                <p role="alert">
                  {handoffError === 'long'
                    ? __(
                        'This chat is too long to attach. Open a separate support ticket.'
                      )
                    : __(
                        'Support could not confirm your request. Please try again.'
                      )}
                </p>
              )}

              {/* Email form — shown when anonymous user requests escalation */}
              {needsEmail && !emailCaptured && !ticketId && (
                <div className="support-chat-escalation">
                  <p>{__('Enter your email so our team can follow up:')}</p>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleEmailSubmit();
                    }}
                    className="support-chat-email-form"
                  >
                    <input
                      type="email"
                      aria-label={__('Follow-up email')}
                      maxLength={255}
                      required
                      value={emailInput}
                      onChange={(e) => setEmailInput(e.target.value)}
                      placeholder={__('your@email.com')}
                      className="support-chat-email-input"
                    />
                    <button
                      type="submit"
                      className="support-chat-escalate-btn"
                      disabled={escalateMut.isPending || !emailInput.trim()}
                    >
                      {escalateMut.isPending ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Mail className="h-4 w-4" />
                      )}
                      {__('Connect with support')}
                    </button>
                  </form>
                </div>
              )}

              {/* Escalated by AI — authenticated user can create ticket */}
              {isEscalated &&
                !ticketId &&
                !emailCaptured &&
                !needsEmail &&
                (visitor ? (
                  <div className="support-chat-escalation">
                    <button
                      type="button"
                      className="support-chat-escalate-btn"
                      onClick={() => setNeedsEmail(true)}
                    >
                      {__('Request an email reply')}
                    </button>
                  </div>
                ) : (
                  <div className="support-chat-escalation">
                    <p>
                      {__(
                        'Would you like to create a support ticket so our team can follow up?'
                      )}
                    </p>
                    <button
                      onClick={() => handleEscalate()}
                      className="support-chat-escalate-btn"
                      disabled={escalateMut.isPending}
                    >
                      {escalateMut.isPending ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <ArrowUpRight className="h-4 w-4" />
                      )}
                      {__('Create Support Ticket')}
                    </button>
                  </div>
                ))}

              {emailCaptured && !ticketId && (
                <div className="support-chat-escalation">
                  <p role="status">
                    {__('Your request for an email reply was saved.')}
                  </p>
                </div>
              )}

              {ticketId && (
                <div className="support-chat-escalation">
                  <p>
                    {__(
                      'Your ticket has been created. Our team will follow up soon.'
                    )}
                  </p>
                  <a
                    href={supportUrl(ticketId)}
                    className="support-chat-ticket-link"
                  >
                    <ArrowUpRight className="h-4 w-4" />
                    {__('View Ticket')}
                  </a>
                </div>
              )}
            </>
          )}
        </div>

        {/* Input area */}
        {startError && (
          <p role="alert">
            {__('Unable to open support chat. Please try again.')}
          </p>
        )}
        {pages.length || paging ? null : !sessionId ? (
          startError && (
            <>
              <button
                className="support-chat-new-btn"
                onClick={() =>
                  void start(false, retryLink.current ?? undefined)
                }
              >
                {__('Try again')}
              </button>
              {retryLink.current && (
                <button
                  type="button"
                  className="support-chat-new-btn"
                  onClick={() => void start(false)}
                >
                  {__('Start New Chat')}
                </button>
              )}
            </>
          )
        ) : !ticketId && !isClosed ? (
          <div className="support-chat-input-area">
            <div className="support-chat-input-row">
              <textarea
                ref={inputRef}
                value={input}
                onChange={(e) => {
                  clear();
                  setInput(e.target.value);
                }}
                onKeyDown={handleKeyDown}
                placeholder={placeholderText}
                rows={1}
                className="support-chat-input"
                disabled={isAiTyping}
              />
              <button
                onClick={handleSend}
                disabled={!input.trim() || isAiTyping}
                aria-label={__('Send message')}
                className="support-chat-send-btn"
              >
                <Send className="h-4 w-4" />
              </button>
            </div>
            {sessionStatus === 'ai_active' &&
              messages.length > 0 &&
              !needsEmail && (
                <button
                  onClick={() =>
                    visitor ? setNeedsEmail(true) : void handleEscalate()
                  }
                  className="support-chat-human-btn"
                >
                  {__('Talk to a human')}
                </button>
              )}
          </div>
        ) : (
          <div className="support-chat-input-area">
            <button
              disabled={startSession.isPending || closeMut.isPending}
              onClick={() => void start(true)}
              className="support-chat-new-btn"
            >
              {__('Start New Chat')}
            </button>
          </div>
        )}
      </div>

      {/* ═══ Floating Bubble ═══ */}
      <button
        data-floating-support=""
        ref={bubble}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={open ? closePanel : handleOpen}
        className={cn(
          'support-chat-bubble-btn',
          open && 'support-chat-bubble-btn-active'
        )}
        aria-label={open ? __('Close chat') : __('Open chat')}
      >
        {open ? (
          <X className="h-6 w-6" />
        ) : (
          <>
            <MessageCircle className="h-6 w-6" />
            {unread > 0 && (
              <span className="support-chat-unread">
                {unread > 9 ? '9+' : unread}
              </span>
            )}
          </>
        )}
      </button>
    </>
  );
}
