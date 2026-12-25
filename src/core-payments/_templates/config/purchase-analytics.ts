import type {
  ProjectPurchaseDeliveryConfig,
  PurchaseAnalyticsDeps,
} from '@/core-payments/types/purchase-analytics';

/** Configure only reviewed server origins, stable deployment/site UUIDs and current consent policy. */
export const resolvePurchaseAnalyticsRequestConfig: PurchaseAnalyticsDeps['resolveRequest'] =
  async () => null;

export const purchaseAnalyticsDelivery:
  ProjectPurchaseDeliveryConfig | undefined = undefined;
