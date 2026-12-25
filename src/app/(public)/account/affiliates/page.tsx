'use client';

import { useState } from 'react';

import { useHydrated } from '@/core/hooks/useHydrated';
import { useLocale } from '@/core/hooks/useLocale';
import { useSession } from '@/lib/auth-client';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

export default function AffiliatesPage() {
  const __ = useBlankTranslations();
  const session = useSession();
  const hydrated = useHydrated();
  if (!hydrated || session.isPending)
    return <p role="status">{__('Loading...')}</p>;
  const owner = session.data?.user.id;
  const browser = session.data?.session?.id;
  if (!owner || !browser || session.error)
    return <p role="alert">{__('Affiliate data unavailable.')}</p>;
  return (
    <PartnerAccount
      key={JSON.stringify([
        owner,
        browser,
        session.data?.session?.activeOrganizationId,
      ])}
      owner={owner}
    />
  );
}

function PartnerAccount({ owner }: { owner: string }) {
  const __ = useBlankTranslations();
  const locale = useLocale();
  const utils = trpc.useUtils();
  const query = trpc.affiliates.getStats.useQuery(
    { owner },
    {
      gcTime: typeof window === 'undefined' ? Infinity : 0,
      refetchInterval: 60000,
      refetchOnWindowFocus: 'always',
      retry: false,
      staleTime: 0,
      refetchOnMount: 'always',
    }
  );
  const registerMutation = trpc.affiliates.register.useMutation({
    retry: false,
    networkMode: 'always',
    onSettled: async () => {
      await Promise.all([
        utils.affiliates.getStats.invalidate({ owner }),
        utils.affiliates.getMyAffiliate.invalidate(),
      ]);
    },
  });
  const stats = query.data;
  if (query.isFetchedAfterMount === false)
    return <p role="status">{__('Loading...')}</p>;
  if (query.error?.data?.code === 'PRECONDITION_FAILED')
    return (
      <p role="status">
        {__('Affiliate Program')} · {__('Inactive')}
      </p>
    );
  if (query.error || (stats && stats.affiliate.userId !== owner)) {
    return (
      <div role="alert">
        {__('Affiliate data unavailable.')}{' '}
        <button
          type="button"
          className="btn btn-sm"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          {__('Retry')}
        </button>
      </div>
    );
  }
  if (query.isLoading || query.isPlaceholderData || stats === undefined)
    return <p role="status">{__('Loading...')}</p>;
  const affiliate = stats?.affiliate;
  const link =
    stats?.programEnabled === true &&
    affiliate?.status === 'active' &&
    typeof window !== 'undefined'
      ? window.location.origin + '/?ref=' + encodeURIComponent(affiliate.code)
      : null;
  if (!affiliate) {
    return (
      <div>
        <h1 className="mb-4 text-2xl font-bold">{__('Affiliate Program')}</h1>
        <p className="mb-6 text-(--text-secondary)">
          {__(
            'Only the first eligible purchase per referral can earn commission. Refunds can reduce earnings.'
          )}
        </p>
        {registerMutation.error && (
          <p role="alert">{__('Something went wrong. Please try again.')}</p>
        )}
        <button
          onClick={() => registerMutation.mutate({ owner })}
          disabled={registerMutation.isPending || query.isFetching}
          className="rounded-lg bg-brand-500 px-6 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-600 disabled:opacity-50"
        >
          {registerMutation.isPending
            ? __('Registering...')
            : __('Join Affiliate Program')}
        </button>
      </div>
    );
  }

  return (
    <div>
      <h1 className="mb-6 text-2xl font-bold">{__('Affiliate Dashboard')}</h1>

      <p className="mb-4">
        {__(
          'Only the first eligible purchase per referral can earn commission. Refunds can reduce earnings.'
        )}
      </p>
      {link ? (
        <PartnerLink
          key={link}
          link={link}
          code={affiliate.code}
          refreshing={query.isFetching}
        />
      ) : (
        <p role="status" className="mb-4">
          {__('Your referral link is inactive.')}
        </p>
      )}

      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="rounded-lg border border-(--border-primary) p-4 text-center">
          <div className="text-2xl font-bold">{affiliate.totalReferrals}</div>
          <div className="text-sm text-(--text-secondary)">
            {__('Referrals')}
          </div>
        </div>
        <div className="rounded-lg border border-(--border-primary) p-4 text-center">
          <div className="text-2xl font-bold">
            {new Intl.NumberFormat(locale, {
              style: 'currency',
              currency: 'USD',
            }).format(affiliate.totalEarningsCents / 100)}
          </div>
          <div className="text-sm text-(--text-secondary)">
            {__('Earnings')}
          </div>
        </div>
        <div className="rounded-lg border border-(--border-primary) p-4 text-center">
          <div className="text-2xl font-bold">
            {new Intl.NumberFormat(locale, { style: 'percent' }).format(
              affiliate.commissionPercent / 100
            )}
          </div>
          <div className="text-sm text-(--text-secondary)">
            {__('Commission')}
          </div>
        </div>
      </div>

      {stats?.referrals && stats.referrals.length > 0 && (
        <div>
          <h2 className="mb-3 text-lg font-semibold">
            {__('Recent Referrals')}
          </h2>
          <div className="space-y-2">
            {stats.referrals.map((ref) => (
              <div
                key={ref.id}
                className="flex items-center justify-between rounded-lg border border-(--border-primary) p-3"
              >
                <span className="text-sm text-(--text-secondary)">
                  {new Date(ref.createdAt).toLocaleDateString(locale)}
                </span>
                <span
                  className={`rounded px-2 py-1 text-sm ${
                    ref.status === 'converted'
                      ? 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200'
                      : 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200'
                  }`}
                >
                  {ref.status === 'converted'
                    ? __('Conversion')
                    : ref.status === 'pending'
                      ? __('Pending')
                      : __('Unknown')}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function PartnerLink({
  link,
  code,
  refreshing,
}: {
  link: string;
  code: string;
  refreshing: boolean;
}) {
  const __ = useBlankTranslations();
  const [copy, setCopy] = useState<'ready' | 'pending' | 'copied' | 'failed'>(
    'ready'
  );

  async function copyLink() {
    if (refreshing || copy === 'pending') return;
    setCopy('pending');
    try {
      await navigator.clipboard.writeText(link);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  }

  return (
    <div className="mb-6 rounded-lg border border-(--border-primary) p-6">
      <h2 className="mb-2 text-sm font-medium text-(--text-secondary)">
        {__('Your Referral Link')}
      </h2>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 overflow-x-auto rounded border border-(--border-secondary) bg-(--surface-inset) px-3 py-2 text-sm">
          {link}
        </code>
        <button
          onClick={copyLink}
          disabled={refreshing || copy === 'pending'}
          className="rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-600"
        >
          {copy === 'copied' ? __('Copied!') : __('Copy')}
        </button>
      </div>
      <p className="mt-2 text-sm text-(--text-secondary)">
        {__('Code:')} <strong>{code}</strong>
      </p>
      {copy === 'failed' && (
        <p role="alert">{__('Could not copy. Select the link above.')}</p>
      )}
    </div>
  );
}
