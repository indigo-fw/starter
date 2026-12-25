import type { CheckoutAnalyticsOriginInput } from '../types/purchase-analytics';
import { checkoutAnalyticsOrigins as origins } from './purchase-attribution-record';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import { assertServerRuntime } from '@/core/lib/module/server-runtime';
import type { DrizzleDBOrTx } from '@/server/db';

assertServerRuntime();

const uuid = z
  .string()
  .uuid()
  .transform((v) => v.toLowerCase());
export const checkoutAnalyticsOriginSchema = z
  .object({
    deploymentId: uuid,
    siteId: uuid,
    registeredSiteKey: z
      .string()
      .regex(/^[a-z][a-z0-9-]{1,39}$/)
      .nullable(),
    requestOrigin: z
      .string()
      .min(1)
      .max(200)
      .refine((value) => {
        try {
          const u = new URL(value);
          return (
            (u.protocol === 'https:' || u.protocol === 'http:') &&
            !u.username &&
            !u.password &&
            value === u.origin
          );
        } catch {
          return false;
        }
      }),
    measurementId: z.string().regex(/^G-[A-Z0-9]{4,20}$/),
  })
  .strict();
const inputSchema = checkoutAnalyticsOriginSchema
  .extend({
    userId: z.string().uuid(),
    organizationId: z.string().uuid(),
    checkoutId: uuid,
    checkoutKind: z.enum(['subscription', 'token_pack', 'store_order']),
  })
  .strict();

/** Same transaction as the original reservation; never infer origin from a later return request. */
export async function recordCheckoutAnalyticsOrigin(
  tx: DrizzleDBOrTx,
  raw: CheckoutAnalyticsOriginInput,
  now = new Date()
) {
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success || !Number.isFinite(now.getTime()))
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid checkout analytics origin',
    });
  const input = parsed.data;
  const [existing] = await tx
    .select()
    .from(origins)
    .where(
      and(
        eq(origins.deploymentId, input.deploymentId),
        eq(origins.checkoutKind, input.checkoutKind),
        eq(origins.checkoutId, input.checkoutId)
      )
    )
    .limit(1);
  if (existing) {
    if (
      Object.entries(input).some(
        ([key, value]) => existing[key as keyof typeof input] !== value
      )
    )
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Checkout origin differs from its reservation',
      });
    return;
  }
  await tx
    .insert(origins)
    .values({ id: crypto.randomUUID(), ...input, createdAt: now });
}
