import { TRPCError } from '@trpc/server';

import type { DbClient, DrizzleDB, DrizzleDBOrTx } from '@/server/db';

export const GUEST_HISTORY_READ = 'guest-owned-history';
export type GuestHistorySession = {
  userId: string;
  sessionId: string;
  siteId: string | null;
  activeOrganizationId: string | null;
  host: string | null;
};
export type GuestHistoryPolicy = (
  tx: DrizzleDBOrTx,
  session: GuestHistorySession
) => Promise<string | null>;
const runtime = globalThis as typeof globalThis & {
  __indigoGuestHistoryPolicy?: GuestHistoryPolicy;
};
export function setGuestHistoryPolicy(policy: GuestHistoryPolicy) {
  runtime.__indigoGuestHistoryPolicy = policy;
  return () => {
    if (runtime.__indigoGuestHistoryPolicy === policy)
      delete runtime.__indigoGuestHistoryPolicy;
  };
}
export function hasGuestHistoryPolicy() {
  return !!runtime.__indigoGuestHistoryPolicy;
}
export function isImpersonation(session: object | null | undefined) {
  return (
    !!session && 'impersonatedBy' in session && session.impersonatedBy != null
  );
}
export async function guestHistoryOrganization(
  tx: DrizzleDBOrTx,
  ctx: { guestHistory?: GuestHistorySession | null }
) {
  if (!ctx.guestHistory) return null;
  const policy = runtime.__indigoGuestHistoryPolicy,
    org = await policy?.(tx, ctx.guestHistory);
  if (!org || runtime.__indigoGuestHistoryPolicy !== policy)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Email verification required',
    });
  return org;
}
/** Hold guest session, membership and lifecycle checks in the same transaction as the protected history query. */
export async function withGuestHistoryRead<T>(
  database: DrizzleDB,
  ctx: { guestHistory?: GuestHistorySession | null },
  work: (client: DbClient, organizationId: string | null) => Promise<T>
) {
  if (!ctx.guestHistory) return work(database, null);
  return database.transaction(async (tx) =>
    work(tx, await guestHistoryOrganization(tx, ctx))
  );
}
