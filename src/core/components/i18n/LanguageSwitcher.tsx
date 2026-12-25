'use client';

import { useRef, useState } from 'react';

import { useSwitchLocale } from './useSwitchLocale';
import { Globe } from 'lucide-react';

import { useCloseOnClickOutside } from '@/core/hooks/useCloseOnClickOutside';
import { useHydrated } from '@/core/hooks/useHydrated';
import { useLocale } from '@/core/hooks/useLocale';
import { IS_MULTILINGUAL, LOCALES, LOCALE_LABELS } from '@/lib/constants';
import type { Locale } from '@/lib/constants';
import { useBlankTranslations } from '@/lib/translations';

/** Only render when there are multiple locales configured */
export function LanguageSwitcher() {
  if (!IS_MULTILINGUAL) return null;

  return <LanguageSwitcherInner />;
}

function LanguageSwitcherInner() {
  const __ = useBlankTranslations();
  const currentLocale = useLocale();
  const hydrated = useHydrated();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const switchTo = useSwitchLocale();
  const toggle = useRef<HTMLButtonElement>(null);
  function switchLocale(locale: Locale) {
    setOpen(false);
    switchTo(locale);
  }

  useCloseOnClickOutside(ref, () => setOpen(false), { enabled: open });

  return (
    <div
      ref={ref}
      className="relative"
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          event.preventDefault();
          setOpen(false);
          toggle.current?.focus();
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        type="button"
        ref={toggle}
        disabled={!hydrated}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="icon-btn"
        title={__('Language')}
        aria-label={__('Language') + ', ' + LOCALE_LABELS[currentLocale]}
      >
        <Globe className="h-4 w-4" />
      </button>

      {open && (
        <div className="absolute top-full right-0 z-50 mt-2 max-h-[min(70dvh,28rem)] min-w-[140px] overflow-y-auto overscroll-contain rounded-md border border-(--border-primary) bg-(--surface-primary) py-1 shadow-lg">
          {LOCALES.map((locale) => (
            <button
              type="button"
              lang={locale}
              aria-current={locale === currentLocale ? 'true' : undefined}
              key={locale}
              onClick={() => switchLocale(locale)}
              className={`block min-h-10 w-full px-3 py-1.5 text-left text-sm transition-colors hover:bg-(--surface-secondary) ${
                locale === currentLocale
                  ? 'font-medium text-(--text-primary)'
                  : 'text-(--text-muted)'
              }`}
            >
              {LOCALE_LABELS[locale]}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
