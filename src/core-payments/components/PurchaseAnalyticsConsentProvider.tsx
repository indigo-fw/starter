'use client';

import {
  type ComponentProps,
  createContext,
  useContext,
  useEffect,
  useMemo,
} from 'react';

import {
  PurchaseAnalyticsBrowserClient,
  type PurchaseBrowserResult,
} from '../lib/purchase-browser';

import { ConsentProvider, useConsent } from '@/core/lib/consent/context';
import { getConsentCookie } from '@/core/lib/consent/storage';
import {
  DEFAULT_CATEGORIES,
  DEFAULT_POLICY_VERSION,
  isStoredConsentCurrent,
} from '@/core/lib/consent/types';
import { useSession } from '@/lib/auth-client';
import { trpc } from '@/lib/trpc/client';

const BrowserContext = createContext<PurchaseAnalyticsBrowserClient | null>(
  null
);
type Props = ComponentProps<typeof ConsentProvider> & {
  onAnalyticsResult?: (result: PurchaseBrowserResult) => void;
};

/** Opt-in replacement for ConsentProvider, under auth/tRPC. Tracking still defaults off server-side. */
export function PurchaseAnalyticsConsentProvider({
  children,
  categories = DEFAULT_CATEGORIES,
  policyVersion = DEFAULT_POLICY_VERSION,
  storage,
  onConsentChange,
  onConsentWithdraw,
  onAnalyticsResult,
  ...props
}: Props) {
  const { data: session } = useSession();
  const actorId = session?.user.id ?? null;
  const rpc = trpc.useUtils().client;
  const cookieName = storage?.cookieName;
  const cookieMaxAge = storage?.cookieMaxAge;
  const client = useMemo(() => {
    const askedCategories = [...categories];
    if (!askedCategories.includes('necessary'))
      askedCategories.unshift('necessary');
    return new PurchaseAnalyticsBrowserClient({
      getActorId: () => actorId,
      getLocalConsent: () => {
        const record = getConsentCookie({ cookieName, cookieMaxAge });
        return {
          analytics:
            isStoredConsentCurrent(record, askedCategories, policyVersion) &&
            record?.state.analytics === true,
          policy: { version: policyVersion, categories: askedCategories },
        };
      },
      rpc: {
        consent: (signal) =>
          rpc.purchaseAnalytics.consent.query(undefined, { signal }),
        recordConsent: (input, signal) =>
          rpc.purchaseAnalytics.recordConsent.mutate(input, { signal }),
        captureCheckout: (input, signal) =>
          rpc.purchaseAnalytics.captureCheckout.mutate(input, { signal }),
      },
    });
  }, [actorId, categories, cookieName, cookieMaxAge, policyVersion, rpc]);

  // Abort external requests when this account, policy or provider instance leaves the tree.
  useEffect(() => {
    client.activate();
    return () => client.dispose();
  }, [client]);

  async function recordDecision(status: 'granted' | 'denied') {
    const result = await client.recordDecision(status);
    const finalResult =
      result.status === 'failed' ? await client.retryDecision() : result;
    onAnalyticsResult?.(finalResult);
  }
  return (
    <ConsentProvider
      {...props}
      storage={storage}
      categories={categories}
      policyVersion={policyVersion}
      onConsentChange={(state, record) => {
        void recordDecision(state.analytics === true ? 'granted' : 'denied');
        onConsentChange?.(state, record);
      }}
      onConsentWithdraw={() => {
        void recordDecision('denied');
        onConsentWithdraw?.();
      }}
    >
      <BrowserContext.Provider value={client}>
        <ReconfirmUnrecordedConsent actorId={actorId} client={client} />
        {children}
      </BrowserContext.Provider>
    </ConsentProvider>
  );
}

/** A guest cookie can reopen the question after login, never answer it for the account. */
function ReconfirmUnrecordedConsent({
  actorId,
  client,
}: {
  actorId: string | null;
  client: PurchaseAnalyticsBrowserClient;
}) {
  const { hasConsented, consent, openSettings, permitsNow } = useConsent();
  const rpc = trpc.useUtils().client;
  const localGrant = hasConsented && consent.analytics === true;
  useEffect(() => {
    if (
      !actorId ||
      !localGrant ||
      client.hasExplicitChoice() ||
      !permitsNow('analytics')
    )
      return;
    const controller = new AbortController();
    void rpc.purchaseAnalytics.consent
      .query(undefined, { signal: controller.signal })
      .then((current) => {
        if (
          !controller.signal.aborted &&
          !client.hasExplicitChoice() &&
          permitsNow('analytics') &&
          current.enabled &&
          current.actorId === actorId &&
          current.status === 'unknown'
        )
          openSettings();
      })
      .catch(() => {
        // Unavailable server evidence cannot grant consent or block account access.
      });
    return () => controller.abort();
  }, [actorId, client, localGrant, openSettings, permitsNow, rpc]);
  return null;
}

/** Custom checkout UI can await bounded capture before its hosted-checkout redirect. */
export function usePurchaseAnalyticsBrowserSafe() {
  return useContext(BrowserContext);
}
