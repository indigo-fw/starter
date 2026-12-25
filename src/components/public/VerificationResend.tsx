'use client';

import { useEffect, useRef, useState } from 'react';

import { ExternalLink } from 'lucide-react';

import { authClient } from '@/lib/auth-client';
import { useBlankTranslations } from '@/lib/translations';
import { cn } from '@/lib/utils';

type Outcome = 'idle' | 'pending' | 'accepted' | 'limited' | 'failed';
type Props = { email: string; compact?: boolean };

// Fixed destinations only. Never send the account address or a verification token to webmail.
const inboxes = [
  ['Gmail', 'https://mail.google.com/mail/', ['gmail.com', 'googlemail.com']],
  [
    'Outlook',
    'https://outlook.live.com/mail/',
    ['outlook.com', 'hotmail.com', 'hotmail.co.uk', 'live.com', 'msn.com'],
  ],
  [
    'Yahoo',
    'https://mail.yahoo.com/',
    ['yahoo.com', 'yahoo.co.uk', 'yahoo.ca', 'yahoo.de', 'yahoo.fr'],
  ],
  [
    'iCloud',
    'https://www.icloud.com/mail/',
    ['icloud.com', 'me.com', 'mac.com'],
  ],
  [
    'Proton Mail',
    'https://mail.proton.me/',
    ['proton.me', 'protonmail.com', 'pm.me'],
  ],
  ['AOL', 'https://mail.aol.com/', ['aol.com']],
  ['Zoho', 'https://mail.zoho.com/', ['zoho.com']],
  ['Yandex', 'https://mail.yandex.com/', ['yandex.com', 'yandex.ru']],
  ['Mail.ru', 'https://e.mail.ru/', ['mail.ru']],
  ['GMX', 'https://www.gmx.com/', ['gmx.com']],
  ['GMX', 'https://www.gmx.de/', ['gmx.de']],
  ['WEB.DE', 'https://web.de/', ['web.de']],
  ['Fastmail', 'https://www.fastmail.com/', ['fastmail.com']],
  ['Tuta', 'https://mail.tuta.io/', ['tutanota.com', 'tuta.io']],
  ['Mailbox.org', 'https://login.mailbox.org/', ['mailbox.org']],
  ['Seznam', 'https://email.seznam.cz/', ['seznam.cz', 'email.cz']],
  ['Centrum', 'https://email.centrum.cz/', ['centrum.cz']],
  ['Centrum', 'https://mail.centrum.sk/', ['centrum.sk']],
  ['Atlas', 'https://email.atlas.sk/', ['atlas.sk']],
  ['Azet', 'https://email.azet.sk/', ['azet.sk']],
  ['Interia', 'https://poczta.interia.pl/', ['interia.pl']],
  ['Wirtualna Polska', 'https://poczta.wp.pl/', ['wp.pl']],
] satisfies [string, string, string[]][];

function verificationInbox(email: string) {
  const domain = /^[^@\s]+@([a-z0-9.-]+)$/i.exec(email)?.[1]?.toLowerCase();
  return domain
    ? inboxes.find(([, , domains]) => domains.includes(domain))
    : undefined;
}

export function VerificationResend(props: Props) {
  return <ResendAction key={props.email} {...props} />;
}

function ResendAction({ email, compact = false }: Props) {
  const __ = useBlankTranslations();
  const [outcome, setOutcome] = useState<Outcome>('idle');
  const [seconds, setSeconds] = useState(0);
  const pending = useRef(false);
  const next = useRef(0);
  const inbox = verificationInbox(email);

  useEffect(() => {
    if (!seconds) return;
    const timer = setInterval(() => {
      const left = Math.max(0, Math.ceil((next.current - Date.now()) / 1000));
      setSeconds(left);
      if (!left && outcome === 'limited') setOutcome('idle');
    }, 1000);
    return () => clearInterval(timer);
  }, [seconds, outcome]);

  async function resend() {
    if (!email || pending.current || next.current > Date.now()) return;
    pending.current = true;
    setOutcome('pending');
    try {
      const response = await authClient.sendVerificationEmail({ email });
      // Better Auth also returns request failures as resolved responses.
      if (response.error?.status === 429) setOutcome('limited');
      else if (!response.error && response.data?.status === true)
        setOutcome('accepted');
      else {
        setOutcome('failed');
        return;
      }
      next.current = Date.now() + 60000;
      setSeconds(60);
    } catch {
      setOutcome('failed');
    } finally {
      pending.current = false;
    }
  }
  return (
    <div
      data-verification-resend=""
      className={cn('space-y-2 text-sm', compact && 'mt-2')}
    >
      {outcome === 'accepted' && (
        <p
          role="status"
          className="dark:text-success-400 font-medium text-success-700"
        >
          {__('Verification email sent!')}
        </p>
      )}
      {(outcome === 'limited' || outcome === 'failed') && (
        <p role="alert" className="dark:text-danger-400 text-danger-600">
          {outcome === 'limited'
            ? __('Too many requests. Wait a minute before trying again.')
            : __('Something went wrong. Please try again.')}
        </p>
      )}
      <div
        className={cn(
          'flex flex-wrap items-center gap-x-3 gap-y-1',
          !compact && 'justify-center'
        )}
      >
        {inbox && (
          <a
            href={inbox[1]}
            target="_blank"
            rel="noopener noreferrer"
            referrerPolicy="no-referrer"
            className="inline-flex min-h-11 max-w-full items-center gap-1 rounded-lg px-1 text-center font-semibold wrap-anywhere underline underline-offset-4 focus-visible:outline-2"
          >
            {__('Open {name}', { name: inbox[0] })}
            <ExternalLink size={15} aria-hidden className="shrink-0" />
          </a>
        )}
        <button
          type="button"
          className={cn(
            'inline-flex min-h-11 max-w-full items-center justify-center rounded-full px-4 py-2 text-center font-semibold focus-visible:outline-2 disabled:opacity-70',
            compact
              ? 'border border-current text-brand-700 hover:underline dark:text-brand-300'
              : 'btn btn-primary'
          )}
          onClick={resend}
          disabled={!email || outcome === 'pending' || seconds > 0}
        >
          {outcome === 'pending'
            ? __('Sending...')
            : seconds
              ? compact
                ? __('Resend verification email ({seconds} s)', { seconds })
                : __('Resend email ({seconds} s)', { seconds })
              : __('Resend verification email')}
        </button>
      </div>
    </div>
  );
}
