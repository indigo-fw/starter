import { getPaymentsDeps } from '../deps';
import type {
  CheckoutAnalyticsOrigin,
  PurchaseAnalyticsRequest,
} from '../types/purchase-analytics';
import { checkoutAnalyticsOriginSchema } from './checkout-analytics-origin';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { assertServerRuntime } from '@/core/lib/module/server-runtime';

assertServerRuntime();

const contextSchema = checkoutAnalyticsOriginSchema
  .extend({
    policy: z
      .object({
        version: z.string().min(1).max(80),
        categories: z.array(z.string().min(1).max(64)).min(2).max(20),
      })
      .strict()
      .refine(
        (p) =>
          new Set(p.categories).size === p.categories.length &&
          p.categories.includes('analytics') &&
          p.categories.includes('necessary')
      ),
  })
  .strict();

/** Only project configuration can select a destination, never RPC input or x-site headers. */
export async function resolvePurchaseAnalyticsRequest(
  request: PurchaseAnalyticsRequest,
  mutation: boolean
) {
  const configured =
    await getPaymentsDeps().purchaseAnalytics?.resolveRequest(request);
  if (!configured) return null;
  const parsed = contextSchema.safeParse(configured);
  if (!parsed.success)
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Invalid purchase analytics configuration',
    });
  const value = parsed.data;
  const origin = new URL(value.requestOrigin);
  if (process.env.NODE_ENV === 'production' && origin.protocol !== 'https:')
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Purchase analytics requires an HTTPS origin',
    });
  let requestOrigin: URL;
  try {
    requestOrigin = new URL(
      origin.protocol + '//' + (request.headers.get('host') ?? '')
    );
  } catch {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Purchase analytics origin does not match this request',
    });
  }
  if (
    requestOrigin.origin !== origin.origin ||
    requestOrigin.username ||
    requestOrigin.password ||
    requestOrigin.pathname !== '/' ||
    requestOrigin.search ||
    requestOrigin.hash ||
    value.registeredSiteKey !== (request.site?.id ?? null)
  )
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Purchase analytics site does not match this request',
    });
  const browserOrigin = request.headers.get('origin');
  if ((mutation || browserOrigin !== null) && browserOrigin !== origin.origin)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Purchase analytics requires a same-origin request',
    });
  return value;
}

/** Server-side checkout reservation input; no browser identifier is collected here. */
export async function resolveCheckoutAnalyticsOrigin(
  request: PurchaseAnalyticsRequest
): Promise<CheckoutAnalyticsOrigin | undefined> {
  const context = await resolvePurchaseAnalyticsRequest(request, true);
  if (!context) return undefined;
  return {
    deploymentId: context.deploymentId,
    siteId: context.siteId,
    registeredSiteKey: context.registeredSiteKey,
    requestOrigin: context.requestOrigin,
    measurementId: context.measurementId,
  };
}
