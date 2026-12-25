'use client';
import { useEffect, useRef, useState } from 'react';

import { z } from 'zod';

import type { reviewStaffWallet } from '@/core-subscriptions/lib/staff-wallet';
import { useTabReceipt } from '@/core/hooks/useTabReceipt';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

type Review = Awaited<ReturnType<typeof reviewStaffWallet>>;
type Draft = {
  requestId: string;
  reason: string;
  amount: number;
  credit: boolean;
};
const button =
  'rounded border border-(--border-primary) px-3 py-2 text-sm disabled:opacity-50';
const field =
  'w-full min-w-0 rounded border border-(--border-primary) bg-(--bg-primary) p-2';
const uuid = z.uuid();

export function StaffWallet() {
  const __ = useAdminTranslations();
  const [input, setInput] = useState('');
  const [account, setAccount] = useState('');
  const [sending, setSending] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const id = input.trim().toLowerCase();
  return (
    <section
      className="card space-y-4 p-4 [overflow-wrap:anywhere]"
      aria-label={__('Token adjustments')}
    >
      <h2 className="text-lg font-semibold">{__('Token adjustments')}</h2>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!sending && uuid.safeParse(id).success) setAccount(id);
        }}
      >
        <label className="min-w-0 grow text-sm">
          {__('Organization ID')}
          <input
            autoComplete="off"
            disabled={sending}
            className={field}
            maxLength={64}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setAccount('');
              setReceipt(null);
            }}
          />
        </label>
        <button
          className={button}
          disabled={sending || !uuid.safeParse(id).success || account === id}
        >
          {__('Search')}
        </button>
        {account && (
          <button
            type="button"
            className={button}
            disabled={sending}
            onClick={() => {
              setInput('');
              setAccount('');
              setReceipt(null);
            }}
          >
            {__('Close')}
          </button>
        )}
      </form>
      {account && (
        <WalletReview
          key={account}
          account={account}
          sending={sending}
          setSending={setSending}
          receipt={receipt}
          onReceipt={setReceipt}
        />
      )}
    </section>
  );
}

/** The wallet of one known account, for its own page. */
export function AccountWallet({
  organizationId,
  onRecorded,
}: {
  organizationId: string;
  /** Lets the page around it read its own balance again. */
  onRecorded?: () => void;
}) {
  const [sending, setSending] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  return (
    <WalletReview
      account={organizationId}
      sending={sending}
      setSending={setSending}
      receipt={receipt}
      onReceipt={(next) => {
        setReceipt(next);
        if (next.confirmed) onRecorded?.();
      }}
    />
  );
}

type Receipt = {
  account: string;
  browser: string;
  id: string;
  confirmed: boolean;
  rejected?: boolean;
};
function WalletReview({
  account,
  sending,
  setSending,
  receipt,
  onReceipt,
}: {
  account: string;
  sending: boolean;
  setSending: (value: boolean) => void;
  receipt: Receipt | null;
  onReceipt: (receipt: Receipt) => void;
}) {
  const __ = useAdminTranslations();
  const query = trpc.billing.reviewWallet.useQuery(
    { organizationId: account },
    {
      retry: false,
      refetchOnWindowFocus: true,
      gcTime: typeof window === 'undefined' ? Infinity : 0,
    }
  );
  const data = query.data;
  const { pending, mark, clear } = useTabReceipt(
    !query.isError &&
      !query.error &&
      data?.organizationId === account &&
      data.receiptScope
      ? 'wallet-adjustment:' + data.receiptScope
      : null
  );
  const proof = trpc.billing.reviewWallet.useQuery(
    { organizationId: account, requestId: pending ?? undefined },
    {
      enabled: !!pending && !sending,
      retry: false,
      refetchOnWindowFocus: true,
      gcTime: typeof window === 'undefined' ? Infinity : 0,
    }
  );
  const proved =
    !!pending &&
    !sending &&
    !proof.isFetching &&
    !proof.error &&
    !proof.isError &&
    proof.data?.recordedRequest === pending &&
    proof.data.receiptScope === data?.receiptScope;
  useEffect(() => {
    if (!pending || !proved || !data || query.isError || query.error) return;
    onReceipt({
      account,
      browser: data.browserId,
      id: pending,
      confirmed: true,
    });
    clear(pending);
    void query.refetch();
  }, [account, clear, data, onReceipt, pending, proved, query]);
  if (query.isLoading) return <p role="status">{__('Loading...')}</p>;
  if (
    query.error ||
    query.isError ||
    !data ||
    data.organizationId !== account ||
    !data.receiptScope ||
    (pending &&
      !sending &&
      (proof.isError ||
        proof.error ||
        (proof.data && proof.data.receiptScope !== data.receiptScope)))
  )
    return (
      <div>
        <p role="alert">{__('Payment review is unavailable.')}</p>
        <button
          className={button}
          disabled={sending || query.isFetching}
          onClick={() => {
            void query.refetch();
            if (pending) void proof.refetch();
          }}
        >
          {__('Retry')}
        </button>
      </div>
    );
  const visible =
    pending && !sending
      ? { id: pending, confirmed: proved }
      : receipt?.account === account && receipt.browser === data.browserId
        ? receipt
        : null;
  const rejected = visible && 'rejected' in visible && visible.rejected;
  const uncertain = visible && !visible.confirmed && !rejected;
  return (
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <strong>{data.name}</strong>
          <code className="block text-xs">{data.organizationId}</code>
        </div>
        <button
          className={button}
          disabled={sending || query.isFetching}
          onClick={() => {
            void query.refetch();
            if (pending) void proof.refetch();
          }}
        >
          {__('Refresh')}
        </button>
      </div>
      <dl className="grid gap-3 sm:grid-cols-3">
        {[
          [__('Permanent tokens'), data.purchased],
          [__('Plan'), data.plan],
          [__('Total'), data.purchased + data.plan],
        ].map(([label, value]) => (
          <div
            key={label}
            className="rounded border border-(--border-primary) p-3"
          >
            <dt>{label}</dt>
            <dd className="text-lg font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {visible && (
        <p role={uncertain || rejected ? 'alert' : 'status'}>
          {rejected
            ? __('Manual review required.')
            : uncertain
              ? __(
                  'Result unknown. Check the request ID before making another adjustment.'
                )
              : __('Adjustment recorded.')}{' '}
          <code>{visible.id}</code>
        </p>
      )}
      {data.adjustments.length > 0 && (
        <div>
          <h3 className="mb-1 font-semibold">{__('Recent adjustments')}</h3>
          <ul>
            {data.adjustments.map((item) => (
              <li
                className="flex flex-wrap gap-x-3 border-t border-(--border-primary) py-2 tabular-nums"
                key={item.id}
              >
                <strong>
                  {item.amount > 0 ? '+' : ''}
                  {item.amount}
                </strong>
                <time>{item.createdAt.toISOString()}</time>
                <code>{item.id}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!uncertain && !sending && (
        <WalletForm
          key={data.browserId + data.revision}
          data={data}
          busy={sending || query.isFetching}
          setSending={setSending}
          mark={mark}
          onResult={async (id, confirmed, rejected) => {
            if (confirmed || rejected) clear(id);
            onReceipt({
              account,
              browser: data.browserId,
              id,
              confirmed,
              rejected,
            });
            await query.refetch();
          }}
        />
      )}
    </div>
  );
}

function WalletForm({
  data,
  mark,
  busy,
  setSending,
  onResult,
}: {
  data: Review;
  mark: (id: string) => boolean;
  busy: boolean;
  setSending: (v: boolean) => void;
  onResult: (
    id: string,
    confirmed: boolean,
    rejected: boolean
  ) => Promise<void>;
}) {
  const __ = useAdminTranslations(),
    utils = trpc.useUtils();
  const [credit, setCredit] = useState(true),
    [amount, setAmount] = useState(''),
    [reason, setReason] = useState(''),
    [draft, setDraft] = useState<Draft | null>(null);
  const lock = useRef(false);
  const [failed, setFailed] = useState(false);
  const tokens = Number(amount);
  const valid =
    /^[1-9][0-9]{0,6}$/.test(amount) &&
    tokens <= 1000000 &&
    (credit || tokens <= data.purchased + data.plan) &&
    reason.trim() !== '' &&
    !/\p{Cc}/u.test(reason);
  async function submit(item: Draft) {
    if (lock.current || busy || !mark(item.requestId)) return;
    lock.current = true;
    setSending(true);
    const command = {
      browserId: data.browserId,
      organizationId: data.organizationId,
      expectedRevision: data.revision,
      requestId: item.requestId,
      amount: item.amount,
      reason: item.reason,
    };
    let confirmed = false,
      rejected = false;
    try {
      if (item.credit)
        await utils.client.billing.addTokens.mutate({
          ...command,
          bucket: 'purchased',
        });
      else await utils.client.billing.deductTokens.mutate(command);
      confirmed = true;
    } catch (error) {
      // A transport failure can follow commit. Only explicit refusals release the pending UUID.
      rejected = z
        .object({
          data: z.object({
            code: z.enum([
              'BAD_REQUEST',
              'CONFLICT',
              'PRECONDITION_FAILED',
              'UNAUTHORIZED',
              'FORBIDDEN',
              'TOO_MANY_REQUESTS',
            ]),
          }),
        })
        .safeParse(error).success;
    } finally {
      try {
        await onResult(item.requestId, confirmed, rejected);
      } finally {
        setSending(false);
        lock.current = false;
      }
    }
  }
  if (draft)
    return (
      <div className="space-y-2 border-t border-(--border-primary) pt-3">
        <p>
          <strong>
            {draft.credit ? __('Credit permanent tokens') : __('Deduct tokens')}
          </strong>{' '}
          · {draft.credit ? '+' : '-'}
          {draft.amount}
        </p>
        <p>
          {data.name} · <code>{data.organizationId}</code>
        </p>
        <p>
          {__('Reason')} · {draft.reason}
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={button}
            disabled={busy}
            onClick={() => setDraft(null)}
          >
            {__('Cancel')}
          </button>
          <button
            type="button"
            className={button}
            disabled={busy}
            onClick={() => void submit(draft)}
          >
            {__('Confirm adjustment')}
          </button>
        </div>
      </div>
    );
  return (
    <form
      autoComplete="off"
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid || busy) return;
        if (!globalThis.crypto?.randomUUID) {
          setFailed(true);
          return;
        }
        setDraft({
          reason: reason.trim(),
          amount: tokens,
          credit,
          requestId: crypto.randomUUID(),
        });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <label>
          {__('Actions')}
          <select
            className={field}
            disabled={busy}
            value={credit ? 'credit' : 'debit'}
            onChange={(e) => setCredit(e.target.value === 'credit')}
          >
            <option value="credit">{__('Credit permanent tokens')}</option>
            <option value="debit">{__('Deduct tokens')}</option>
          </select>
        </label>
        <label>
          {__('Amount')}
          <input
            className={field}
            inputMode="numeric"
            disabled={busy}
            maxLength={7}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
      </div>
      {!credit && <p>{__('Plan tokens are deducted first.')}</p>}
      <label className="block">
        {__('Reason')}
        <input
          className={field}
          disabled={busy}
          maxLength={100}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </label>
      {failed && <p role="alert">{__('Payment review is unavailable.')}</p>}
      <button className={button} disabled={busy || !valid}>
        {__('Review adjustment')}
      </button>
    </form>
  );
}
