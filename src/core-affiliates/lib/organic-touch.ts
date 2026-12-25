import { and, eq, isNull, sql } from 'drizzle-orm';

import { saasUserAcquisitions as touch } from '@/core-affiliates/schema/attributions';

/**
 * The stored visit of an account when it names no partner and no inviting member.
 * A search result or a newsletter must not cost a partner the signup, so such a row may still be
 * replaced. A partner or an invitation that came first always stays.
 */
export function organicTouch(userId: string) {
  return and(
    eq(touch.userId, userId),
    isNull(touch.refCode),
    sql`${touch.utmSource} IS DISTINCT FROM 'member-invite'`,
    sql`NOT coalesce(${touch.extra} ?| ARRAY['fpr','click_id','binomid'],false)`
  );
}
