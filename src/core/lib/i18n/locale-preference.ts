/**
 * The stored interface language (`preferred_locale` cookie).
 *
 * A language prefix in an address is not a choice: a visitor can open `/fr/...`
 * from a shared link. The preference changes only when the visitor picks a
 * language, or on the first visit of somebody without any preference.
 */
export const LOCALE_COOKIE = 'preferred_locale';
export const LOCALE_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;

/** Client only: store an explicit choice before navigating. */
export function rememberLocaleChoice(locale: string): void {
  document.cookie = `${LOCALE_COOKIE}=${encodeURIComponent(locale)}; Path=/; Max-Age=${LOCALE_COOKIE_MAX_AGE}; SameSite=Lax`;
}

/** Whether opening an address with a language prefix stores that language. */
export function storesUrlLocale(input: {
  /** The stored preference when it is a supported language. */
  cookieLocale: string | null | undefined;
  /** The account of a registered member carries its own preference. */
  isRegistered: boolean;
}): boolean {
  return !input.cookieLocale && !input.isRegistered;
}
