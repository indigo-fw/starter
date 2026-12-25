/**
 * Translation helpers — client-safe, powered by next-intl.
 *
 * `useAdminTranslations(namespace?)` — admin/core client components (next-intl hook).
 *   Requires messages loaded by the dashboard layout (public + admin merged).
 *   Do NOT use in components rendered on public pages — the admin namespace won't exist.
 *
 * `useBlankTranslations()` — public/shared client components. Reads the public
 *   `General` catalogue the root layout ships to every page, through the
 *   translator IntlClientProvider shares; a missing key or a broken message
 *   renders English with `{values}` filled. Outside IntlClientProvider (an
 *   isolated render, a unit test) it renders filled English.
 *
 * `dataTranslations(namespace)` — module-scope extraction marker (identity at runtime).
 *
 * For server components, use `getServerTranslations` from
 * `@/core/lib/i18n/translations-server` (or the re-export at `@/lib/translations-server`).
 *
 * The PO→JSON pipeline replaces dots with @@@ in keys, so we apply the same
 * transform at lookup time to match.
 */
import { useMemo } from 'react';

import { usePublicTranslator } from './IntlClientProvider';
import { blankTranslator } from './data-translations';
import {
  type TranslationFn,
  createTranslationFunction,
  wrapWithFallback,
} from './translation-shared';
import { useTranslations as useBaseTranslations } from 'next-intl';

export type { TranslationFn, TranslationValues } from './translation-shared';
export { dataTranslations } from './data-translations';

/** Client-side translation hook — wraps next-intl's useTranslations with safe fallback.
 *
 * Uses a two-component pattern to satisfy rules-of-hooks:
 * `useAdminTranslations` always calls the hook unconditionally.
 * If the context is missing, wrap the component in `<AdminTranslationsGuard>`.
 *
 * For components that may render outside the dashboard layout,
 * use `useBlankTranslations()` instead.
 */
export function useAdminTranslations(
  namespace: string = 'General'
): TranslationFn {
  const t = useBaseTranslations(namespace);
  // Stable identity: `__` lands in useMemo/useCallback/useEffect dependency
  // lists all over the dashboard. A fresh function every render would
  // silently re-run every one of those on every render.
  return useMemo(
    () => wrapWithFallback(createTranslationFunction(t), namespace),
    [t, namespace]
  );
}

/**
 * Translation hook for public and shared client components: the public
 * `General` catalogue, with the same fallback as useAdminTranslations.
 * The name predates the catalogue lookup and stays for compatibility.
 */
export function useBlankTranslations(): TranslationFn {
  return usePublicTranslator() ?? blankTranslator;
}

/** Alias */
export const useTranslations = useAdminTranslations;
