import { readFile } from 'fs/promises';
import { headers } from 'next/headers';
import { join } from 'path';
import 'server-only';

import { IS_MULTILINGUAL } from '@/lib/constants';

interface LanguageSuggestion {
  suggestedLocale: string;
  messageInCurrentLang: string;
  messageInSuggestedLang: string;
}

// Translation key used in PO files: "This page is available in {language}"
const SUGGESTION_KEY = 'This page is available in {language}';

/** Return the first supported preference at the highest nonzero quality.
 * A match for the current page is a reason to stop, not to try another language.
 */
export function preferredLanguage(header: string, locales: readonly string[]) {
  let best: string | undefined;
  let quality = 0;
  for (const item of header.split(',')) {
    const match =
      /^([a-z]{2,3})(?:-[a-z0-9]{1,8})*(?:\s*;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(
        item.trim()
      );
    if (!match) continue;
    const code = match[1].toLowerCase();
    const weight = Number(match[2] ?? 1);
    if (weight > quality && locales.includes(code)) {
      quality = weight;
      best = code;
    }
  }
  return best;
}

/** Load both messages only if the visitor's best supported language differs. */
export async function getLanguageSuggestion(
  currentLocale: string,
  locales: readonly string[],
  localeLabels: Record<string, string>
): Promise<LanguageSuggestion | null> {
  if (!IS_MULTILINGUAL) return null;

  // Read Accept-Language header
  const h = await headers();
  const acceptLang = h.get('accept-language');
  if (!acceptLang) return null;

  const suggestedLocale = preferredLanguage(acceptLang, locales);
  if (!suggestedLocale || suggestedLocale === currentLocale) return null;

  const suggestedLabel = localeLabels[suggestedLocale] ?? suggestedLocale;

  const [messageInCurrentLang, messageInSuggestedLang] = await Promise.all([
    loadSuggestionMessage(currentLocale, suggestedLabel),
    loadSuggestionMessage(suggestedLocale, suggestedLabel),
  ]);
  return {
    suggestedLocale,
    messageInCurrentLang,
    messageInSuggestedLang,
  };
}

/**
 * Load the suggestion message from a locale's translation file.
 * Falls back to English pattern if not found.
 */
async function loadSuggestionMessage(
  locale: string,
  languageLabel: string
): Promise<string> {
  try {
    const filePath = join(process.cwd(), 'locales', 'build', `${locale}.json`);
    const content = await readFile(filePath, 'utf-8');
    const messages = JSON.parse(content) as Record<
      string,
      Record<string, string>
    >;
    const key = SUGGESTION_KEY.replace(/\./g, '@@@');
    const translated = messages?.General?.[key];
    if (translated) {
      return translated.replace('{language}', languageLabel);
    }
  } catch {
    /* file not found */
  }

  // Fallback: use the raw English key
  return SUGGESTION_KEY.replace('{language}', languageLabel);
}
