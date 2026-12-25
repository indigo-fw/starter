import { DEFAULT_LOCALE, LOCALES, type Locale } from '@/lib/constants';

// The locale becomes a template directory and CMS key. Use the account's
// saved interface language only when this installation actually supports it.
export function accountMailLocale(value: unknown): Locale {
  return LOCALES.find((locale) => locale === value) ?? DEFAULT_LOCALE;
}

// Only seed a new profile during registration. Existing account mail must
// never take its language from a password reset or resend request.
export function registrationLanguage(saved: unknown, preferred: unknown) {
  if (saved != null) return {};
  const lang = LOCALES.find((locale) => locale === preferred);
  return lang ? { lang } : {};
}
