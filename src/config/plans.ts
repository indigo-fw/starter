// ─── Register plan resolver for engine's feature-gate ──────────────────────
import { setPlanResolver } from '@/core-subscriptions/lib/feature-gate';
import type { PlanDefinition } from '@/core-subscriptions/types/billing';
import { dataTranslations } from '@/core/lib/i18n/data-translations';

// i18n-catalogue: public
// Display text: marked for the public catalogue, translated at render.
const _d = dataTranslations('General');

/**
 * Extended plan definition with display-layer fields used to derive pricing.ts.
 * displayFeatures: human-readable bullet points shown on the pricing page.
 * cta: call-to-action button label shown on the pricing card.
 */
export interface ExtendedPlanDefinition extends PlanDefinition {
  displayFeatures: string[];
  cta: string;
}

export const PLANS: ExtendedPlanDefinition[] = [
  {
    id: 'free',
    name: _d('Free'),
    description: _d('For personal projects and trying things out'),
    providerPrices: {},
    priceMonthly: 0,
    priceYearly: 0,
    features: {
      maxMembers: 1,
      maxStorageMb: 100,
      customDomain: false,
      apiAccess: false,
      prioritySupport: false,
    },
    displayFeatures: [
      _d('1 team member'),
      _d('100 MB storage'),
      _d('Community support'),
      _d('Basic CMS features'),
    ],
    cta: _d('Get Started'),
  },
  {
    id: 'starter',
    name: _d('Starter'),
    description: _d('For small teams getting started'),
    providerPrices: {
      stripe: {
        monthly: process.env.STRIPE_PRICE_STARTER_MONTHLY ?? '',
        yearly: process.env.STRIPE_PRICE_STARTER_YEARLY ?? '',
      },
      // NOWPayments uses plan.priceYearly directly — no provider-specific price IDs
      nowpayments: { yearly: '' },
    },
    priceMonthly: 1900, // $19
    priceYearly: 19000, // $190
    trialDays: 14,
    monthlyTokens: 1_000,
    features: {
      maxMembers: 5,
      maxStorageMb: 1024,
      customDomain: false,
      apiAccess: true,
      prioritySupport: false,
    },
    displayFeatures: [
      _d('1,000 tokens / month'),
      _d('5 team members'),
      _d('1 GB storage'),
      _d('API access'),
      _d('Email support'),
      _d('All CMS features'),
    ],
    cta: _d('Start Free Trial'),
  },
  {
    id: 'pro',
    name: _d('Pro'),
    description: _d('For growing teams that need more'),
    providerPrices: {
      stripe: {
        monthly: process.env.STRIPE_PRICE_PRO_MONTHLY ?? '',
        yearly: process.env.STRIPE_PRICE_PRO_YEARLY ?? '',
      },
      nowpayments: { yearly: '' },
    },
    priceMonthly: 4900, // $49
    priceYearly: 49000, // $490
    trialDays: 14,
    monthlyTokens: 10_000,
    features: {
      maxMembers: 20,
      maxStorageMb: 10240,
      customDomain: true,
      apiAccess: true,
      prioritySupport: false,
      // Store member pricing (see config/store-pricing.ts): % off store orders
      storeDiscountPercent: 5,
    },
    displayFeatures: [
      _d('10,000 tokens / month'),
      _d('20 team members'),
      _d('10 GB storage'),
      _d('Custom domain'),
      _d('API access'),
      _d('Priority email support'),
      _d('Advanced analytics'),
    ],
    cta: _d('Start Free Trial'),
    popular: true,
  },
  {
    id: 'enterprise',
    name: _d('Enterprise'),
    description: _d('For large teams with advanced needs'),
    providerPrices: {
      stripe: {
        monthly: process.env.STRIPE_PRICE_ENTERPRISE_MONTHLY ?? '',
        yearly: process.env.STRIPE_PRICE_ENTERPRISE_YEARLY ?? '',
      },
      nowpayments: { yearly: '' },
    },
    priceMonthly: 9900, // $99
    priceYearly: 99000, // $990
    monthlyTokens: 50_000,
    features: {
      maxMembers: 100,
      maxStorageMb: 102400,
      customDomain: true,
      apiAccess: true,
      prioritySupport: true,
      storeDiscountPercent: 10,
    },
    displayFeatures: [
      _d('50,000 tokens / month'),
      _d('100 team members'),
      _d('100 GB storage'),
      _d('Custom domain'),
      _d('API access'),
      _d('Priority support'),
      _d('SLA guarantee'),
      _d('SSO'),
    ],
    cta: _d('Contact Sales'),
  },
];

export function getPlan(id: string): ExtendedPlanDefinition | undefined {
  return PLANS.find((p) => p.id === id);
}

/** Look up a plan by provider-specific price ID */
export function getPlanByProviderPriceId(
  providerId: string,
  priceId: string
): ExtendedPlanDefinition | undefined {
  return PLANS.find((p) => {
    const prices = p.providerPrices[providerId];
    if (!prices) return false;
    return (
      prices.monthly === priceId ||
      prices.quarterly === priceId ||
      prices.yearly === priceId
    );
  });
}

/** Get the price ID for a plan + provider + interval */
export function getProviderPriceId(
  plan: PlanDefinition,
  providerId: string,
  interval: 'monthly' | 'quarterly' | 'yearly'
): string | null {
  const prices = plan.providerPrices[providerId];
  if (!prices) return null;
  return prices[interval] ?? null;
}

export function getFreePlan(): ExtendedPlanDefinition {
  return PLANS[0]!;
}

setPlanResolver({ getPlan, getFreePlan });
