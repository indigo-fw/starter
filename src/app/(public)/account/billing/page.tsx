'use client';

import { useLayoutEffect, useRef, useState } from 'react';

import { useSearchParams } from 'next/navigation';

import { billingSlots } from '@/config/billing-slots';
import { accountRoutes, contentRoutes } from '@/config/routes';
import { PaymentModeNotice } from '@/core-payments/components/PaymentModeNotice';
import { usePurchaseAnalyticsBrowserSafe } from '@/core-payments/components/PurchaseAnalyticsConsentProvider';
import { handoffHostedPurchaseCheckout } from '@/core-payments/lib/purchase-browser';
import type { PurchaseBrowserCheckout } from '@/core-payments/types/purchase-browser';
import { BillingHistory } from '@/core-subscriptions/components/BillingHistory';
import { ExistingBillingNotice } from '@/core-subscriptions/components/ExistingBillingNotice';
import { ExternalMembershipStatus } from '@/core-subscriptions/components/ExternalMembershipStatus';
import { MembershipDecisions } from '@/core-subscriptions/components/MembershipDecisions';
import { PaymentHelp } from '@/core-subscriptions/components/PaymentHelp';
import { SavedCards } from '@/core-subscriptions/components/SavedCards';
import { SavedPaymentMethods } from '@/core-subscriptions/components/SavedPaymentMethods';
import { SubscriptionCheckout } from '@/core-subscriptions/components/SubscriptionCheckout';
import { TokenPackCheckout } from '@/core-subscriptions/components/TokenPackCheckout';
import { useWalletBalance } from '@/core-subscriptions/components/WalletBalance';
import { WalletHistory } from '@/core-subscriptions/components/WalletHistory';
import { LoadingState } from '@/core/components/LoadingState';
import { useHydrated } from '@/core/hooks/useHydrated';
import { browserViewIdentity } from '@/core/lib/auth/browser-view';
import { usePublicLocale } from '@/core/lib/i18n/IntlClientProvider';
import { localizeValues } from '@/core/lib/i18n/data-translations';
import { Link } from '@/i18n/navigation';
import { useSession } from '@/lib/auth-client';
import { dataTranslations, useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

const _d = dataTranslations('General');
const STATUS_LABELS: Record<string, string> = {
  active: _d('Active'),
  trialing: _d('Trialing'),
  past_due: _d('Past due'),
  canceled: _d('Canceled'),
  unpaid: _d('Unpaid'),
  incomplete: _d('Incomplete'),
  incomplete_expired: _d('Expired'),
  paused: _d('Paused'),
};

export default function AccountBillingPage() {
  const hydrated = useHydrated();
  const { data, isPending, error } = useSession();
  const __ = useBlankTranslations();
  if (!hydrated || isPending)
    return <LoadingState>{__('Loading...')}</LoadingState>;
  if (
    error ||
    !data?.user?.id ||
    !data.session?.id ||
    data.session.userId !== data.user.id ||
    data.user.banned ||
    data.session.impersonatedBy != null
  )
    return <BillingReadFailure />;
  return (
    <AccountBillingView
      key={browserViewIdentity(data)}
      selected={data.session.activeOrganizationId ?? null}
    />
  );
}
function BillingReadFailure() {
  const __ = useBlankTranslations();
  const { Intro } = billingSlots;
  return (
    <div>
      <h1 className="mb-6 text-2xl font-bold">{__('Billing')}</h1>
      {Intro && <Intro />}
      <p role="alert" className="mb-4 text-danger-500">
        {__('Could not load billing options. Please reload and try again.')}
      </p>
    </div>
  );
}
function AccountBillingView({ selected }: { selected: string | null }) {
  const __ = useBlankTranslations(),
    locale = usePublicLocale();
  const search = useSearchParams();
  const { Intro, PurchaseConfirmed } = billingSlots;
  const asked = search ? billingSlots.readOffer?.(search) : undefined;
  const selectionUnavailable = asked === 'unavailable';
  const offer = asked === 'unavailable' ? undefined : asked;
  const returnedCheckout = search?.get('checkout') ?? null;
  const {
    data: currentConfig,
    isPlaceholderData: configPlaceholder,
    isError: configurationFailed,
  } = trpc.billing.getBillingConfig.useQuery();
  const state = trpc.billing.getCustomerBillingState.useQuery(undefined, {
    staleTime: 0,
    refetchOnMount: 'always',
    retry: false,
    gcTime: typeof window === 'undefined' ? Infinity : 0,
    refetchInterval: (query) =>
      typeof window !== 'undefined' && query.state.data?.checkout?.waiting
        ? 5000
        : false,
  });
  const {
    data: currentPlans,
    isPlaceholderData: plansPlaceholder,
    isError: plansFailed,
  } = trpc.billing.getPlans.useQuery();
  const wallet = useWalletBalance();
  const checkoutBalance = state.isError
    ? undefined
    : state.data?.checkout?.tokenBalance;
  const checkoutNewer =
    checkoutBalance !== undefined &&
    (!wallet.data || !(wallet.dataUpdatedAt > state.dataUpdatedAt));
  const tokenBalance =
    wallet.isError ||
    (checkoutNewer && checkoutBalance !== wallet.data?.balance)
      ? undefined
      : wallet.data;
  const total = wallet.isError
    ? undefined
    : checkoutNewer
      ? checkoutBalance
      : tokenBalance?.balance;
  const {
    data: currentProviders,
    isPlaceholderData: providersPlaceholder,
    isError: providersFailed,
  } = trpc.billing.getProviders.useQuery();
  const [redirecting, setRedirecting] = useState(false);
  const mismatch =
    !!state.data &&
    ((selected !== null && state.data.accountId !== selected) ||
      (!!wallet.data && state.data.accountId !== wallet.data.orgId));
  const failed = !!state.error || state.isError || wallet.isError || mismatch;
  const ready =
    !!state.data &&
    state.isFetchedAfterMount &&
    !state.isPlaceholderData &&
    wallet.fresh;
  // Even the final analytics handoff can finish after a replacement login.
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = ready && !failed;
    return () => {
      active.current = false;
    };
  }, [ready, failed]);
  const purchaseAnalytics = usePurchaseAnalyticsBrowserSafe();
  function redirect(result: { url: string }) {
    if (!active.current) return;
    setRedirecting(true);
    window.location.assign(result.url);
  }
  // Purchase analytics may delay a new hosted checkout by at most one second.
  function redirectToPurchase(
    result: { url: string; providerId: string; checkoutId: string },
    kind: PurchaseBrowserCheckout['kind']
  ) {
    if (!active.current) return;
    if (billingSlots.tracksCheckout?.(result) === false) {
      redirect(result);
      return;
    }
    setRedirecting(true);
    void handoffHostedPurchaseCheckout(
      purchaseAnalytics,
      { checkoutId: result.checkoutId, kind },
      () => {
        if (active.current) window.location.assign(result.url);
      }
    );
  }
  const portal = trpc.billing.createPortalSession.useMutation({
    retry: false,
    networkMode: 'always',
    onSuccess: redirect,
  });
  // A lost response can follow a successful reservation. Keep the mutation
  // pending until we have asked for the latest checkout, without replaying it.
  async function refreshBilling() {
    if (active.current) await state.refetch();
  }
  const purchasePack = trpc.billing.purchaseTokenPack.useMutation({
    retry: false,
    networkMode: 'always',
    onError: refreshBilling,
    onSuccess: (result) => redirectToPurchase(result, 'token_pack'),
  });
  const checkout = trpc.billing.createCheckoutSession.useMutation({
    retry: false,
    networkMode: 'always',
    onError: refreshBilling,
    onSuccess: (result) => redirectToPurchase(result, 'subscription'),
  });
  const resume = trpc.billing.resumeCheckout.useMutation({
    onSuccess: redirect,
    retry: false,
    networkMode: 'always',
    onError: refreshBilling,
  });
  if (failed) return <BillingReadFailure />;
  if (!ready) return <LoadingState>{__('Loading...')}</LoadingState>;
  const busy =
    !!state.data?.checkout?.waiting ||
    redirecting ||
    resume.isPending ||
    portal.isPending ||
    purchasePack.isPending ||
    checkout.isPending;
  const catalogueFailed =
    configurationFailed ||
    plansFailed ||
    providersFailed ||
    configPlaceholder ||
    plansPlaceholder ||
    providersPlaceholder;
  const billingConfig = configPlaceholder ? undefined : currentConfig,
    plans = plansPlaceholder ? undefined : currentPlans,
    providers = providersPlaceholder ? undefined : currentProviders;
  const mode = billingConfig?.mode ?? 'subscription',
    showSubscription = mode !== 'tokens',
    showTokens = mode !== 'subscription';
  const tokenPacks = catalogueFailed ? [] : (billingConfig?.tokenPacks ?? []),
    subscription = state.data?.subscription;
  const selectedPack =
    offer?.kind === 'tokens'
      ? tokenPacks.find((pack) => pack.id === offer.pack.id)
      : undefined;
  const showPackOffers = showTokens && offer?.kind !== 'membership';
  // A member pays in one currency. The same packs in another one only repeat the list.
  const memberPlan = plans?.find(
    (value) =>
      value.id ===
      (subscription?.planId ?? state.data?.existingMembership?.access?.planId)
  );
  const ownCurrencyPacks = tokenPacks.filter(
    (pack) =>
      memberPlan && (pack.currency ?? 'USD') === (memberPlan.currency ?? 'USD')
  );
  const displayPacks =
    offer?.kind === 'tokens'
      ? selectedPack
        ? [selectedPack]
        : []
      : ownCurrencyPacks.length
        ? ownCurrencyPacks
        : tokenPacks;
  const mayBuyPacks =
    !!state.data && billingSlots.canBuyPacks?.(state.data) !== false;
  const tokenMembershipMissing =
    offer?.kind === 'tokens' && state.data && !mayBuyPacks;
  const existingMembership = state.data?.existingMembership,
    finiteAccess =
      existingMembership?.access?.kind === 'finite'
        ? existingMembership.access
        : undefined,
    externalAccess =
      existingMembership?.access?.kind === 'external' && !subscription
        ? existingMembership.access
        : undefined;
  const planId =
      subscription?.planId ?? existingMembership?.access?.planId ?? 'free',
    plan = plans?.find((value) => value.id === planId);
  const planName = plan
    ? __(
        plan.displayName ?? plan.name,
        localizeValues(plan.displayValues, locale)
      )
    : plans
      ? planId
      : '';
  const status = subscription?.status ?? 'active',
    statusLabel = STATUS_LABELS[status] ? __(STATUS_LABELS[status]) : status;
  const packMethods = (providers ?? []).filter(
    (provider) =>
      provider.enabled && state.data?.tokenPackProviderIds.includes(provider.id)
  );
  const packCheckout = showPackOffers &&
    !selectionUnavailable &&
    mayBuyPacks &&
    displayPacks.length > 0 && (
      <TokenPackCheckout
        key={'packs:' + state.data?.accountId}
        account={state.data?.accountId ?? ''}
        packs={displayPacks}
        methods={packMethods}
        canManage={!!state.data?.canManage}
        busy={busy}
        failed={!!purchasePack.error}
        onPurchase={(input) => purchasePack.mutate(input)}
      />
    );
  // A pack that the address asks for comes first. An unfinished payment still goes before it.
  const chosenPackFirst =
    offer?.kind === 'tokens' && !!state.data && !state.data.checkout?.waiting;
  return (
    <div>
      <h1 className="mb-3 text-2xl font-bold">{__('Billing')}</h1>
      <PaymentModeNotice notice={currentConfig?.paymentNotice} />
      {Intro && <Intro />}
      {(offer || selectionUnavailable) && (
        <p className="mb-4">
          {selectionUnavailable &&
            __(
              'This offer is unavailable. Review the current billing options.'
            )}{' '}
          <Link className="underline" href={accountRoutes.billing}>
            {__('View all billing options')}
          </Link>
        </p>
      )}
      {catalogueFailed && (
        <p role="alert" className="mb-4 text-danger-500">
          {__('Could not load billing options. Please reload and try again.')}
        </p>
      )}
      {existingMembership?.collectionHeld && (
        <ExistingBillingNotice
          account={state.data?.accountId ?? ''}
          browserId={state.data?.cancellationBrowserId ?? null}
          membership={existingMembership}
          canManage={state.data?.canManage === true}
          onRefresh={refreshBilling}
        />
      )}
      {chosenPackFirst && packCheckout}
      {PurchaseConfirmed &&
        returnedCheckout !== null &&
        state.data?.checkout?.paymentStatus === 'accepted' && (
          <PurchaseConfirmed
            checkoutId={returnedCheckout}
            current={state.data.checkout.id === returnedCheckout}
          />
        )}
      {state.data?.checkout && (
        <section
          aria-label={__('Checkout status')}
          role="status"
          className="account-card mb-6 rounded-lg border border-(--border-primary) p-6"
        >
          <h2 className="font-semibold">
            {state.data.checkout.waiting
              ? __('Waiting for checkout confirmation')
              : state.data.checkout.status === 'refunded'
                ? __('Payment refunded')
                : state.data.checkout.status === 'failed'
                  ? __('Checkout was not completed')
                  : __('Checkout confirmed')}
          </h2>
          <p>
            {state.data.checkout.paymentStatus === 'accepted'
              ? __('Payment confirmed by the provider.')
              : state.data.checkout.paymentStatus === 'refunded'
                ? __('Payment refunded by the provider.')
                : state.data.checkout.paymentStatus === 'failed'
                  ? __('The provider reported that checkout failed or expired.')
                  : __('Payment has not been confirmed by the provider.')}
          </p>
          {state.data.checkout.expectedAllowance > 0 &&
            state.data.checkout.paymentStatus !== 'refunded' && (
              <p>
                {state.data.checkout.allowanceCredited
                  ? state.data.checkout.kind === 'token_pack'
                    ? __('Purchased tokens have been credited.')
                    : __('Subscription tokens have been credited.')
                  : state.data.checkout.kind === 'token_pack'
                    ? __('Purchased tokens have not been confirmed yet.')
                    : __('Subscription tokens have not been confirmed yet.')}
              </p>
            )}
          {state.data.checkout.paymentStatus === 'refunded' &&
            state.data.checkout.status !== 'refunded' && (
              <p>
                {__(
                  'Refund confirmed; token adjustment is awaiting confirmation.'
                )}
              </p>
            )}
          {state.data.checkout.waiting && (
            <p>
              {__(
                'Do not start another payment while this checkout is being checked. This page refreshes automatically.'
              )}
            </p>
          )}
          {state.data.checkout.status === 'review' && (
            <p>
              {__(
                'This checkout needs review. Contact support if confirmation does not arrive.'
              )}
            </p>
          )}
          <button
            type="button"
            className="mt-3 underline"
            disabled={state.isFetching}
            onClick={() => {
              void state.refetch();
            }}
          >
            {__('Check status')}
          </button>
          {state.data.canManage &&
            state.data.checkout.waiting &&
            state.data.checkout.paymentStatus === 'unknown' &&
            state.data.checkout.status === 'pending' &&
            state.data.checkout.canResume &&
            (state.data.checkout.kind !== 'token_pack' || mayBuyPacks) &&
            !state.isError && (
              <button
                type="button"
                disabled={resume.isPending || redirecting || state.isFetching}
                className="mt-3 ml-4 underline"
                onClick={() => {
                  const checkoutId = state.data?.checkout?.id;
                  if (checkoutId) resume.mutate({ checkoutId });
                }}
              >
                {__('Return to existing checkout')}
              </button>
            )}
          {resume.error && (
            <p role="alert">
              {__(
                'Checkout unavailable. Check your payment status before retrying.'
              )}
            </p>
          )}
        </section>
      )}
      {showSubscription &&
        !catalogueFailed &&
        billingConfig?.localDecisions &&
        state.data?.canManage &&
        state.data.hasSubscriptionHistory &&
        !state.error && <MembershipDecisions busy={busy} />}
      {showSubscription && (
        <div className="account-card mb-6 rounded-lg border border-(--border-primary) p-6">
          <h2 className="mb-2 font-semibold">{__('Current Plan')}</h2>
          {!externalAccess && (
            <p className="text-xl font-bold">
              {state.data
                ? finiteAccess && !subscription
                  ? __('Existing membership access')
                  : planName
                : __('Loading...')}
            </p>
          )}
          {externalAccess ? (
            <ExternalMembershipStatus
              access={externalAccess}
              planName={planName ?? externalAccess.planId}
              locale={locale}
            />
          ) : subscription ? (
            <div className="mt-4 text-sm text-(--text-secondary)">
              <dl className="grid gap-4 sm:grid-cols-2">
                <div className="account-fact">
                  <dt>{__('Status')}</dt>
                  <dd
                    className={
                      status === 'active' || status === 'trialing'
                        ? 'text-success-400'
                        : 'text-warning-400'
                    }
                  >
                    {statusLabel}
                  </dd>
                </div>
                {subscription.currentPeriodEnd && (
                  <div className="account-fact">
                    <dt>{__('Runs until')}</dt>
                    <dd>
                      {new Intl.DateTimeFormat(locale, {
                        dateStyle: 'long',
                        timeZone: 'UTC',
                      }).format(new Date(subscription.currentPeriodEnd))}
                    </dd>
                  </div>
                )}
              </dl>
              {subscription.replaceable && (
                <p className="mt-2 text-(--text-primary)" role="status">
                  {subscription.status === 'trialing'
                    ? __(
                        'Your trial ends by itself. Choose a membership below to continue.'
                      )
                    : __(
                        'There is no usable card to renew this membership. Choose a membership below and pay with a card. The days you have left are kept.'
                      )}
                </p>
              )}
            </div>
          ) : finiteAccess ? (
            <div className="mt-1 text-sm text-(--text-secondary)">
              <p>
                {__('Access until {date} (UTC)', {
                  date: finiteAccess.validUntil.slice(0, 19),
                })}
              </p>
              {finiteAccess.reviewAfter && (
                <p>
                  {__('Access review by {date} (UTC)', {
                    date: finiteAccess.reviewAfter.slice(0, 19),
                  })}
                </p>
              )}
              <p>
                {__(
                  'This access does not start a new subscription or grant additional tokens.'
                )}
              </p>
            </div>
          ) : (
            state.data && (
              <p className="mt-1 text-sm text-(--text-secondary)">
                {__('No active membership')}
              </p>
            )
          )}
        </div>
      )}
      {showSubscription &&
        offer?.kind !== 'tokens' &&
        !selectionUnavailable &&
        !state.data?.checkout?.waiting &&
        !catalogueFailed &&
        state.data?.canSubscribe &&
        plans &&
        providers && (
          <SubscriptionCheckout
            key={JSON.stringify(['membership', state.data.accountId, offer])}
            plans={plans}
            providers={providers}
            initialSelection={offer}
            pending={busy}
            error={
              checkout.error
                ? __(
                    'Checkout unavailable. Check your payment status before retrying.'
                  )
                : undefined
            }
            onCheckout={(input) => {
              const account = state.data?.accountId;
              if (account && !busy)
                checkout.mutate({
                  ...input,
                  quote: { ...input.quote, account },
                });
            }}
          />
        )}
      {showSubscription &&
        state.data?.canManage &&
        !subscription &&
        !catalogueFailed &&
        !state.data.canSubscribe &&
        providers?.length === 0 && (
          <p role="status" className="mb-6">
            {__('Payments are currently unavailable.')}
          </p>
        )}
      {state.data && !state.data.canManage && (
        <p role="status" className="mb-6">
          {__('Only the account owner or an administrator can manage billing.')}
        </p>
      )}
      {showTokens && (
        <div className="account-card mb-6 rounded-lg border border-(--border-primary) p-6">
          <h2 className="mb-2 font-semibold">{__('Token Balance')}</h2>
          <p className="text-xl font-bold">
            {total?.toLocaleString(locale) ??
              (wallet.isError ? __('Balance unavailable') : __('Loading...'))}
          </p>
          {(tokenBalance?.planBalance ?? 0) > 0 &&
            (tokenBalance?.purchasedBalance ?? 0) > 0 && (
              <p className="mt-1 text-sm text-(--text-secondary)">
                {__('Plan:')}{' '}
                {(tokenBalance?.planBalance ?? 0).toLocaleString()}
                {' · '}
                {__('Purchased:')}{' '}
                {(tokenBalance?.purchasedBalance ?? 0).toLocaleString()}
              </p>
            )}
          {tokenBalance && (
            <p className="mt-1 text-sm text-(--text-secondary)">
              {__('Lifetime used:')}{' '}
              {tokenBalance.lifetimeUsed?.toLocaleString(locale)}
            </p>
          )}
          {state.data?.canManage &&
            !state.isError &&
            !wallet.isError &&
            wallet.data?.orgId && (
              <WalletHistory
                key={wallet.data.orgId}
                account={wallet.data.orgId}
              />
            )}
        </div>
      )}
      {tokenMembershipMissing && (
        <p role="status">
          {__('An active membership is required for this token offer.')}
        </p>
      )}
      {!catalogueFailed &&
        offer?.kind === 'tokens' &&
        billingConfig &&
        (!showTokens || !selectedPack) && (
          <p role="status">
            {__(
              'This offer is unavailable. Review the current billing options.'
            )}
          </p>
        )}
      {!chosenPackFirst && packCheckout}
      {showSubscription && (
        <div className="flex flex-wrap gap-3">
          <a
            href={contentRoutes.pricing}
            className="rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-600"
          >
            {__('View Plans')}
          </a>
          {state.data?.portalProviderId && (
            <button
              onClick={() => {
                const providerId = state.data?.portalProviderId;
                const account = state.data?.accountId;
                if (account && providerId && !busy)
                  portal.mutate({ account, providerId });
              }}
              disabled={busy}
              className="rounded-lg border border-(--border-primary) px-4 py-2 text-sm transition-colors hover:bg-(--surface-secondary) focus-visible:outline-2 focus-visible:outline-brand-500 disabled:opacity-50"
            >
              {portal.isPending ? __('Loading...') : __('Manage Billing')}
            </button>
          )}
        </div>
      )}
      {showSubscription &&
        !busy &&
        state.data?.canManage &&
        state.data.savedCardsProviderId &&
        state.data.savedCardsProviderId === state.data.portalProviderId &&
        wallet.data?.orgId && (
          <SavedPaymentMethods
            account={wallet.data.orgId}
            providerId={state.data.savedCardsProviderId}
          />
        )}
      {state.data?.canManage && !busy && (
        <SavedCards
          key={'cards:' + state.data.accountId}
          renews={!!subscription}
        />
      )}
      {state.data?.canManage &&
        !state.isError &&
        !wallet.isError &&
        wallet.data?.orgId && (
          <BillingHistory
            key={wallet.data.orgId}
            account={wallet.data.orgId}
            membership={Boolean(
              !catalogueFailed &&
              billingConfig?.localDecisions &&
              state.data.hasSubscriptionHistory
            )}
          />
        )}
      <PaymentHelp />
      {portal.error && (
        <p role="alert" className="mt-3 text-danger-500">
          {__('Could not load billing options. Please reload and try again.')}
        </p>
      )}
    </div>
  );
}
