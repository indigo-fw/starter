import type { PurchaseCaptureScope } from '../lib/purchase-attribution';
import type { PurchaseDeliveryConfig } from '../lib/purchase-delivery';
import type { SubscriptionPaymentReceipt } from './payment';

import type { RegisteredSite } from '@/core/lib/site/registry';
import type { DrizzleDBOrTx } from '@/server/db';

export interface PurchaseAnalyticsRequest {
  userId: string;
  headers: Headers;
  site?: Pick<RegisteredSite, 'id'> | null;
}
export interface CheckoutAnalyticsOrigin {
  deploymentId: string;
  siteId: string;
  registeredSiteKey: string | null;
  requestOrigin: string;
  measurementId: string;
}
export interface PurchaseAnalyticsRequestConfig extends CheckoutAnalyticsOrigin {
  policy: { version: string; categories: string[] };
}
export type CheckoutAnalyticsOriginInput = CheckoutAnalyticsOrigin & {
  userId: string;
  organizationId: string;
  checkoutKind: 'subscription' | 'token_pack' | 'store_order';
  checkoutId: string;
};
export type PurchaseCheckoutSelection = Pick<
  PurchaseCaptureScope,
  'checkoutId' | 'checkoutKind' | 'userId' | 'organizationId'
>;
export interface PurchaseCheckoutEvidence {
  checkoutId: string;
  kind: PurchaseCheckoutSelection['checkoutKind'];
  userId: string;
  organizationId: string;
  providerId: string;
  nativePaymentId: string;
  state: 'settled' | 'refunded';
  receipt: SubscriptionPaymentReceipt;
}
export type PurchaseCheckoutEvidenceReader = (
  tx: DrizzleDBOrTx,
  scope: Readonly<PurchaseCheckoutSelection>
) => Promise<PurchaseCheckoutEvidence | null>;
export type ProjectPurchaseDeliveryConfig = Omit<
  PurchaseDeliveryConfig,
  'readEvidence' | 'readAmounts'
> &
  Partial<Pick<PurchaseDeliveryConfig, 'readEvidence' | 'readAmounts'>>;
export interface PurchaseAnalyticsDeps {
  /** Install only for reviewed streams and verified money breakdowns. */
  delivery?: PurchaseDeliveryConfig;
  /** Read trusted server configuration for the registered request site; null disables collection. */
  resolveRequest: (
    request: PurchaseAnalyticsRequest
  ) => Promise<PurchaseAnalyticsRequestConfig | null>;
  /** SQL only, through the supplied transaction. Verify current actor/account membership and pending checkout. */
  authorizeCheckout?: (
    tx: DrizzleDBOrTx,
    scope: Readonly<PurchaseCaptureScope>
  ) => Promise<boolean>;
}
