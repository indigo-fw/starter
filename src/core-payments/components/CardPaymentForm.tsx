'use client';

import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';

import {
  type CardFieldError,
  browserFacts,
  checkCard,
  exchangeCard,
  formatExpiry,
  formatNumber,
  gatewayExpiry,
  openBankPage,
  runDeviceCheck,
} from '../lib/inovio/browser';
import { CreditCard, Loader2, Lock } from 'lucide-react';

import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

interface Props {
  paymentId: string;
  price: string;
  country: string;
  countries: readonly { code: string; name: string }[];
  successUrl: string;
  cancelUrl: string;
  /** A decline before this page was opened again, for example at the bank. */
  message: string | null;
  confirming: boolean;
  /** Cards of earlier payments. The one that renews the membership comes first. */
  savedCards?: readonly SavedCardChoice[];
  /** Another way to pay, shown once a card was declined. */
  alternative?: ReactNode;
}
export interface SavedCardChoice {
  id: string;
  brand: string | null;
  last4: string | null;
  isDefault: boolean;
}

const brandNames: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
};
export function savedCardName(card: SavedCardChoice) {
  return (
    (brandNames[card.brand?.toLowerCase() ?? ''] ?? card.brand ?? '') +
    ' •••• ' +
    (card.last4 ?? '••••')
  );
}

export function CardPaymentForm({
  paymentId,
  price,
  country: initialCountry,
  countries,
  successUrl,
  cancelUrl,
  message,
  confirming,
  savedCards = [],
  alternative,
}: Props) {
  const __ = useBlankTranslations();
  const utils = trpc.useUtils();
  const prepare = trpc.billing.card.prepare.useMutation();
  const pay = trpc.billing.card.pay.useMutation();
  const paySaved = trpc.billing.card.payWithSaved.useMutation();
  const [savedId, setSavedId] = useState<string | undefined>(
    () => (savedCards.find((card) => card.isDefault) ?? savedCards[0])?.id
  );
  const [waiting, setWaiting] = useState(confirming);
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState(false);
  const [error, setError] = useState(message);
  const [declined, setDeclined] = useState(message !== null);
  // Two clicks in one frame come before the button is drawn as busy.
  const started = useRef(false);
  const [holder, setHolder] = useState('');
  const [number, setNumber] = useState('');
  const [expiry, setExpiry] = useState('');
  const [code, setCode] = useState('');
  const [country, setCountry] = useState(initialCountry);
  const [postalCode, setPostalCode] = useState('');
  const alert = useRef<HTMLParagraphElement>(null);

  // The outcome is only ever read from the server, never from the address of this page.
  useEffect(() => {
    if (!waiting) return;
    let stopped = false;
    const timer = setInterval(() => {
      void utils.billing.card.status
        .fetch({ paymentId }, { staleTime: 0 })
        .then((now) => {
          if (stopped) return;
          if (now.status === 'paid') window.location.assign(successUrl);
          else if (now.status !== 'confirming') window.location.reload();
        })
        .catch(() => undefined);
    }, 4000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [waiting, paymentId, successUrl, utils]);

  const problems: Record<CardFieldError, string> = {
    number: __('Check the card number.'),
    brand: __('Only Visa and Mastercard are accepted.'),
    expiry: __('Enter the expiry date as MM/YY.'),
    expired: __('This card has expired.'),
    code: __('Enter the 3 digits from the back of the card.'),
  };

  function fail(text: string) {
    setError(text);
    setBusy(false);
    started.current = false;
    requestAnimationFrame(() => alert.current?.focus());
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (started.current) return;
    const card = { number, expiry, code };
    if (!savedId) {
      const problem = checkCard(card);
      if (problem) return fail(problems[problem]);
      if (holder.trim().length < 2)
        return fail(__('Enter the name on the card.'));
    }
    started.current = true;
    setBusy(true);
    setError(null);
    let sent = false;
    try {
      const setup = await prepare.mutateAsync({
        paymentId,
        savedCardId: savedId,
      });
      if (setup.device) await runDeviceCheck(setup.device);
      const shared = {
        deviceReferenceId: setup.device?.referenceId,
        browser: browserFacts(),
      };
      let result;
      if (savedId) {
        sent = true;
        result = await paySaved.mutateAsync({
          paymentId,
          card: { ...shared, id: savedId },
        });
      } else {
        const tokens = await exchangeCard(setup, card);
        setCode('');
        sent = true;
        result = await pay.mutateAsync({
          paymentId,
          card: {
            ...shared,
            ...tokens,
            code: card.code.trim(),
            expiry: gatewayExpiry(expiry),
            holder: holder.trim(),
            country,
            postalCode: postalCode.trim(),
          },
        });
      }
      if (result.status === 'paid') window.location.assign(successUrl);
      else if (result.status === 'challenge')
        openBankPage(result.url, result.fields);
      else if (result.status === 'confirming') setWaiting(true);
      else {
        if (result.status === 'failed') setClosed(true);
        setDeclined(true);
        fail(result.message ?? __('The payment was declined.'));
      }
    } catch (cause) {
      const refused =
        cause !== null &&
        typeof cause === 'object' &&
        'data' in cause &&
        !!cause.data;
      // Without an answer the card may have been charged, so wait instead of asking again.
      if (sent && !refused) setWaiting(true);
      else
        fail(
          refused && cause instanceof Error
            ? cause.message
            : __('The card could not be checked. Try again.')
        );
    }
  }

  if (waiting)
    return (
      <div role="status" className="space-y-3">
        <p className="flex items-center gap-2 font-semibold">
          <Loader2 size={18} aria-hidden className="animate-spin" />
          {__('Your payment is being confirmed.')}
        </p>
        <p>
          {__(
            'Do not pay again. This page updates by itself, and your billing page shows the result too.'
          )}
        </p>
      </div>
    );

  const field = 'input mt-1 block w-full';
  const link = 'text-sm underline focus-visible:outline-2 disabled:opacity-50';
  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      {error && (
        <p
          ref={alert}
          role="alert"
          tabIndex={-1}
          className="rounded-lg border border-red-500/50 bg-red-500/10 p-3"
        >
          {error}
        </p>
      )}
      {savedId ? (
        <fieldset disabled={busy || closed} className="space-y-2">
          <legend className="mb-2 font-semibold">{__('Saved Cards')}</legend>
          {savedCards.map((card) => (
            <label
              key={card.id}
              className="flex min-h-12 cursor-pointer items-center gap-3 rounded-lg border border-(--border-primary) px-4 py-3 has-checked:border-brand-500 has-focus-visible:outline-2"
            >
              <input
                type="radio"
                name="saved-card"
                value={card.id}
                checked={card.id === savedId}
                onChange={() => setSavedId(card.id)}
              />
              <CreditCard size={18} aria-hidden />
              {savedCardName(card)}
              {card.isDefault && (
                <span className="ms-auto rounded-full bg-brand-500/20 px-2 py-0.5 text-xs font-medium">
                  {__('Default')}
                </span>
              )}
            </label>
          ))}
          <button
            type="button"
            className={link}
            onClick={() => setSavedId(undefined)}
          >
            {__('Add New Card')}
          </button>
        </fieldset>
      ) : (
        savedCards.length > 0 && (
          <button
            type="button"
            className={link}
            disabled={busy || closed}
            onClick={() => {
              setCode('');
              setSavedId(savedCards[0]?.id);
            }}
          >
            {__('Back to Saved Cards')}
          </button>
        )
      )}
      {!savedId && (
        <>
          <label className="block">
            {__('Name on card')}
            <input
              className={field}
              autoComplete="cc-name"
              maxLength={100}
              required
              value={holder}
              onChange={(e) => setHolder(e.target.value)}
            />
          </label>
          <label className="block">
            {__('Card number')}
            <input
              className={field}
              inputMode="numeric"
              autoComplete="cc-number"
              required
              value={number}
              onChange={(e) => setNumber(formatNumber(e.target.value))}
            />
          </label>
          <div className="grid grid-cols-2 gap-4">
            <label className="block">
              {__('Expiry (MM/YY)')}
              <input
                className={field}
                inputMode="numeric"
                autoComplete="cc-exp"
                required
                value={expiry}
                onChange={(e) => setExpiry(formatExpiry(e.target.value))}
              />
            </label>
            <label className="block">
              {__('Security code')}
              <input
                className={field}
                type="password"
                inputMode="numeric"
                autoComplete="cc-csc"
                maxLength={4}
                required
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <label className="block">
              {__('Country')}
              <select
                className={field}
                autoComplete="billing country"
                value={country}
                onChange={(e) => setCountry(e.target.value)}
              >
                {countries.map((item) => (
                  <option key={item.code} value={item.code}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              {__('Postal code')}
              <input
                className={field}
                autoComplete="billing postal-code"
                maxLength={16}
                value={postalCode}
                onChange={(e) => setPostalCode(e.target.value)}
              />
            </label>
          </div>
        </>
      )}
      <button
        type="submit"
        disabled={busy || closed}
        className="btn btn-primary w-full"
      >
        {busy ? (
          <Loader2 size={18} aria-hidden className="animate-spin" />
        ) : (
          <Lock size={18} aria-hidden />
        )}
        {busy ? __('Checking your card') : __('Pay {price}', { price })}
      </button>
      <a className="btn w-full" href={cancelUrl}>
        {closed ? __('Back to billing') : __('Cancel')}
      </a>
      {declined && !busy && alternative}
    </form>
  );
}
