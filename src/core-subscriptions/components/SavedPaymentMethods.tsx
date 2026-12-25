'use client';
import { useEffect, useRef, useState } from 'react';

import { useMutation } from '@tanstack/react-query';

import type { MaskedCards } from '@/core-payments/lib/masked-cards';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

type Scope = { account: string; providerId: string };
export function SavedPaymentMethods(props: Scope) {
  return <CardList key={props.account + ':' + props.providerId} {...props} />;
}
function CardList({ account, providerId }: Scope) {
  const __ = useBlankTranslations();
  const { client } = trpc.useUtils();
  const [view, setView] = useState<MaskedCards | 'loading' | 'failed' | null>(
    null
  );
  const request = useRef(0);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const open = view !== null;
  useEffect(() => {
    if (!open) return;
    function clear() {
      request.current++;
      setView(null);
    }
    function visibility() {
      if (document.hidden) clear();
    }
    const timeout = window.setTimeout(clear, 60000);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', clear);
    visibility();
    return () => {
      window.clearTimeout(timeout);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', clear);
    };
  }, [open]);

  // Deliver auth errors to the site's MFA handler. Only a sequence number and
  // a void result reach the mutation cache, never a list of cards.
  const read = useMutation({
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    mutationFn: async (id: number) => {
      const current = () =>
        active.current && request.current === id && !document.hidden;
      if (!current()) return;
      try {
        const result = await client.billing.listSavedCards.mutate({
          account,
          providerId,
        });
        if (current()) setView(result);
      } catch (error) {
        if (!current()) return;
        setView('failed');
        throw error;
      }
    },
  });
  function toggle() {
    const id = ++request.current;
    read.reset();
    if (open) {
      setView(null);
      return;
    }
    setView('loading');
    read.mutate(id);
  }

  return (
    <section className="space-y-3 text-sm">
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        aria-expanded={open}
        onClick={toggle}
      >
        {open ? __('Hide saved cards') : __('Show saved cards')}
      </button>
      {view === 'loading' && <p role="status">{__('Checking saved cards…')}</p>}
      {view === 'failed' && (
        <p role="alert">
          {__('Could not load saved cards. Verify your account and try again.')}
        </p>
      )}
      {view && typeof view === 'object' && (
        <div className="space-y-2" aria-live="polite">
          <p>
            {__(
              'Only cards approved for display appear here. Use Manage Billing to review or change your payment methods.'
            )}
          </p>
          {view.cards.length === 0 ? (
            <p>{__('No cards available to display.')}</p>
          ) : (
            <ul className="divide-y divide-(--border-primary)">
              {view.cards.map((card, index) => (
                <li
                  className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2"
                  key={index}
                >
                  <strong>
                    {card.brand ?? __('Card')}{' '}
                    <bdi dir="ltr">•••• {card.last4}</bdi>
                  </strong>
                  <span>
                    {__('Expires')}{' '}
                    <bdi dir="ltr">
                      {String(card.expiryMonth).padStart(2, '0')}/
                      {card.expiryYear}
                    </bdi>
                  </span>
                  {card.invoiceDefault && (
                    <span className="rounded bg-(--surface-secondary) px-2 py-1 text-xs">
                      {__('Invoice default')}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {view.cards.some((card) => card.invoiceDefault) && (
            <p>{__('Your subscription may use a different payment method.')}</p>
          )}
          {view.hasMore && (
            <p>{__('More cards may be available in Manage Billing.')}</p>
          )}
        </div>
      )}
    </section>
  );
}
