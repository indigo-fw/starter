/**
 * Dependency-free translation helpers: the English fallback translator and the
 * `dataTranslations` extraction marker. Nothing here imports React or
 * next-intl at runtime, so configuration modules that billing, jobs and
 * scripts also load (plan catalogues, FAQ lists) can mark their display text
 * without pulling client hooks into those code paths.
 */
import {
  type TranslationFn,
  type TranslationValues,
  fillFallback,
} from './translation-shared';

// Not a pure identity: values are still substituted, otherwise
// __('Page {page} of {totalPages}', { page, totalPages }) renders its braces.
export const blankTranslator: TranslationFn = Object.assign(
  (key: string, values?: TranslationValues) => fillFallback(key, values),
  {
    _n: (
      singular: string,
      plural: string,
      count: number,
      values?: TranslationValues
    ) => fillFallback(count === 1 ? singular : plural, { count, ...values }),
    _x: (key: string, _context: string, values?: TranslationValues) =>
      fillFallback(key, values),
  }
);

/**
 * Module-scope extraction marker for translatable data constants.
 * Returns the key as-is at runtime (identity function).
 *
 * WHY: The PO extractor can only pick up __('literal') calls.
 * When a string is defined in a module-scope constant and later passed
 * as a variable, as in __(item.label), the extractor can't trace it back.
 * Wrapping with dataTranslations registers the key for extraction.
 *
 * USAGE (two steps, both required):
 *   // 1. At definition: register keys for PO extraction
 *   const _d = dataTranslations('General');
 *   const ITEMS = [{ label: _d('Occupation') }];
 *
 *   // 2. At render: actually translate at runtime
 *   {__(item.label)}
 *
 * Step 1 ensures the key lands in the PO file.
 * Step 2 performs the real translation lookup.
 */
export const dataTranslations = (_namespace: string): TranslationFn =>
  blankTranslator;

/**
 * Values for data text with placeholders ("{tokens} tokens per month"),
 * numbers formatted for the page locale ("1.000" in German, "1,000" in
 * English). Pass the result as the translation values at render.
 */
export function localizeValues(
  values: Record<string, string | number> | undefined,
  locale: string | undefined
): Record<string, string> | undefined {
  if (!values) return undefined;
  const number = new Intl.NumberFormat(locale);
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      typeof value === 'number' ? number.format(value) : value,
    ])
  );
}
