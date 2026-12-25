'use client';

import { useState } from 'react';

import { VerificationResend } from './VerificationResend';
import { Mail, X } from 'lucide-react';

import { useHydrated } from '@/core/hooks/useHydrated';
import { displayEmail } from '@/core/lib/auth/display-email';
import {
  getLocalStorageItem,
  setLocalStorageItem,
} from '@/core/lib/storage/local-storage';
import { useSession } from '@/lib/auth-client';
import { useBlankTranslations } from '@/lib/translations';

export function EmailVerificationBanner() {
  const { data: session, isPending, error } = useSession();
  const hydrated = useHydrated();
  const email = displayEmail(session?.user);
  if (
    !hydrated ||
    isPending ||
    error ||
    !session?.user.id ||
    !email ||
    session.user.emailVerified !== false
  )
    return null;
  return <Notice key={session.user.id} id={session.user.id} email={email} />;
}
function Notice({ id, email }: { id: string; email: string }) {
  const __ = useBlankTranslations();
  const storageKey = 'emailVerifyDismissedUntil:' + id;
  const [hidden, setHidden] = useState(
    () => Number(getLocalStorageItem(storageKey)) > Date.now()
  );
  if (hidden) return null;
  function dismiss() {
    setLocalStorageItem(storageKey, String(Date.now() + 24 * 60 * 60 * 1000));
    setHidden(true);
  }
  return (
    <aside className="relative mb-6 flex items-start gap-3 rounded-2xl border border-warning-500/30 bg-warning-500/5 p-4 pr-12">
      <Mail
        aria-hidden
        size={21}
        className="mt-0.5 shrink-0 text-warning-500"
      />
      <div className="min-w-0">
        <p className="font-semibold">{__('Verify your email')}</p>
        <p className="mt-1 text-sm text-(--text-secondary)">
          {__(
            'Check your inbox and click the verification link to fully activate your account.'
          )}
        </p>
        <VerificationResend email={email} compact />
      </div>
      <button
        type="button"
        onClick={dismiss}
        className="absolute top-1 right-1 inline-flex size-11 items-center justify-center rounded-full text-(--text-secondary) hover:text-(--text-primary) focus-visible:outline-2"
        aria-label={__('Dismiss')}
      >
        <X aria-hidden size={18} />
      </button>
    </aside>
  );
}
