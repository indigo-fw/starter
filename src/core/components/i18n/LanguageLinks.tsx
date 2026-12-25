'use client';

import { useSwitchLocale } from './useSwitchLocale';
import { Globe } from 'lucide-react';

import { useHydrated } from '@/core/hooks/useHydrated';
import { useLocale } from '@/core/hooks/useLocale';
import { IS_MULTILINGUAL, LOCALES, LOCALE_LABELS } from '@/lib/constants';
import { useBlankTranslations } from '@/lib/translations';

/** All languages in one row, for a sidebar or a footer. */
export function LanguageLinks({ className }: { className?: string }) {
  return IS_MULTILINGUAL ? <Row className={className} /> : null;
}

function Row({ className }: { className?: string }) {
  const __ = useBlankTranslations();
  const current = useLocale();
  const hydrated = useHydrated();
  const switchLocale = useSwitchLocale();
  return (
    <div
      role="group"
      aria-label={__('Language')}
      className={
        'flex flex-wrap items-center justify-center gap-1.5 ' +
        (className ?? '')
      }
    >
      <Globe size={14} aria-hidden className="shrink-0 text-(--text-muted)" />
      {LOCALES.map((locale) => (
        <button
          key={locale}
          type="button"
          lang={locale}
          disabled={!hydrated}
          title={LOCALE_LABELS[locale]}
          aria-label={LOCALE_LABELS[locale]}
          aria-current={locale === current ? 'true' : undefined}
          onClick={() => switchLocale(locale)}
          className="cursor-pointer rounded px-1.5 py-0.5 text-xs font-medium text-(--text-muted) uppercase transition-colors hover:text-(--text-primary) aria-[current]:bg-brand-500/20 aria-[current]:text-brand-300"
        >
          {locale}
        </button>
      ))}
    </div>
  );
}
