'use client';

import { useState } from 'react';

import { CreditCard, Trash2 } from 'lucide-react';

import { savedCardName } from '@/core-payments/components/CardPaymentForm';
import { ConfirmDialog } from '@/core/components/overlays/ConfirmDialog';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

/** Cards of earlier payments on our own card page. Nothing is shown before the first one. */
export function SavedCards({ renews }: { renews: boolean }) {
  const __ = useBlankTranslations();
  const cards = trpc.billing.card.saved.useQuery(undefined, {
    staleTime: 0,
    retry: false,
  });
  const reload = { retry: false, onSettled: () => cards.refetch() };
  const setDefault = trpc.billing.card.setDefault.useMutation(reload);
  const remove = trpc.billing.card.remove.useMutation(reload);
  const [asked, ask] = useState<string>();
  const list = cards.data ?? [];
  const chosen = list.find((card) => card.id === asked);
  const busy = setDefault.isPending || remove.isPending || cards.isFetching;
  if (!list.length) return null;
  return (
    <section
      aria-label={__('Saved Cards')}
      className="account-card my-6 rounded-lg border border-(--border-primary) p-6"
    >
      <h2 className="mb-3 font-semibold">{__('Saved Cards')}</h2>
      <ul className="space-y-2">
        {list.map((card) => (
          <li
            key={card.id}
            className="flex min-h-12 flex-wrap items-center gap-3 rounded-lg border border-(--border-primary) px-4 py-2"
          >
            <CreditCard size={18} aria-hidden />
            <span>{savedCardName(card)}</span>
            {card.isDefault ? (
              <span className="rounded-full bg-brand-500/20 px-2 py-0.5 text-xs font-medium">
                {__('Default')}
              </span>
            ) : (
              <button
                type="button"
                disabled={busy}
                className="text-sm underline disabled:opacity-50"
                onClick={() => setDefault.mutate({ id: card.id })}
              >
                {__('Set as default')}
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              aria-label={__('Remove card {card}', {
                card: savedCardName(card),
              })}
              className="ms-auto inline-flex size-9 items-center justify-center rounded text-danger-500 focus-visible:outline-2 disabled:opacity-50"
              onClick={() => ask(card.id)}
            >
              <Trash2 size={18} aria-hidden />
            </button>
          </li>
        ))}
      </ul>
      {renews && !list.some((card) => card.isDefault) && (
        <p role="status" className="mt-3 text-sm text-(--text-secondary)">
          {__(
            'Your membership still uses the card you saved earlier. Set a card as default to use it for renewals.'
          )}
        </p>
      )}
      {(setDefault.error || remove.error) && (
        <p role="alert" className="mt-3 text-sm text-danger-500">
          {__('The card could not be changed. Try again.')}
        </p>
      )}
      <ConfirmDialog
        open={!!chosen}
        title={__('Remove this card?')}
        message={
          renews && list.length === 1 && chosen?.isDefault
            ? __(
                'Subscription renewals are charged to it, so a renewal would fail until you add another card.'
              )
            : __('You can add it again with your next payment.')
        }
        confirmLabel={__('Remove')}
        cancelLabel={__('Cancel')}
        variant="danger"
        onCancel={() => ask(undefined)}
        onConfirm={() => {
          if (chosen) remove.mutate({ id: chosen.id });
          ask(undefined);
        }}
      />
    </section>
  );
}
