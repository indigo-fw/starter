'use client';

import type { ReactNode } from 'react';

import { Loader2 } from 'lucide-react';

import { useAdminTranslations } from '@/core/lib/i18n/translations';

interface CmsFormShellProps {
  toolbar: ReactNode;
  children: ReactNode;
}

export default function CmsFormShell({ toolbar, children }: CmsFormShellProps) {
  return (
    <>
      <header className="dash-header">
        <div className="dash-toolbar">{toolbar}</div>
      </header>

      <main className="dash-main">
        <div className="dash-inner">{children}</div>
      </main>
    </>
  );
}

/** Never offer a blank edit form after a failed session or record read. */
export function CmsFormLoading({
  retry,
  limited = false,
}: {
  retry?: () => void;
  limited?: boolean;
}) {
  const __ = useAdminTranslations();
  return (
    <main className="flex flex-col items-center justify-center gap-3 py-20">
      {retry ? (
        <>
          <p role="alert">
            {limited
              ? __('Too many requests. Wait a minute before trying again.')
              : __('Something went wrong. Please try again.')}
          </p>
          <button type="button" className="btn btn-primary" onClick={retry}>
            {__('Retry')}
          </button>
        </>
      ) : (
        <Loader2
          aria-label={__('Loading...')}
          className="h-6 w-6 animate-spin text-(--text-muted)"
        />
      )}
    </main>
  );
}
