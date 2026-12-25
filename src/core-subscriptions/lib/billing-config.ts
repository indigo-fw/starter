/**
 * Billing mode configuration — which of the three billing models this
 * install uses ('subscription' | 'subscription-tokens' | 'tokens'), plus
 * purchasable token packs and grant behavior.
 *
 * The project sets this in `src/config/billing.ts` (imported as a
 * side-effect from `config/deps/subscriptions-deps.ts`). When never set,
 * the default is plain 'subscription' mode with no packs — identical to
 * the pre-billing-mode behavior.
 */
import { checkoutPacks } from './checkout-offers';

import type {
  BillingConfig,
  TokenPackDefinition,
} from '@/core-subscriptions/types/billing';

const DEFAULT_CONFIG: BillingConfig = { mode: 'subscription' };

const runtime = globalThis as typeof globalThis & {
  __indigoBillingConfig?: BillingConfig;
};

export function setBillingConfig(cfg: BillingConfig): void {
  runtime.__indigoBillingConfig = cfg;
}

export function getBillingConfig(): BillingConfig {
  const config = runtime.__indigoBillingConfig ?? DEFAULT_CONFIG;
  // Filter on read so a changed catalogue is checked again at reservation.
  if (!config.tokenPacks) return config;
  const tokenPacks = checkoutPacks(config.tokenPacks);
  return tokenPacks.length === config.tokenPacks.length
    ? config
    : { ...config, tokenPacks };
}

/** Reset to the unconfigured default. Primary use is in tests. */
export function clearBillingConfig(): void {
  delete runtime.__indigoBillingConfig;
}

export function getTokenPack(packId: string): TokenPackDefinition | undefined {
  return getBillingConfig().tokenPacks?.find((p) => p.id === packId);
}
