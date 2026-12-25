'use client';

import './pricing.css';

import { useBlankTranslations } from '@/core/lib/i18n/translations';

interface FaqItem {
  question: string;
  answer: string;
}

interface FaqAccordionProps {
  faqs: FaqItem[];
}

/** Questions and answers are looked up in the public catalogue at render. */
export function FaqAccordion({ faqs }: FaqAccordionProps) {
  const __ = useBlankTranslations();
  return (
    <div className="mx-auto max-w-3xl divide-y divide-(--border-primary)">
      {faqs.map((faq) => (
        <details key={faq.question} className="faq-item group py-4">
          <summary className="flex cursor-pointer items-center justify-between text-left font-medium">
            {__(faq.question)}
            <svg
              className="h-5 w-5 shrink-0 text-(--text-secondary) transition-transform group-open:rotate-180"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M19 9l-7 7-7-7"
              />
            </svg>
          </summary>
          <p className="mt-3 text-sm leading-relaxed text-(--text-secondary)">
            {__(faq.answer)}
          </p>
        </details>
      ))}
    </div>
  );
}
