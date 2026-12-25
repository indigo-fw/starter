import { type ReactNode, useId } from 'react';

import { ChevronDown } from 'lucide-react';

import { cn } from '@/lib/utils';

export interface FaqItem {
  question: string;
  answer: ReactNode;
}

interface FaqSectionProps {
  title?: string;
  /** Replaces the plain colour and weight of the title. */
  titleClassName?: string;
  subtitle?: string;
  items: FaqItem[];
  className?: string;
}

export function FaqSection({
  title,
  titleClassName,
  subtitle,
  items,
  className,
}: FaqSectionProps) {
  const group = useId();

  return (
    <section className={cn('py-20', className)}>
      <div className="app-container max-w-3xl">
        {(title || subtitle) && (
          <div className="mb-14 text-center">
            {title && (
              <h2
                className={cn(
                  'text-3xl',
                  titleClassName ?? 'font-bold text-(--text-primary)'
                )}
              >
                {title}
              </h2>
            )}
            {subtitle && (
              <p className="mt-3 text-base text-(--text-secondary)">
                {subtitle}
              </p>
            )}
          </div>
        )}

        <div className="space-y-3">
          {items.map((item, index) => (
            <details
              key={index}
              name={group}
              className="group rounded-xl border border-(--border-primary)"
            >
              <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-4 rounded-xl px-5 py-4 text-left font-medium text-(--text-primary) hover:bg-(--surface-secondary) focus-visible:outline-2 focus-visible:outline-offset-2 motion-safe:transition-colors [&::-webkit-details-marker]:hidden">
                {item.question}
                <ChevronDown
                  size={18}
                  aria-hidden
                  className="shrink-0 text-(--text-tertiary) group-open:rotate-180 motion-safe:transition-transform"
                />
              </summary>
              <div className="px-5 pb-4 text-sm leading-relaxed text-(--text-secondary)">
                {item.answer}
              </div>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
