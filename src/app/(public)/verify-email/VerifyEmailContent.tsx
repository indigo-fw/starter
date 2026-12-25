'use client';

import { useEffect, useState } from 'react';

import { LogOut, Mail } from 'lucide-react';

import { VerificationResend } from '@/components/public/VerificationResend';
import { slots, withElements } from '@/core/lib/i18n/elements';
import { signOut } from '@/lib/auth-client';
import { EMAIL_GRACE_PERIOD_MS } from '@/lib/email-verification';
import { useBlankTranslations } from '@/lib/translations';

interface VerifyEmailContentProps {
  email: string;
  createdAt: string;
}

function GracePeriod({ createdAt }: { createdAt: string }) {
  const __ = useBlankTranslations();
  const expires = new Date(createdAt).getTime() + EMAIL_GRACE_PERIOD_MS;
  const [minutes, setMinutes] = useState<number>();
  useEffect(() => {
    if (!Number.isFinite(expires)) return;
    let timer: ReturnType<typeof setTimeout>;
    function tick() {
      const remaining = expires - Date.now();
      setMinutes(Math.max(0, Math.ceil(remaining / 60000)));
      if (remaining > 0) timer = setTimeout(tick, remaining % 60000 || 60000);
    }
    tick();
    return () => clearTimeout(timer);
  }, [expires]);
  if (minutes === undefined) return null;
  if (!minutes)
    return (
      <p className="text-warning-700 rounded-xl border border-warning-500/30 bg-warning-500/10 p-4 text-sm dark:text-warning-400">
        {__(
          'Your grace period has expired. Please verify your email to continue using your account.'
        )}
      </p>
    );
  return (
    <p className="text-sm text-(--text-secondary)">
      {withElements(__('Your grace period expires in {time}.', slots('time')), {
        time: (
          <span className="font-semibold text-(--text-primary) tabular-nums">
            {__('{hours} h {minutes} min', {
              hours: Math.floor(minutes / 60),
              minutes: minutes % 60,
            })}
          </span>
        ),
      })}
    </p>
  );
}

export function VerifyEmailContent({
  email,
  createdAt,
}: VerifyEmailContentProps) {
  const __ = useBlankTranslations();
  return (
    <section
      data-verification-page=""
      className="space-y-5 rounded-3xl border border-(--border-primary) bg-(--surface-secondary) px-4 py-7 text-center sm:px-7"
    >
      <div className="mx-auto flex size-16 items-center justify-center rounded-full bg-brand-500/10 text-brand-500">
        <Mail aria-hidden size={32} />
      </div>
      <h1 className="text-2xl font-bold tracking-tight">
        {__('Verify your email')}
      </h1>
      <div className="space-y-2">
        <p className="font-semibold wrap-anywhere">
          <bdi>{email}</bdi>
        </p>
        <p className="text-sm text-(--text-secondary)">
          {__(
            'Please check your inbox and click the link to verify your account.'
          )}
        </p>
      </div>
      <GracePeriod key={createdAt} createdAt={createdAt} />
      <VerificationResend email={email} />
      <p className="text-sm text-(--text-secondary)">
        {__(
          "Didn't receive the email? Check your spam folder or try resending."
        )}
      </p>
      <button
        type="button"
        onClick={() =>
          signOut({
            fetchOptions: {
              onSuccess: () => {
                window.location.href = '/';
              },
            },
          })
        }
        className="inline-flex min-h-11 items-center gap-2 rounded-full px-2 text-sm text-(--text-secondary) hover:text-(--text-primary) focus-visible:outline-2"
      >
        <LogOut aria-hidden size={16} className="shrink-0" />
        {__('Sign out and use a different email')}
      </button>
    </section>
  );
}
