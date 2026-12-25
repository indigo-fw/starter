'use client';

import { Sparkles } from 'lucide-react';

import { Link } from '@/components/Link';
import { WalletBalance } from '@/core-subscriptions/components/WalletBalance';
import { useSession } from '@/lib/auth-client';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

/** A retained history row is not evidence of a current paid membership. */
export function SubscribeOrTokens() {
  const { data, error, isPending, isRefetching } = useSession();
  const session = error || isPending || isRefetching ? null : data;
  if (!session) return null;
  return <CurrentMembership key={session.user.id} />;
}
function CurrentMembership() {
  const __ = useBlankTranslations();
  const config = trpc.billing.getBillingConfig.useQuery(undefined, {
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const billingConfig = config.data;
  const tokensOnly = billingConfig?.mode === 'tokens';
  const state = trpc.billing.getCustomerBillingState.useQuery(undefined, {
    enabled: !tokensOnly,
    staleTime: 0,
    refetchOnMount: 'always',
    retry: false,
    gcTime: typeof window === 'undefined' ? Infinity : 0,
  });
  if (
    config.isError ||
    !billingConfig ||
    !config.isFetchedAfterMount ||
    (!tokensOnly && (state.isError || !state.isFetchedAfterMount))
  )
    return null;
  if (tokensOnly || state.data?.subscription)
    return <WalletBalance href="/account/billing" />;
  if (state.isLoading || !state.data) return null;
  return (
    <Link href="/account/billing" className="app-subscribe-btn">
      <Sparkles className="h-3.5 w-3.5" />
      {__('Subscribe')}
    </Link>
  );
}
