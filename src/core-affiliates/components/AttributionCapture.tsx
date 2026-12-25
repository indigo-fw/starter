'use client';

import { useEffect, useRef } from 'react';

import {
  campaignValue,
  marketingExtras,
  marketingOrigin,
  namesPartner,
  partnerKeys,
} from '../lib/attribution-sanitizer';

import { readInviteCode } from '@/core-affiliates/lib/invite-code';
import { browserViewDigest } from '@/core/lib/auth/browser-view';
import { useConsentSafe } from '@/core/lib/consent/context';
import { useSession } from '@/lib/auth-client';
import { trpc } from '@/lib/trpc/client';

const COOKIE_NAME = 'indigo_attribution';
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60; // 30 days

/** URL params to capture. ref + standard UTM params. */
const TRACKED_PARAMS = [
  'ref',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
] as const;

function getCookie(name: string): string | null {
  try {
    const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    clearCookie(name);
    return null;
  }
}

function setCookie(name: string, value: string) {
  try {
    document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=${COOKIE_MAX_AGE}; SameSite=Lax${window.location.protocol === 'https:' ? '; Secure' : ''}`;
  } catch {
    /* No persistent storage, no attribution. */
  }
}

function clearCookie(name: string) {
  try {
    document.cookie = `${name}=; path=/; max-age=0`;
  } catch {
    /* Storage unavailable. */
  }
}

/**
 * Captures marketing attribution data from URL params into a cookie,
 * then sends it to the server after authentication.
 *
 * Tracked params: ?ref=, ?utm_source=, ?utm_medium=, ?utm_campaign=, ?utm_term=, ?utm_content=
 * Keeps only the external referrer origin and a bounded public entry segment.
 *
 * First-touch: only sets the cookie if no attribution cookie exists yet.
 * A partner link or an invitation still replaces an ordinary visit, never another partner.
 * Renders nothing — drop into any layout.
 *
 * The component remains mounted so it can clear cookies on withdrawal.
 * Without a <ConsentProvider> or explicit marketing consent we refuse
 * to write the marketing cookie. The effect re-fires when consent flips to true,
 * so users who accept marketing on the same pageview as their UTM landing still
 * get captured.
 */
export function AttributionCapture() {
  const { data: session, isPending, error } = useSession();
  const captured = useRef<{
    raw: string;
    owner: string;
    email?: string | null;
    pending: boolean;
  } | null>(null);
  const { mutate: claim } = trpc.affiliates.claimInvite.useMutation();
  const { mutate: capture } = trpc.auth.captureAttribution.useMutation();

  // Soft consent read — null when no <ConsentProvider> is in the tree.
  // Without consent infrastructure or without explicit marketing consent,
  // we don't read the URL, don't read the referrer, and don't write the cookie.
  const consentCtx = useConsentSafe();
  const marketingConsent =
    consentCtx?.hasConsented === true && consentCtx.consent.marketing === true;
  const permitsNow = consentCtx?.permitsNow;

  // Step 1: Capture attribution params into cookie (first-touch only, post-consent).
  useEffect(() => {
    if (!marketingConsent || !permitsNow?.('marketing')) return;

    const params = new URLSearchParams(window.location.search);
    const paid = partnerKeys.find((key) => params.get(key)?.trim());
    const code = readInviteCode(params.get('invite'));
    // The first partner wins. An ordinary visit from a search result does not.
    const stored = getCookie(COOKIE_NAME);
    if (stored && (namesPartner(stored) || !(paid || code))) return;

    const data: Record<string, string> = {};

    for (const key of TRACKED_PARAMS) {
      const value =
        key === 'ref'
          ? params.get(key)?.trim().slice(0, 255)
          : campaignValue(params.get(key), key === 'utm_campaign' ? 500 : 255);
      if (value) data[key] = value;
    }

    if (paid && paid !== 'ref')
      data[paid] = params.get(paid)?.trim().slice(0, 255) ?? '';
    if (
      paid === 'click_id' &&
      !['ref', 'fpr', 'binomid'].some((key) => params.has(key)) &&
      params.getAll('click_id').length === 1 &&
      params.getAll('offer_id').length === 1
    ) {
      const { offer_id } = marketingExtras({
        click_id: params.get('click_id') ?? '',
        offer_id: params.get('offer_id') ?? '',
      });
      if (offer_id) data.offer_id = offer_id;
    }
    if (!paid && code) {
      setCookie(COOKIE_NAME, JSON.stringify({ invite: code }));
      return;
    }
    const origin = marketingOrigin(document.referrer);
    if (origin && origin !== window.location.origin) data.referrer = origin;
    if (!Object.keys(data).length) return;
    const safe: Record<string, string> = {
      ...data,
      ...marketingExtras({ landing_page: window.location.pathname }),
    };
    // Keep the paid identifier first even when campaign labels exceed the cookie budget.
    const compact: Record<string, string> = {};
    for (const key of [
      'ref',
      'fpr',
      'click_id',
      'offer_id',
      'binomid',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_term',
      'utm_content',
      'referrer',
      'landing_page',
    ]) {
      const value = safe[key];
      if (!value) continue;
      const item = {
        ...compact,
        [key]: value.slice(0, key === 'utm_campaign' ? 500 : 255),
      };
      if (encodeURIComponent(JSON.stringify(item)).length <= 3800)
        Object.assign(compact, item);
    }
    setCookie(COOKIE_NAME, JSON.stringify(compact));
  }, [marketingConsent, permitsNow]);

  // A guest may become registered without changing user ID. Recheck on
  // session refresh or focus, and clear only the cookie we actually claimed.
  const owner = isPending || error ? undefined : session?.user?.id;
  const email = session?.user?.email;
  useEffect(() => {
    if (!marketingConsent || !owner) return;
    let active = true;
    let cancelCheck: (() => void) | undefined;
    const submit = () => {
      if (!permitsNow?.('marketing')) {
        captured.current = null;
        clearCookie(COOKIE_NAME);
        return;
      }
      const raw = getCookie(COOKIE_NAME);
      if (!raw) return;
      const last = captured.current;
      if (last?.raw === raw) {
        // A pending claim may follow a guest upgrade on the same account only.
        if (last.owner !== owner) {
          captured.current = null;
          clearCookie(COOKIE_NAME);
          return;
        }
        if (last.pending && last.email === email) return;
      }
      const attempt = { raw, owner, email, pending: true };
      captured.current = attempt;
      const finish = () => {
        if (captured.current !== attempt) return;
        if (getCookie(COOKIE_NAME) === attempt.raw) clearCookie(COOKIE_NAME);
        captured.current = null;
      };
      const retry = () => {
        if (captured.current === attempt) attempt.pending = false;
      };
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch {
        finish();
        return;
      }
      try {
        if (
          !data ||
          typeof data !== 'object' ||
          Array.isArray(data) ||
          Object.values(data).some((item) => typeof item !== 'string')
        ) {
          finish();
          return;
        }
        const params = data as Record<string, string>;
        const { invite, ref, utm_source, utm_medium, utm_campaign } = params;
        const isInvite =
          !!invite &&
          !ref &&
          !params.fpr &&
          !params.click_id &&
          !params.binomid;
        if (isInvite && !readInviteCode(invite)) {
          finish();
          return;
        }
        // Rebuild older cookies with the current allowlist before extending them.
        // The per-touch binding stays in this browser and never enters the report.
        const touch = {
          ref: ref?.slice(0, 255),
          utm_source: campaignValue(utm_source),
          utm_medium: campaignValue(utm_medium),
          utm_campaign: campaignValue(utm_campaign, 500),
          ...marketingExtras(params),
        };
        const key = isInvite ? 'inviteOwner' : 'touchOwner';
        const scope = isInvite
          ? ['member-invite', invite, owner]
          : ['campaign', touch, owner];
        cancelCheck = retry;
        void browserViewDigest(JSON.stringify(scope))
          .then((binding) => {
            if (!active || captured.current !== attempt || !binding) {
              retry();
              return;
            }
            if (!permitsNow?.('marketing')) {
              finish();
              return;
            }
            if (getCookie(COOKIE_NAME) !== raw) {
              retry();
              return;
            }
            if (params[key] !== undefined && params[key] !== binding) {
              finish();
              return;
            }
            if (params[key] === undefined) {
              const bound = JSON.stringify(
                isInvite
                  ? { invite, inviteOwner: binding }
                  : { ...touch, touchOwner: binding }
              );
              setCookie(COOKIE_NAME, bound);
              if (getCookie(COOKIE_NAME) !== bound) {
                retry();
                return;
              }
              attempt.raw = bound;
            }
            cancelCheck = undefined;
            if (isInvite) {
              claim(
                { code: invite, owner },
                {
                  onSuccess: (result) => (result.pending ? retry() : finish()),
                  onError: retry,
                }
              );
              return;
            }
            capture(
              {
                owner,
                refCode: touch.ref,
                utmSource: touch.utm_source,
                utmMedium: touch.utm_medium,
                utmCampaign: touch.utm_campaign,
                extra: marketingExtras(params),
              },
              {
                onSuccess: (result) => (result.success ? finish() : retry()),
                onError: retry,
              }
            );
          })
          .catch(retry);
      } catch {
        retry();
      }
    };
    submit();
    window.addEventListener('focus', submit);
    return () => {
      active = false;
      cancelCheck?.();
      window.removeEventListener('focus', submit);
    };
  }, [marketingConsent, permitsNow, owner, email, claim, capture]);

  // When marketing consent is withdrawn, sweep up any leftover attribution cookie.
  useEffect(() => {
    // A client grant can arrive one render after the server snapshot.
    if (permitsNow?.('marketing')) return;
    captured.current = null;
    clearCookie(COOKIE_NAME);
  }, [marketingConsent, permitsNow]);

  return null;
}
