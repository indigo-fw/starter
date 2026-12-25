'use client';
import { type ReactNode, useState } from 'react';

import { Share2 } from 'lucide-react';

import { readInviteCode } from '@/core-affiliates/lib/invite-code';
import { useHydrated } from '@/core/hooks/useHydrated';
import { browserViewIdentity } from '@/core/lib/auth/browser-view';
import { useSession } from '@/lib/auth-client';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

type InviteOptions = {
  /** Show the terms and a host-owned link without issuing or exposing a code. */
  compactAction?: ReactNode;
  /** A host opts in to native sharing and chooses its own external destinations. */
  share?: { text: string; links: (url: string, text: string) => ReactNode };
  /** Whether the viewer pays now, when the host knows it: only the matching reward is then named. */
  paying?: boolean;
  /** Card style of the host page. */
  className?: string;
};

export function MemberInvites(options: InviteOptions = {}) {
  const { data, isPending, isRefetching, error } = useSession();
  const owner = data?.user?.id;
  const hydrated = useHydrated();
  const sessionId = data?.session?.id;
  if (
    !hydrated ||
    isPending ||
    isRefetching ||
    error ||
    !owner ||
    !sessionId ||
    data.session.userId !== owner ||
    data.session.impersonatedBy != null ||
    data.user.banned
  )
    return null;
  return (
    <OwnedInvites key={browserViewIdentity(data)} {...options} owner={owner} />
  );
}
function OwnedInvites({
  owner,
  compactAction,
  share,
  paying,
  className = 'card p-4',
}: { owner: string } & InviteOptions) {
  const __ = useBlankTranslations();
  const overview = trpc.affiliates.inviteOverview.useQuery(
    { owner },
    {
      staleTime: 0,
      refetchOnMount: 'always',
      refetchOnWindowFocus: 'always',
      gcTime: typeof window === 'undefined' ? Infinity : 0,
      retry: false,
    }
  );
  const [confirming, setConfirming] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const issue = trpc.affiliates.issueInvite.useMutation({
    retry: false,
    networkMode: 'always',
    onSettled: async () => {
      setConfirming(null);
      setCopied(null);
      setFailed(false);
      await overview.refetch();
    },
  });
  if (
    !overview.data ||
    overview.error ||
    overview.data.owner !== owner ||
    overview.isFetchedAfterMount === false ||
    overview.isPlaceholderData ||
    overview.isPaused
  )
    return null;
  const { code, totals, rules } = overview.data;
  if (code !== null && !readInviteCode(code)) return null;
  const link =
    code &&
    !overview.isFetching &&
    !issue.isPending &&
    typeof window !== 'undefined'
      ? new URL('/?invite=' + code, window.location.origin).href
      : null;
  const busy = issue.isPending || overview.isFetching;
  async function copy() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(link);
      setFailed(false);
    } catch {
      setCopied(null);
      setFailed(true);
    }
  }
  const terms = (
    <>
      <p className="text-sm">
        {__(
          'After a qualifying payment, your friend gets {bonus} tokens. Paid members get {paid} tokens. Free members get {days} days and {free} tokens.',
          {
            bonus: rules.friendTokens,
            paid: rules.paidTokens,
            days: rules.freeDays,
            free: rules.freeTokens,
          }
        )}
      </p>
      <p className="text-sm">
        {__(
          'Minimum payment in USD or EUR: {amount}. One bonus per friend. Refunded payments reverse token bonuses.',
          { amount: (rules.minimumCents / 100).toFixed(2) }
        )}
      </p>
    </>
  );
  if (compactAction)
    return overview.isFetching ? null : (
      <aside
        aria-label={__('Invite friends')}
        className="my-6 flex min-w-0 flex-wrap items-center justify-between gap-4 rounded-xl border border-brand-500/30 bg-brand-500/5 p-4"
      >
        <div className="min-w-0 flex-1 basis-64 space-y-1">
          <h2 className="font-semibold">{__('Invite friends')}</h2>
          {terms}
        </div>
        {compactAction}
      </aside>
    );
  const { friendTokens: friend, paidTokens, freeDays, freeTokens } = rules;
  const title = __('Invite a friend');
  return (
    <section aria-label={title} className={className}>
      <h2 className="text-xs font-bold tracking-[0.16em] text-(--text-secondary) uppercase">
        {title}
      </h2>
      <p className="mt-2.5 text-sm leading-relaxed text-(--text-secondary)">
        {paying === undefined
          ? __(
              'After a qualifying payment, your friend gets {bonus} tokens. Paid members get {paid} tokens. Free members get {days} days and {free} tokens.',
              {
                bonus: friend,
                paid: paidTokens,
                days: freeDays,
                free: freeTokens,
              }
            )
          : __(
              'You both win. Your friend gets {friendReward} when they subscribe, and you get {yourReward}.',
              {
                friendReward: __('+{tokens} tokens', { tokens: friend }),
                yourReward: paying
                  ? __('{tokens} tokens', { tokens: paidTokens })
                  : __('{days} days free + {tokens} tokens', {
                      days: freeDays,
                      tokens: freeTokens,
                    }),
              }
            )}
      </p>
      {!code ? (
        <button
          className="btn btn-primary mt-3.5 min-h-11 rounded-full px-5"
          type="button"
          disabled={busy}
          onClick={() => issue.mutate({ owner, previous: null })}
        >
          {__('Create invite link')}
        </button>
      ) : (
        <div className="mt-3.5 flex flex-wrap items-center gap-2">
          {link && (
            <input
              className="min-h-11 min-w-0 flex-[1_1_12rem] rounded-full border border-(--border-primary) bg-(--surface-inset) px-4 text-base text-(--text-secondary) md:text-sm"
              aria-label={__('Your invite link')}
              value={link}
              readOnly
              onFocus={(e) => e.currentTarget.select()}
            />
          )}
          <button
            className="btn btn-primary min-h-11 rounded-full px-5"
            type="button"
            disabled={busy || !link}
            onClick={copy}
          >
            {copied && copied === link ? __('Copied ✓') : __('Copy link')}
          </button>
          {share && link && confirming !== code && (
            <div className="flex w-full flex-wrap gap-2">
              <ShareInvite key={link} link={link} share={share} />
            </div>
          )}
        </div>
      )}
      {totals && (
        <dl className="mt-4 grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
          {(
            [
              [__('joined'), totals.joined],
              [__('subscribed'), totals.rewarded],
              [__('tokens earned'), totals.tokens],
              [__('free days earned'), totals.days],
            ] as const
          ).map(([label, value]) => (
            <div
              key={label}
              className="flex flex-col-reverse rounded-xl border border-(--border-primary) bg-(--surface-inset)/40 px-1 py-2.5"
            >
              <dt className="text-xs text-(--text-secondary)">{label}</dt>
              <dd className="text-xl font-extrabold">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="mt-3.5 flex flex-wrap items-end justify-between gap-2 text-xs text-(--text-secondary)">
        <div className="min-w-0 flex-[1_1_18rem] space-y-1">
          <p>
            {__(
              'Minimum payment in USD or EUR: {amount}. One bonus per friend. Refunded payments reverse token bonuses.',
              { amount: (rules.minimumCents / 100).toFixed(2) }
            )}
          </p>
          {rules.monthlyCap > 0 && (
            <p>
              {__(
                'You can earn up to {count} rewards per month. Your friends still earn their bonus.',
                { count: rules.monthlyCap }
              )}
            </p>
          )}
        </div>
        {code && confirming !== code && (
          <button
            className="cursor-pointer px-1 py-2 font-semibold underline underline-offset-3 hover:text-(--brand-hover) disabled:opacity-50"
            type="button"
            disabled={busy}
            onClick={() => setConfirming(code)}
          >
            {__('New link')}
          </button>
        )}
      </div>
      {code && confirming === code && (
        <div className="mt-3 space-y-3 rounded-xl border border-danger-500/40 bg-danger-500/10 p-3 text-sm">
          <p>
            {__(
              'The old link will stop working. Friends who already joined will still count.'
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn btn-primary min-h-11 rounded-full px-5"
              disabled={busy}
              onClick={() => issue.mutate({ owner, previous: code })}
            >
              {__('Replace link')}
            </button>
            <button
              type="button"
              className="btn btn-secondary min-h-11 rounded-full px-5"
              disabled={busy}
              onClick={() => setConfirming(null)}
            >
              {__('Keep current link')}
            </button>
          </div>
        </div>
      )}
      {failed && (
        <p role="status" className="mt-3 text-sm">
          {__('Select the link and copy it manually.')}
        </p>
      )}
      {issue.error && (
        <p role="alert" className="mt-3 text-sm">
          {__('Could not update the link. Refresh and try again.')}
        </p>
      )}
    </section>
  );
}

/** Style of one share target, for hosts that add their own. */
export const inviteShareClass =
  'inline-flex min-h-9 items-center gap-1.5 rounded-full border border-(--border-primary) bg-(--surface-inset)/40 px-3 text-xs font-semibold text-(--text-secondary) hover:border-brand-500 hover:text-(--brand-hover)';

function ShareInvite({
  link,
  share,
}: {
  link: string;
  share: NonNullable<InviteOptions['share']>;
}) {
  const __ = useBlankTranslations();
  const [failed, setFailed] = useState(false);
  async function send() {
    setFailed(false);
    try {
      await navigator.share({ text: share.text, url: link });
    } catch (error: unknown) {
      if (!(
        typeof error === 'object' &&
        error !== null &&
        'name' in error &&
        error.name === 'AbortError'
      ))
        setFailed(true);
    }
  }
  return (
    <>
      {typeof navigator.share === 'function' && (
        <button
          type="button"
          className={inviteShareClass + ' cursor-pointer'}
          aria-label={__('Share invite link')}
          onClick={send}
        >
          <Share2 size={14} aria-hidden="true" />
          {__('Share')}
        </button>
      )}
      {share.links(link, share.text)}
      {failed && (
        <p role="status" className="w-full text-sm">
          {__('Select the link and copy it manually.')}
        </p>
      )}
    </>
  );
}
