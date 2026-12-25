'use client';

import { useEffect, useState } from 'react';

import { languageDestination, usePageLanguages } from './PageLanguages';
import { X } from 'lucide-react';

import { useLocale } from '@/core/hooks/useLocale';
import { rememberLocaleChoice } from '@/core/lib/i18n/locale-preference';
import { LOCALES } from '@/lib/constants';
import { useBlankTranslations } from '@/lib/translations';

const STORAGE_KEY = 'lang-suggestion-dismissed';

/** Flag emoji for locale codes */
export const LOCALE_FLAGS: Record<string, string> = {
  en: '🇬🇧',
  es: '🇪🇸',
  de: '🇩🇪',
  fr: '🇫🇷',
  it: '🇮🇹',
  pt: '🇵🇹',
  nl: '🇳🇱',
  pl: '🇵🇱',
  cs: '🇨🇿',
  sk: '🇸🇰',
  da: '🇩🇰',
  sv: '🇸🇪',
  fi: '🇫🇮',
  no: '🇳🇴',
  nb: '🇳🇴',
  hu: '🇭🇺',
  ro: '🇷🇴',
  bg: '🇧🇬',
  el: '🇬🇷',
  tr: '🇹🇷',
  ja: '🇯🇵',
  ko: '🇰🇷',
  zh: '🇨🇳',
  ar: '🇸🇦',
  ru: '🇷🇺',
  uk: '🇺🇦',
};

interface Props {
  /** Locale code to suggest (e.g., 'de') — determined by the server */
  suggestedLocale: string;
  /** Message in the current page language: "This page is available in Deutsch" */
  messageInCurrentLang: string;
  /** Message in the suggested language: "Diese Seite ist auf Deutsch verfügbar" */
  messageInSuggestedLang: string;
  /** Default locale for path calculation */
  defaultLocale: string;
}

/**
 * Non-blocking language suggestion banner.
 *
 * The server detects browser language from Accept-Language header,
 * loads both locale's translation files, and renders both messages.
 * This client component handles dismiss (localStorage) and switch (full reload).
 */
export function LanguageSuggestionBanner({
  suggestedLocale,
  messageInCurrentLang,
  messageInSuggestedLang,
}: Props) {
  const __ = useBlankTranslations();
  const currentLocale = useLocale();
  const page = usePageLanguages();
  const [visible, setVisible] = useState(false);
  const target = LOCALES.find((locale) => locale === suggestedLocale);
  useEffect(() => {
    try {
      if (localStorage.getItem(STORAGE_KEY)) return;
    } catch {
      return;
    }
    const timer = setTimeout(() => setVisible(true), 3000);
    return () => clearTimeout(timer);
  }, []);
  function dismiss() {
    setVisible(false);
    try {
      localStorage.setItem(STORAGE_KEY, '1');
    } catch {
      /* Storage is optional. */
    }
  }
  if (
    !visible ||
    !target ||
    target === currentLocale ||
    (page && !page.siblings.some((item) => item.lang === target))
  )
    return null;

  const flag = LOCALE_FLAGS[suggestedLocale] ?? '🌐';

  return (
    <div className="lang-suggestion-banner flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-(--border-primary) bg-(--surface-secondary) px-4 py-2 text-sm">
      <span aria-hidden="true" className="text-base leading-none">
        {flag}
      </span>
      <span className="hidden text-(--text-secondary) sm:inline">
        {messageInCurrentLang}
      </span>
      <span aria-hidden="true" className="hidden text-(--text-muted) sm:inline">
        ·
      </span>
      <button
        type="button"
        lang={target}
        onClick={() => {
          dismiss();
          rememberLocaleChoice(target);
          window.location.assign(
            languageDestination(window.location, target, page)
          );
        }}
        className="min-h-10 min-w-0 flex-1 font-medium wrap-anywhere text-brand-600 transition-colors hover:underline sm:flex-none dark:text-brand-400"
      >
        {messageInSuggestedLang}
      </button>
      <button
        type="button"
        onClick={dismiss}
        className="grid size-10 shrink-0 place-items-center rounded p-0.5 text-(--text-muted) transition-colors hover:text-(--text-secondary)"
        aria-label={__('Dismiss')}
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
