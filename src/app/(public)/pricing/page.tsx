import type { Metadata } from 'next';

import { Link } from '@/components/Link';
import { TokenPackCard } from '@/components/public/TokenPackCard';
// Side-effect: registers this install's billing mode + token packs
import '@/config/billing';
import '@/config/canonical-init';
import { PRICING_FAQ, PRICING_PLANS } from '@/config/pricing';
import { publicAuthRoutes } from '@/config/routes';
import { siteConfig } from '@/config/site';
import { PaymentModeNotice } from '@/core-payments/components/PaymentModeNotice';
import {
  nowPaymentsConfigured,
  paymentNotice,
} from '@/core-payments/lib/payment-mode';
import { getBillingConfig } from '@/core-subscriptions/lib/billing-config';
import { FaqAccordion } from '@/core/components/pricing/FaqAccordion';
import { PricingToggle } from '@/core/components/pricing/PricingToggle';
import { buildAlternates, buildCanonicalUrl } from '@/core/lib/seo/canonical';
import { withMetadataSite } from '@/core/lib/seo/metadata-site';
import { getPageCmsLocales } from '@/core/lib/seo/page-locales';
import { currentSite } from '@/core/lib/site/registry';
import { getPageCmsOverride } from '@/lib/cms-override';
import { LOCALES } from '@/lib/constants';
import { getLocale } from '@/lib/locale-server';
import { getServerTranslations } from '@/lib/translations-server';

export async function generateMetadata(): Promise<Metadata> {
  return withMetadataSite(pricingMetadata);
}

async function pricingMetadata(): Promise<Metadata> {
  const locale = await getLocale();
  const __ = await getServerTranslations();
  const cms = await getPageCmsOverride('pricing').catch(() => null);
  const canonical = buildCanonicalUrl('/pricing', locale);
  const published =
    cms && !cms.seo.noindex ? await getPageCmsLocales('pricing') : [];
  const languages = published.includes(locale)
    ? buildAlternates(
        '/pricing',
        LOCALES.filter((lang) => published.includes(lang))
      )
    : undefined;
  return {
    title:
      cms?.seo.seoTitle ||
      `${__('Pricing')} | ${currentSite()?.name ?? siteConfig.name}`,
    description:
      cms?.seo.metaDescription ||
      __('Simple, transparent pricing for teams of all sizes.'),
    ...(cms?.seo.noindex && { robots: { index: false, follow: false } }),
    alternates: { canonical, ...(languages && { languages }) },
    openGraph: { locale, url: canonical },
  };
}

export default async function PricingPage() {
  const __ = await getServerTranslations();
  const cryptoEnabled = nowPaymentsConfigured();
  const billing = getBillingConfig();
  const tokensOnly = billing.mode === 'tokens';
  const tokenPacks = billing.tokenPacks ?? [];

  return (
    <main className="app-container max-w-6xl py-16">
      <PaymentModeNotice notice={paymentNotice()} />
      <div className="mb-12 text-center">
        <h1 className="mb-4 text-4xl font-bold">
          {__('Simple, transparent pricing')}
        </h1>
        <p className="mx-auto max-w-2xl text-lg text-(--text-secondary)">
          {tokensOnly
            ? __(
                'Pay as you go: buy tokens once, use them until they run out. No subscription required.'
              )
            : __(
                'Choose the plan that fits your team. All plans include a 14-day free trial.'
              )}
        </p>
      </div>

      {tokensOnly ? (
        <div className="mx-auto grid max-w-4xl gap-6 sm:grid-cols-3">
          {tokenPacks.map((pack) => (
            <TokenPackCard
              key={pack.id}
              pack={pack}
              action={
                <Link
                  href={publicAuthRoutes.register}
                  className="rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-600"
                >
                  {__('Get Started')}
                </Link>
              }
            />
          ))}
        </div>
      ) : (
        <PricingToggle
          plans={PRICING_PLANS}
          cryptoEnabled={cryptoEnabled}
          registerHref={publicAuthRoutes.register}
        />
      )}

      <section className="mt-24">
        <h2 className="mb-8 text-center text-2xl font-bold">
          {__('Frequently asked questions')}
        </h2>
        <FaqAccordion faqs={PRICING_FAQ} />
      </section>
    </main>
  );
}
