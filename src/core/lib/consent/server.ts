/**
 * Server-side consent reader — keeps the banner SSR-stable.
 *
 * The cookie is the persistent source of truth (see ./storage.ts). On the
 * server we read it via next/headers so the public layout can pass it to
 * <ConsentProvider initialConsent={...}>, eliminating the hydration flash
 * where consent-gated UI flickers between "no consent" (SSR) and "consented"
 * (post-hydration cookie read).
 */
import { type ConsentStorageOptions, readConsentCookie } from './storage';
import type { StoredConsent } from './types';
import { headers } from 'next/headers';
import 'server-only';

export type ServerConsentOptions = Pick<
  ConsentStorageOptions,
  'cookieName' | 'cookieMaxAge'
>;

/** Invalid, ambiguous and expired cookies never activate a server-rendered widget. */
export async function getServerConsent(
  options?: ServerConsentOptions
): Promise<StoredConsent | null> {
  try {
    // Reading the raw header preserves duplicates and decodes each value only once.
    return readConsentCookie((await headers()).get('cookie') ?? '', options);
  } catch {
    return null;
  }
}
