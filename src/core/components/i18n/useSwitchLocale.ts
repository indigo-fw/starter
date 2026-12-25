'use client';

import { languageDestination, usePageLanguages } from './PageLanguages';

import { rememberLocaleChoice } from '@/core/lib/i18n/locale-preference';
import { useSession } from '@/lib/auth-client';
import type { Locale } from '@/lib/constants';
import { trpc } from '@/lib/trpc/client';

/** Stores the chosen language and reloads the page in it. */
export function useSwitchLocale() {
  const page = usePageLanguages();
  const { data: session } = useSession();
  const setPreferredLocale = trpc.auth.setPreferredLocale.useMutation();

  return (locale: Locale) => {
    // The proxy falls back to the signed-in member preference on another device.
    if (session?.user) setPreferredLocale.mutate({ locale });
    rememberLocaleChoice(locale);
    // Reload the root layout with the new locale messages.
    const target = languageDestination(window.location, locale, page);
    requestAnimationFrame(() => {
      window.location.assign(target);
    });
  };
}
