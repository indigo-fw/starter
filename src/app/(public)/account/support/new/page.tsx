'use client';

import { useState } from 'react';

import { ArrowLeft, Loader2 } from 'lucide-react';
import { useSearchParams } from 'next/navigation';

import { Link } from '@/components/Link';
import { accountRoutes } from '@/config/routes';
import { useSupportFile } from '@/core-support/components/SupportFile';
import { supportRequest } from '@/core-support/components/support-request';
import { useTicketViewer } from '@/core-support/components/useSupportViewer';
import type { TicketViewer } from '@/core-support/lib/ticket-viewer';
import {
  type TicketTopic,
  ticketTopics,
  topicLabel,
} from '@/core-support/lib/topic-contract';
import { LoadingState } from '@/core/components/LoadingState';
import { useTabReceipt } from '@/core/hooks/useTabReceipt';
import { useRouter } from '@/i18n/navigation';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

export default function NewTicketPage() {
  const topics = useSearchParams()?.getAll('topic');
  const session = useTicketViewer();
  if (!session?.owner) return null;
  const { owner, organization } = session;
  const viewer = { owner, organization };
  const payment = topics?.length === 1 && topics[0] === 'payment';
  return (
    <TicketScope
      key={JSON.stringify([session.key, payment])}
      payment={payment}
      viewer={viewer}
    />
  );
}
type FormProps = { payment: boolean; viewer: TicketViewer };
const readOptions = {
  retry: false,
  staleTime: 0,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
};
function TicketScope(props: FormProps) {
  const __ = useBlankTranslations();
  const [refresh] = useState(() => crypto.randomUUID());
  const scope = trpc.support.formStatus.useQuery(
    { viewer: props.viewer, refresh },
    readOptions
  );
  if (scope.isError)
    return (
      <div role="alert">
        {__('Could not load ticket options.')}{' '}
        <button
          type="button"
          className="underline"
          onClick={() => void scope.refetch()}
        >
          {__('Retry')}
        </button>
      </div>
    );
  if (!scope.data || scope.isFetching || scope.isPlaceholderData)
    return <LoadingState>{__('Loading...')}</LoadingState>;
  return (
    <NewTicketForm {...props} key={scope.data.key} formKey={scope.data.key} />
  );
}
function CheckTicket({
  viewer,
  formKey,
  requestId,
  clear,
}: {
  viewer: TicketViewer;
  formKey: string;
  requestId: string;
  clear: (id: string) => void;
}) {
  const __ = useBlankTranslations();
  const [refresh] = useState(() => crypto.randomUUID());
  const status = trpc.support.formStatus.useQuery(
    { viewer, refresh, attempt: { key: formKey, requestId } },
    readOptions
  );
  const id = status.data?.id;
  const waiting =
    status.isPlaceholderData || status.isFetching || status.isPending;
  const failed = status.isError || status.data?.key !== formKey;
  return (
    <section className="max-w-2xl space-y-4 rounded-lg border border-(--border-primary) p-5">
      <h1 className="text-xl font-bold">{__('Support Tickets')}</h1>
      {waiting ? (
        <p role="status">{__('Loading...')}</p>
      ) : failed ? (
        <p role="alert">
          {__(
            'Could not confirm the ticket. Retry or check your support inbox.'
          )}
        </p>
      ) : id ? (
        <Link
          className="block underline"
          href={accountRoutes.supportDetail(id)}
          onClick={() => clear(requestId)}
        >
          {__('Open support ticket')}
        </Link>
      ) : (
        <p role="status">
          {__(
            'Your ticket may still arrive. Check your inbox before submitting again.'
          )}
        </p>
      )}
      <div className="flex flex-wrap gap-4">
        {!waiting && !failed && (
          <button
            type="button"
            className="underline"
            onClick={() => clear(requestId)}
          >
            {__('New Ticket')}
          </button>
        )}
        {!waiting && (failed || !id) && (
          <button
            type="button"
            className="underline"
            onClick={() => void status.refetch()}
          >
            {__('Check again')}
          </button>
        )}
        <Link className="underline" href={accountRoutes.support}>
          {__('Back to tickets')}
        </Link>
      </div>
    </section>
  );
}
function NewTicketForm({
  payment: initialPayment,
  viewer,
  formKey,
}: FormProps & { formKey: string }) {
  const available = trpc.support.topicAvailability.useQuery(undefined, {
    retry: false,
  });
  // Resolving the optional module after a lost response must not change the retry payload.
  const loadingTopics =
    available.isPlaceholderData ||
    available.isError ||
    available.data === undefined;
  const [topic, setTopic] = useState<TicketTopic>(
    initialPayment ? 'payment' : 'general'
  );
  const payment = topic === 'payment';
  const __ = useBlankTranslations();
  const router = useRouter();
  const upload = useSupportFile(__, undefined, false, viewer);
  const [subject, setSubject] = useState(payment ? __('Payment issue') : '');
  const [body, setBody] = useState('');
  const [priority, setPriority] = useState<
    'low' | 'normal' | 'high' | 'urgent'
  >('normal');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState<{
    draft: string;
    requestId: string;
  } | null>(null);
  const { pending, mark, clear } = useTabReceipt('support-form:' + formKey);

  const createTicket = trpc.support.create.useMutation(supportRequest);
  if (pending && pending !== attempt?.requestId)
    return (
      <CheckTicket
        key={pending}
        viewer={viewer}
        formKey={formKey}
        requestId={pending}
        clear={clear}
      />
    );
  function onCreated(data: { id: string }) {
    router.push({
      pathname: '/account/support/[id]',
      params: { id: data.id },
    });
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (loadingTopics || upload.busy || createTicket.isPending) return;
    if (!subject.trim() || !body.trim()) {
      setError(__('Enter a subject and describe the problem.'));
      return;
    }
    setError('');
    const input = {
      viewer,
      ...(available.data ? { topic } : {}),
      subject: subject.trim(),
      body: body.trim(),
      priority,
      fileId: upload.id,
    };
    const draft = JSON.stringify(input);
    const requestId =
      attempt?.draft === draft ? attempt.requestId : crypto.randomUUID();
    if (pending && pending !== requestId) clear(pending);
    if (pending !== requestId && !mark(requestId)) return;
    setAttempt({ draft, requestId });
    // Per-call callbacks expire with this viewer and mounted form.
    createTicket.mutate(
      { ...input, formKey, requestId },
      {
        onSuccess: (data) => {
          clear(requestId);
          onCreated(data);
        },
        onError: (failure) =>
          setError(
            failure.data?.code === 'TOO_MANY_REQUESTS'
              ? __(
                  'Ticket limit reached. Check your open tickets or try again later.'
                )
              : __(
                  'Could not confirm the ticket. Retry or check your support inbox.'
                )
          ),
      }
    );
  }

  return (
    <div>
      <div className="mb-6 flex items-center gap-3">
        <Link
          href={accountRoutes.support}
          className="rounded-lg p-1.5 text-(--text-muted) hover:bg-(--surface-secondary)"
        >
          <ArrowLeft size={20} aria-hidden="true" />
          <span className="sr-only">{__('Back to tickets')}</span>
        </Link>
        <h1 className="text-2xl font-bold">{__('New Support Ticket')}</h1>
      </div>

      <form
        onSubmit={handleSubmit}
        {...upload.drop(createTicket.isPending)}
        className="max-w-2xl space-y-4 rounded-lg border border-(--border-primary) p-6"
      >
        {loadingTopics && available.isError && (
          <p role="alert">
            {__('Could not load ticket options.')}{' '}
            <button
              type="button"
              className="underline"
              onClick={() => void available.refetch()}
            >
              {__('Retry')}
            </button>
          </p>
        )}
        {!loadingTopics && available.data && (
          <div>
            <label
              htmlFor="support-topic"
              className="mb-1 block text-sm font-medium"
            >
              {__('Topic')}
            </label>
            <select
              id="support-topic"
              className="w-full rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm"
              disabled={createTicket.isPending}
              value={topic}
              onChange={(e) => {
                const next = ticketTopics.find(
                  (value) => value === e.target.value
                );
                if (!next) return;
                if (!subject || (payment && subject === __('Payment issue')))
                  setSubject(next === 'payment' ? __('Payment issue') : '');
                if (next === 'account_deletion') {
                  if (!subject || subject === __('Payment issue'))
                    setSubject(__('Account deletion request'));
                  if (!body.trim())
                    setBody(
                      __(
                        'I would like to permanently delete my account and all personal data.'
                      )
                    );
                }
                setTopic(next);
              }}
            >
              {ticketTopics.map((key) => (
                <option key={key} value={key}>
                  {topicLabel(key, __)}
                </option>
              ))}
            </select>
            {topic === 'account_deletion' && (
              <p className="mt-1 text-sm">
                {__(
                  'This sends a request to support. It does not delete your account.'
                )}
              </p>
            )}
          </div>
        )}
        {payment && (
          <p id="payment-help" className="text-sm">
            {__(
              'Include the payment date, amount and currency if you know them. Never share card numbers, security codes or passwords.'
            )}
          </p>
        )}
        {error && (
          <div
            role="alert"
            className="rounded-lg bg-danger-500/10 px-3 py-2 text-sm text-danger-500"
          >
            <p>{error}</p>
            <Link className="underline" href={accountRoutes.support}>
              {__('Back to tickets')}
            </Link>
          </div>
        )}

        <div>
          <label htmlFor="support-0" className="mb-1 block text-sm font-medium">
            {__('Subject')}
          </label>
          <input
            type="text"
            required
            maxLength={255}
            id="support-0"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            className="w-full rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm"
            placeholder={__('Briefly describe your issue')}
          />
        </div>

        <div>
          <label htmlFor="support-1" className="mb-1 block text-sm font-medium">
            {__('Priority')}
          </label>
          <select
            id="support-1"
            value={priority}
            onChange={(e) =>
              setPriority(
                e.target.value as 'low' | 'normal' | 'high' | 'urgent'
              )
            }
            className="w-full rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm"
          >
            <option value="low">{__('Low')}</option>
            <option value="normal">{__('Normal')}</option>
            <option value="high">{__('High')}</option>
            <option value="urgent">{__('Urgent')}</option>
          </select>
        </div>

        <div>
          <label htmlFor="support-2" className="mb-1 block text-sm font-medium">
            {__('Description')}
          </label>
          <textarea
            required
            maxLength={5000}
            rows={6}
            id="support-2"
            aria-describedby={payment ? 'payment-help' : undefined}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            className="w-full resize-y rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm"
            placeholder={__('Provide as much detail as possible...')}
          />
        </div>

        {upload.field(createTicket.isPending)}
        <div className="flex gap-3">
          <button
            type="submit"
            disabled={loadingTopics || createTicket.isPending || upload.busy}
            className="inline-flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-600 disabled:opacity-50"
          >
            {createTicket.isPending && (
              <Loader2 size={16} className="animate-spin" />
            )}
            {createTicket.isPending ? __('Submitting...') : __('Submit Ticket')}
          </button>
          <Link
            href={accountRoutes.support}
            className="rounded-lg border border-(--border-primary) px-4 py-2 text-sm transition-colors hover:bg-(--surface-secondary)"
          >
            {__('Cancel')}
          </Link>
        </div>
      </form>
    </div>
  );
}
