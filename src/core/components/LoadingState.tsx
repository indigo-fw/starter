import type { ReactNode } from 'react';

import { LoaderCircle } from 'lucide-react';

/** Fills a whole screen or panel that has nothing to show yet. */
export function LoadingState({ children }: { children: ReactNode }) {
  return (
    <p
      role="status"
      className="flex min-h-40 w-full items-center justify-center gap-3 px-4 py-10 text-center text-sm text-(--text-secondary)"
    >
      <LoaderCircle
        size={20}
        aria-hidden="true"
        className="shrink-0 text-brand-500 motion-safe:animate-spin"
      />
      {children}
    </p>
  );
}
