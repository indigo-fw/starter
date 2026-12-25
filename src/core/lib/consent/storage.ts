/**
 * Consent storage — client-side cookie I/O.
 *
 * The cookie is the source of truth: it survives across tabs, is readable
 * server-side for hydration-stable SSR, and carries a real expiry. localStorage
 * is mirrored as a best-effort cache only — every read still goes through the
 * cookie so the two never drift.
 */
import type { StoredConsent } from './types';
import {
  DEFAULT_CATEGORIES,
  DEFAULT_POLICY_VERSION,
  isStoredConsentCurrent,
  parseStoredConsent,
} from './types';

const DEFAULT_STORAGE_KEY = 'indigo-consent';
const DEFAULT_COOKIE_NAME = 'indigo-consent';
const DEFAULT_COOKIE_MAX_AGE = 365 * 24 * 60 * 60; // 1 year

export interface ConsentStorageOptions {
  /** localStorage mirror key. */
  storageKey?: string;
  /** Cookie name (also used by the server reader). */
  cookieName?: string;
  /** Cookie max-age in seconds. */
  cookieMaxAge?: number;
  /** Cookie domain (e.g. '.example.com'). Defaults to current host. */
  cookieDomain?: string;
  /** Set Secure cookie attribute. Defaults to true when on https. */
  cookieSecure?: boolean;
}

function readClientCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const cookies = document.cookie.split('; ');
  const prefix = `${name}=`;
  for (const c of cookies) {
    if (c.startsWith(prefix)) return c.slice(prefix.length);
  }
  return null;
}

function tryParse(raw: string | null): StoredConsent | null {
  if (!raw) return null;
  try {
    return parseStoredConsent(JSON.parse(decodeURIComponent(raw)));
  } catch {
    return null;
  }
}

/**
 * Read the stored consent record on the client.
 * Cookie wins; localStorage is only consulted if the cookie is missing
 * (e.g. third-party cookies stripped) — and even then it's a best-effort read.
 */
export function getStoredConsent(
  options?: ConsentStorageOptions
): StoredConsent | null {
  if (typeof window === 'undefined') return null;

  const cookieName = options?.cookieName ?? DEFAULT_COOKIE_NAME;
  const storageKey = options?.storageKey ?? DEFAULT_STORAGE_KEY;

  // A stale mirror must not override a damaged cookie or a browser storage denial.
  try {
    const raw = readClientCookie(cookieName);
    if (raw !== null) return tryParse(raw);
  } catch {
    return null;
  }

  try {
    return tryParse(localStorage.getItem(storageKey));
  } catch {
    return null;
  }
}

/**
 * Persist a consent record. Writes both cookie (source of truth, SSR-readable)
 * and a localStorage mirror (fast client access).
 */
export function setStoredConsent(
  record: StoredConsent,
  options?: ConsentStorageOptions
): void {
  if (typeof window === 'undefined') return;

  const storageKey = options?.storageKey ?? DEFAULT_STORAGE_KEY;
  const cookieName = options?.cookieName ?? DEFAULT_COOKIE_NAME;
  const maxAge = options?.cookieMaxAge ?? DEFAULT_COOKIE_MAX_AGE;
  const domain = options?.cookieDomain;
  const secure =
    options?.cookieSecure ??
    (typeof location !== 'undefined' && location.protocol === 'https:');

  try {
    const json = JSON.stringify(record);
    const parts = [
      `${cookieName}=${encodeURIComponent(json)}`,
      'path=/',
      `max-age=${maxAge}`,
      'SameSite=Lax',
    ];
    if (domain) parts.push(`domain=${domain}`);
    if (secure) parts.push('Secure');
    document.cookie = parts.join('; ');
    // Other tabs use the mirror event to reread the cookie. Publish it last.
    localStorage.setItem(storageKey, json);
  } catch {
    // Storage can be blocked even if the cookie was saved.
  }
}

/** Erase the cookie + localStorage mirror. Used when consent is withdrawn or invalidated. */
export function clearStoredConsent(options?: ConsentStorageOptions): void {
  if (typeof window === 'undefined') return;

  const storageKey = options?.storageKey ?? DEFAULT_STORAGE_KEY;
  const cookieName = options?.cookieName ?? DEFAULT_COOKIE_NAME;
  const domain = options?.cookieDomain;

  try {
    const parts = [`${cookieName}=`, 'path=/', 'max-age=0', 'SameSite=Lax'];
    if (domain) parts.push(`domain=${domain}`);
    document.cookie = parts.join('; ');
  } catch {
    // Still clear the mirror.
  }
  try {
    localStorage.removeItem(storageKey);
  } catch {
    // Storage can be blocked.
  }
}

/** True iff any stored consent record exists. Does NOT validate freshness. */
export function hasConsentChoice(options?: ConsentStorageOptions): boolean {
  return getStoredConsent(options) !== null;
}

/** Check what accompanied this request. A localStorage mirror or client input
 * cannot replace a missing cookie. Both public layouts use the default policy.
 * This preference is client controlled and never authenticates an account. */
export function hasRequestMarketingConsent(
  headers: Pick<Headers, 'get'>
): boolean {
  return hasRequestChoice(headers, 'marketing');
}

export function hasRequestAnalyticsConsent(
  headers: Pick<Headers, 'get'>
): boolean {
  return hasRequestChoice(headers, 'analytics');
}

function hasRequestChoice(
  headers: Pick<Headers, 'get'>,
  category: 'marketing' | 'analytics'
) {
  const record = readConsentCookie(headers.get('cookie') ?? '');
  return (
    isStoredConsentCurrent(
      record,
      DEFAULT_CATEGORIES,
      DEFAULT_POLICY_VERSION
    ) && record.state[category] === true
  );
}

export function readConsentCookie(
  header: string,
  options?: ConsentStorageOptions
): StoredConsent | null {
  const name = (options?.cookieName ?? DEFAULT_COOKIE_NAME) + '=';
  const values = header
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(name));
  if (values.length !== 1) return null;
  const raw = values[0]?.slice(name.length);
  if (!raw || raw.length > 4096) return null;
  const record = tryParse(raw);
  if (!record) return null;
  const at = Date.parse(record.consentedAt);
  const age = Date.now() - at;
  const lifetime = options?.cookieMaxAge ?? DEFAULT_COOKIE_MAX_AGE;
  if (
    !Number.isFinite(at) ||
    new Date(at).toISOString() !== record.consentedAt ||
    age < -300000 ||
    !Number.isFinite(lifetime) ||
    lifetime <= 0 ||
    age >= lifetime * 1000
  )
    return null;
  return record;
}

/** Tracking decisions need the cookie the browser can still send. The mirror is never a grant. */
export function getConsentCookie(
  options?: ConsentStorageOptions
): StoredConsent | null {
  try {
    return typeof document === 'undefined'
      ? null
      : readConsentCookie(document.cookie, options);
  } catch {
    return null;
  }
}
