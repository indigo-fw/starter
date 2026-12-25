'use client';
import { useState } from 'react';

import { useHydrated } from '@/core/hooks/useHydrated';
import { isSafeRedirect } from '@/core/lib/mcp/redirect-uri';
import { useBlankTranslations } from '@/lib/translations';

/** Sends the answer and returns to the application. */
export function AgentConsentForm({
  code,
  state,
}: {
  code: string;
  state: string | null;
}) {
  const __ = useBlankTranslations();
  const hydrated = useHydrated();
  const [status, setStatus] = useState<'open' | 'sending' | 'done' | 'failed'>(
    'open'
  );
  const locked = !hydrated || status === 'sending' || status === 'done';

  async function answer(accept: boolean) {
    setStatus('sending');
    try {
      const response = await fetch('/api/auth/oauth2/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accept, consent_code: code }),
      });
      const result: unknown = response.ok ? await response.json() : null;
      const target =
        result && typeof result === 'object' && 'redirectURI' in result
          ? String(result.redirectURI)
          : '';
      if (!isSafeRedirect(target.split(/[?#]/, 1)[0]))
        throw new Error('Unexpected address');
      const url = new URL(target);
      // A refusal comes back without the state by which the application knows its request.
      if (!accept && state) url.searchParams.set('state', state);
      setStatus('done');
      window.location.assign(url);
    } catch {
      setStatus('failed');
    }
  }

  return (
    <div>
      {status === 'failed' && (
        <p role="alert" className="mb-3 text-sm text-danger-500">
          {__('This request has expired. Start again in your application.')}
        </p>
      )}
      {status === 'done' && (
        <p role="status" className="mb-3 text-sm">
          {__('Done. You can close this page and return to your application.')}
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <button
          type="button"
          className="auth-submit min-h-11"
          disabled={locked}
          onClick={() => void answer(true)}
        >
          {__('Allow access')}
        </button>
        <button
          type="button"
          className="btn btn-secondary min-h-11 justify-center"
          disabled={locked}
          onClick={() => void answer(false)}
        >
          {__('Do not allow')}
        </button>
      </div>
    </div>
  );
}
