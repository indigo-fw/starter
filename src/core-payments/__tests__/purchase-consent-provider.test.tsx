import { StrictMode } from 'react';

import {
  PurchaseAnalyticsConsentProvider,
  usePurchaseAnalyticsBrowserSafe,
} from '../components/PurchaseAnalyticsConsentProvider';
import type {
  PurchaseBrowserConsent,
  PurchaseBrowserDecision,
} from '../types/purchase-browser';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useConsent } from '@/core/lib/consent/context';
import {
  clearStoredConsent,
  setStoredConsent,
} from '@/core/lib/consent/storage';

const mocks = vi.hoisted(() => {
  const actorId = '00000000-0000-4000-8000-000000000099';
  const remote: Extract<PurchaseBrowserConsent, { enabled: true }> = {
    enabled: true,
    actorId,
    measurementId: 'G-TEST123',
    revision: null,
    status: 'unknown',
    policy: {
      version: '1',
      categories: ['necessary', 'analytics', 'marketing'],
    },
  };
  const query = vi.fn(async () => structuredClone(remote));
  const mutate = vi.fn(async (input: PurchaseBrowserDecision) => {
    remote.status = input.status;
    remote.revision = crypto.randomUUID();
    return { revision: remote.revision, status: input.status };
  });
  const capture = vi.fn();
  const client = {
    purchaseAnalytics: {
      consent: { query },
      recordConsent: { mutate },
      captureCheckout: { mutate: capture },
    },
  };
  return { actorId, remote, query, mutate, capture, client, signedIn: true };
});
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: mocks.signedIn ? { user: { id: mocks.actorId } } : null,
  }),
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: { useUtils: () => ({ client: mocks.client }) },
}));

function Controls() {
  const consent = useConsent();
  const browser = usePurchaseAnalyticsBrowserSafe();
  return (
    <>
      <button onClick={consent.acceptAll}>Accept</button>
      <button onClick={consent.rejectNonEssential}>Reject</button>
      <button onClick={consent.withdrawConsent}>Withdraw</button>
      <span>{browser ? 'Controller ready' : 'No controller'}</span>
      <span>
        {consent.isOpen ? 'Consent settings open' : 'Consent settings closed'}
      </span>
    </>
  );
}
beforeEach(() => {
  clearStoredConsent();
  vi.clearAllMocks();
  mocks.signedIn = true;
  mocks.remote.revision = null;
  mocks.remote.status = 'unknown';
});
afterEach(() => {
  cleanup();
  clearStoredConsent();
});

it('reopens an unrecorded guest choice after login without treating hydration as a grant', async () => {
  setStoredConsent({
    v: 1,
    state: { necessary: true, analytics: true, marketing: true },
    consentedAt: new Date().toISOString(),
    policyVersion: '1',
    categories: ['necessary', 'analytics', 'marketing'],
  });
  render(
    <StrictMode>
      <PurchaseAnalyticsConsentProvider>
        <Controls />
      </PurchaseAnalyticsConsentProvider>
    </StrictMode>
  );
  expect(screen.getByText('Controller ready')).toBeTruthy();
  await waitFor(() =>
    expect(screen.getByText('Consent settings open')).toBeTruthy()
  );
  expect(mocks.query).toHaveBeenCalled();
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(mocks.capture).not.toHaveBeenCalled();
});
it('persists explicit accept and withdrawal after StrictMode cleanup/setup replay', async () => {
  const result = vi.fn();
  const changed = vi.fn(),
    withdrawn = vi.fn();
  render(
    <StrictMode>
      <PurchaseAnalyticsConsentProvider
        onAnalyticsResult={result}
        onConsentChange={changed}
        onConsentWithdraw={withdrawn}
      >
        <Controls />
      </PurchaseAnalyticsConsentProvider>
    </StrictMode>
  );
  fireEvent.click(screen.getByText('Accept'));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(result).toHaveBeenCalledWith({
      status: 'recorded',
      consent: 'granted',
    })
  );
  expect(changed).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Withdraw'));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(2));
  expect(mocks.mutate.mock.calls[1]?.[0]).toMatchObject({
    status: 'denied',
    expectedActorId: mocks.actorId,
  });
  expect(withdrawn).toHaveBeenCalledTimes(1);
});
it('saves local guest rejection without replaying it automatically on later sign-in', async () => {
  mocks.signedIn = false;
  const result = vi.fn();
  const tree = () => (
    <PurchaseAnalyticsConsentProvider onAnalyticsResult={result}>
      <Controls />
    </PurchaseAnalyticsConsentProvider>
  );
  const view = render(tree());
  fireEvent.click(screen.getByText('Reject'));
  await waitFor(() =>
    expect(result).toHaveBeenCalledWith({
      status: 'skipped',
      reason: 'account_unavailable',
    })
  );
  mocks.signedIn = true;
  view.rerender(tree());
  expect(mocks.query).not.toHaveBeenCalled();
  expect(mocks.mutate).not.toHaveBeenCalled();
});

it('retries a lost withdrawal reply with the same command and revision', async () => {
  const result = vi.fn();
  render(
    <PurchaseAnalyticsConsentProvider onAnalyticsResult={result}>
      <Controls />
    </PurchaseAnalyticsConsentProvider>
  );
  fireEvent.click(screen.getByText('Accept'));
  await waitFor(() =>
    expect(result).toHaveBeenCalledWith({
      status: 'recorded',
      consent: 'granted',
    })
  );
  const previousRevision = mocks.remote.revision;
  mocks.mutate.mockImplementationOnce(async (input) => {
    mocks.remote.status = input.status;
    mocks.remote.revision = crypto.randomUUID();
    throw new Error('Lost withdrawal reply');
  });
  fireEvent.click(screen.getByText('Withdraw'));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(3));
  const withdrawal = mocks.mutate.mock.calls[1]?.[0];
  expect(withdrawal).toMatchObject({
    status: 'denied',
    expectedRevision: previousRevision,
  });
  expect(mocks.mutate.mock.calls[2]?.[0]).toEqual(withdrawal);
  await waitFor(() =>
    expect(result).toHaveBeenLastCalledWith({
      status: 'recorded',
      consent: 'denied',
    })
  );
});

it('does not query purchase analytics from a local mirror when the current cookie is missing', async () => {
  const { result } = renderHook(() => usePurchaseAnalyticsBrowserSafe(), {
    wrapper: PurchaseAnalyticsConsentProvider,
  });
  setStoredConsent({
    v: 1,
    state: { necessary: true, analytics: true },
    consentedAt: new Date().toISOString(),
    policyVersion: '1',
    categories: ['necessary', 'analytics', 'marketing'],
  });
  document.cookie = 'indigo-consent=; path=/; max-age=0';
  expect(localStorage.getItem('indigo-consent')).toBeTruthy();
  const client = result.current;
  if (!client) throw Error('Missing capture client');
  await expect(
    client.captureCheckout({
      checkoutId: crypto.randomUUID(),
      kind: 'subscription',
    })
  ).resolves.toEqual({ status: 'skipped', reason: 'consent_unavailable' });
  expect(mocks.query).not.toHaveBeenCalled();
  expect(mocks.capture).not.toHaveBeenCalled();
});

it('does not open a purchase consent query for a server choice the browser no longer has', () => {
  render(
    <PurchaseAnalyticsConsentProvider
      initialConsent={{
        v: 1,
        policyVersion: '1',
        categories: ['necessary', 'analytics', 'marketing'],
        state: { necessary: true, analytics: true, marketing: true },
        consentedAt: new Date().toISOString(),
      }}
    >
      <Controls />
    </PurchaseAnalyticsConsentProvider>
  );
  expect(screen.getByText('Consent settings open')).toBeTruthy();
  expect(mocks.query).not.toHaveBeenCalled();
  expect(mocks.mutate).not.toHaveBeenCalled();
});

it('does not reopen consent from a reply that outlived its cookie', async () => {
  setStoredConsent({
    v: 1,
    policyVersion: '1',
    categories: ['necessary', 'analytics', 'marketing'],
    state: { necessary: true, analytics: true, marketing: false },
    consentedAt: new Date().toISOString(),
  });
  const reply = Promise.withResolvers<typeof mocks.remote>();
  mocks.query.mockImplementationOnce(() => reply.promise);
  render(
    <PurchaseAnalyticsConsentProvider>
      <Controls />
    </PurchaseAnalyticsConsentProvider>
  );
  expect(mocks.query).toHaveBeenCalledOnce();
  setStoredConsent({
    v: 1,
    policyVersion: '1',
    categories: ['necessary', 'analytics', 'marketing'],
    state: { necessary: true, analytics: false, marketing: false },
    consentedAt: new Date().toISOString(),
  });
  await act(async () => {
    reply.resolve(mocks.remote);
    await reply.promise;
  });
  expect(screen.getByText('Consent settings closed')).toBeTruthy();
  expect(mocks.mutate).not.toHaveBeenCalled();
});
