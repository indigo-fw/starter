import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { ShieldCheck } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { z } from 'zod';

import { accountRoutes, publicAuthRoutes } from '@/config/routes';
import { CardPaymentForm } from '@/core-payments/components/CardPaymentForm';
import { PaymentModeNotice } from '@/core-payments/components/PaymentModeNotice';
import { paymentNotice } from '@/core-payments/lib/payment-mode';
import { cardPagePath } from '@/core-payments/providers/inovio-provider';
import { cardPageFor } from '@/core-subscriptions/routers/card-checkout';
import { Link, redirect } from '@/i18n/navigation';
import { auth } from '@/lib/auth';
import { getLocale } from '@/lib/locale-server';
import { getServerTranslations } from '@/lib/translations-server';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';

export const dynamic = 'force-dynamic';
export async function generateMetadata(): Promise<Metadata> {
  const __ = await getServerTranslations();
  return {
    title: __('Card payment'),
    robots: { index: false, follow: false },
    referrer: 'no-referrer',
  };
}

function countries(locale: string) {
  const names = new Intl.DisplayNames([locale], { type: 'region' });
  const list: { code: string; name: string }[] = [];
  for (let a = 65; a <= 90; a++)
    for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      // Skip private, regional and withdrawn codes which have a name but no bank.
      if (
        /^(AA|Q[M-Z]|X[A-Z]|Z[NPRZ]|EU|EZ|UN|AN|BU|CS|DD|FX|NT|SU|TP|YD|YU|UK|AC|CP|CQ|DG|EA|IC|TA|HV|RH|VD|DY|NH)$/.test(
          code
        ) &&
        code !== 'XK'
      )
        continue;
      const name = names.of(code);
      if (name && name !== code) list.push({ code, name });
    }
  return list.sort((x, y) => x.name.localeCompare(y.name, locale));
}

export default async function CardPaymentPage({
  params,
}: {
  params: Promise<{ payment: string }>;
}) {
  const [{ payment }, __, locale, session] = await Promise.all([
    params,
    getServerTranslations(),
    getLocale(),
    auth.api.getSession({ headers: await headers() }),
  ]);
  if (!z.uuid().safeParse(payment).success) notFound();
  if (!session?.user)
    return redirect({
      href: {
        pathname: publicAuthRoutes.login,
        query: { callbackUrl: cardPagePath + payment },
      },
      locale,
    });
  const view = await cardPageFor(payment)
    .then((page) => page.view(payment, session.user.id))
    .catch((error: unknown) => {
      if (error instanceof TRPCError && error.code === 'NOT_FOUND') notFound();
      throw error;
    });
  const [profile] = await db
    .select({ country: user.country })
    .from(user)
    .where(eq(user.id, session.user.id))
    .limit(1);
  const money = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: view.currency,
  });
  const price = money.format(view.amountCents / 100);
  const list = countries(locale);
  const country = profile?.country?.toUpperCase();
  const renewal = view.renews && money.format(view.renews.amountCents / 100);
  return (
    <section className="app-container max-w-lg space-y-6 py-10">
      <PaymentModeNotice notice={paymentNotice()} />
      <h1 className="text-3xl font-bold">{__('Card payment')}</h1>
      <div className="rounded-2xl border border-(--border-primary) bg-(--surface-secondary) p-5">
        <p className="font-semibold">{view.description}</p>
        <p className="text-2xl font-extrabold tabular-nums">{price}</p>
        {view.renews && view.trialDays && (
          <p className="text-sm">
            {__(
              'Your trial lasts {days} days. After it the regular price applies.',
              { days: String(view.trialDays) }
            )}
          </p>
        )}
        {view.renews && (
          <p className="text-sm text-(--text-secondary)">
            {view.renews.interval === 'monthly'
              ? __('Renews every 30 days for {price} until you cancel.', {
                  price: renewal ?? price,
                })
              : view.renews.interval === 'quarterly'
                ? __('Renews every 90 days for {price} until you cancel.', {
                    price: renewal ?? price,
                  })
                : __('Renews every 365 days for {price} until you cancel.', {
                    price: renewal ?? price,
                  })}
          </p>
        )}
      </div>
      {view.status === 'open' || view.status === 'confirming' ? (
        <>
          <CardPaymentForm
            paymentId={payment}
            price={price}
            country={list.find((item) => item.code === country)?.code ?? 'US'}
            countries={list}
            successUrl={view.successUrl}
            cancelUrl={view.cancelUrl}
            message={view.message}
            confirming={view.status === 'confirming'}
          />
          <p className="flex gap-2 text-sm text-(--text-secondary)">
            <ShieldCheck size={18} aria-hidden className="shrink-0" />
            {__(
              'Your card number goes straight to our payment processor. We never store it or the security code.'
            )}
          </p>
        </>
      ) : (
        <div role="status" className="space-y-4">
          <p>
            {view.status === 'paid'
              ? __('This payment is complete.')
              : view.status === 'refunded'
                ? __('This payment was refunded.')
                : (view.message ??
                  __('This payment was not completed. You were not charged.'))}
          </p>
          <Link
            className="btn btn-primary"
            href={accountRoutes.billing}
            prefetch={false}
          >
            {__('View account billing')}
          </Link>
        </div>
      )}
    </section>
  );
}
