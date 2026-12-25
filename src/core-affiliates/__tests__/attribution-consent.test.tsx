import { AttributionCapture } from '../components/AttributionCapture';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ConsentGate } from '@/core/components/consent/ConsentGate';
import { ConsentProvider } from '@/core/lib/consent/context';
import {
  clearStoredConsent,
  setStoredConsent,
} from '@/core/lib/consent/storage';
import type { StoredConsent } from '@/core/lib/consent/types';

const capture = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({ data: { user: { id: 'member' } } }),
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    auth: { captureAttribution: { useMutation: () => ({ mutate: capture }) } },
    affiliates: { claimInvite: { useMutation: () => ({ mutate: vi.fn() }) } },
  },
}));
const storage = { cookieName: 'local-consent', storageKey: 'local-consent' };
const grant: StoredConsent = {
  v: 1,
  policyVersion: '1',
  categories: ['necessary', 'analytics', 'marketing'],
  state: { necessary: true, analytics: false, marketing: true },
  consentedAt: new Date().toISOString(),
};
beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
});
afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  vi.clearAllMocks();
  clearStoredConsent(storage);
  document.cookie = 'indigo_attribution=; path=/; max-age=0';
  window.history.replaceState({}, '', '/');
});
it('requires a current browser grant even with a cached server grant', () => {
  window.history.replaceState({}, '', '/?utm_source=publisher');
  render(
    <ConsentProvider initialConsent={grant} storage={storage}>
      <AttributionCapture />
    </ConsentProvider>
  );
  expect(capture).not.toHaveBeenCalled();
  expect(document.cookie).not.toContain('indigo_attribution');
});
it('respects custom storage and rechecks authorization before retry after another tab rejects', async () => {
  setStoredConsent(grant, storage);
  window.history.replaceState({}, '', '/?utm_source=publisher');
  render(
    <ConsentProvider initialConsent={null} storage={storage}>
      <AttributionCapture />
    </ConsentProvider>
  );
  await waitFor(() => expect(capture).toHaveBeenCalledOnce());
  capture.mock.calls[0]?.[1].onError();
  setStoredConsent(
    { ...grant, state: { ...grant.state, marketing: false } },
    storage
  );
  fireEvent.focus(window);
  expect(capture).toHaveBeenCalledOnce();
  expect(document.cookie).not.toContain('indigo_attribution');
});

it('retains the first touch after synchronous dispatch failure and retries it on focus', async () => {
  setStoredConsent(grant, storage);
  window.history.replaceState({}, '', '/?utm_source=publisher');
  capture.mockImplementationOnce(() => {
    throw Error('offline');
  });
  render(
    <ConsentProvider initialConsent={grant} storage={storage}>
      <AttributionCapture />
    </ConsentProvider>
  );
  expect(document.cookie).toContain('indigo_attribution');
  await waitFor(() => expect(capture).toHaveBeenCalledOnce());
  fireEvent.focus(window);
  await waitFor(() => expect(capture).toHaveBeenCalledTimes(2));
  expect(capture.mock.calls[1]?.[0]).toEqual(capture.mock.calls[0]?.[0]);
  capture.mock.calls[1]?.[1].onSuccess({ success: true });
  expect(document.cookie).not.toContain('indigo_attribution');
});

it('does not use a local mirror to retry after browser cookie removal', async () => {
  setStoredConsent(grant, storage);
  window.history.replaceState({}, '', '/?ref=partner');
  render(
    <ConsentProvider storage={storage}>
      <AttributionCapture />
    </ConsentProvider>
  );
  await waitFor(() => expect(capture).toHaveBeenCalledOnce());
  capture.mock.calls[0]?.[1].onError();
  document.cookie = 'local-consent=; path=/; max-age=0';
  expect(localStorage.getItem('local-consent')).toBeTruthy();
  fireEvent.focus(window);
  expect(document.cookie).not.toContain('indigo_attribution');
  expect(capture).toHaveBeenCalledOnce();
});

it('ignores extra categories and reconciles other tabs without recording a local decision', () => {
  const changed = vi.fn(),
    withdrawn = vi.fn();
  const choose = (marketing: boolean) =>
    setStoredConsent(
      { ...grant, state: { ...grant.state, marketing, unexpected: true } },
      storage
    );
  choose(true);
  const view = render(
    <ConsentProvider
      storage={storage}
      onConsentChange={changed}
      onConsentWithdraw={withdrawn}
    >
      <ConsentGate category="marketing">
        <span>Marketing widget</span>
      </ConsentGate>
      <ConsentGate category="unexpected">
        <span>Unknown widget</span>
      </ConsentGate>
      <ConsentGate category="necessary">
        <span>Required widget</span>
      </ConsentGate>
    </ConsentProvider>
  );
  expect(view.queryByText('Marketing widget')).toBeTruthy();
  expect(view.queryByText('Unknown widget')).toBeNull();
  choose(false);
  fireEvent(window, new StorageEvent('storage', { key: storage.storageKey }));
  expect(view.queryByText('Marketing widget')).toBeNull();
  choose(true);
  fireEvent.focus(window);
  expect(view.queryByText('Marketing widget')).toBeTruthy();
  document.cookie = 'local-consent=; path=/; max-age=0';
  fireEvent(window, new Event('pageshow'));
  expect(view.queryByText('Marketing widget')).toBeNull();
  expect(view.queryByText('Required widget')).toBeTruthy();
  expect(changed).not.toHaveBeenCalled();
  expect(withdrawn).not.toHaveBeenCalled();
});
