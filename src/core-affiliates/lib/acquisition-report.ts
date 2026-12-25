import { getAffiliatesDeps } from '../deps';
import { saasUserAcquisitions as touch } from '../schema/attributions';
import { privateEntry } from './attribution-sanitizer';
import {
  type AffiliateReviewContext,
  authorizeAffiliateReview,
} from './commission-review';
import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { user } from '@/server/db/schema/auth';

export const acquisitionDates = {
  startDate: z.iso.date().optional(),
  endDate: z.iso.date().optional(),
};
export const acquisitionInput = z
  .object({
    groupBy: z
      .enum([
        'utm_source',
        'utm_medium',
        'utm_campaign',
        'ref_code',
        'offer_id',
        'referrer',
        'landing_page',
      ])
      .default('utm_source'),
    includeGuests: z.boolean().optional(),
    splitByEntry: z.boolean().optional(),
    ...acquisitionDates,
    page: z.number().int().min(1).max(10000).default(1),
  })
  .strict()
  .refine((q) => !q.splitByEntry || q.groupBy !== 'landing_page')
  .refine((q) => !q.startDate || !q.endDate || q.startDate <= q.endDate);
type Summary = {
  label: string;
  entry: string | null;
  signups: number;
  guests: number;
  buyers: number;
  held: number;
  usd: string;
  eur: string;
  usd_refunds: string;
  eur_refunds: string;
  more: boolean;
};
function cents(raw: string) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0)
    throw new TRPCError({ code: 'PRECONDITION_FAILED' });
  return n;
}
// Use the same projection in the report, staff list and filter choices.
// Do not display URLs, email addresses, callback parameters or control characters
// that may have been stored in a campaign field by an older client.
function campaignLabel(
  column: (typeof touch)['utmSource' | 'utmMedium' | 'utmCampaign' | 'refCode']
) {
  return sql<
    string | null
  >`CASE WHEN ${column} !~ '[[:cntrl:]@/:?=#&]|%[[:xdigit:]]{2}|\\\\' AND btrim(${column})<>'' THEN ${column} END`;
}
export const staffAttribution = {
  utmSource: campaignLabel(touch.utmSource),
  utmMedium: campaignLabel(touch.utmMedium),
  utmCampaign: campaignLabel(touch.utmCampaign),
  refCode: campaignLabel(touch.refCode),
};

export async function acquisitionReport(
  ctx: AffiliateReviewContext,
  input: z.output<typeof acquisitionInput>
) {
  // Old rows may predate the sanitizer. Only group canonical public segments
  // and external origins. Never send an arbitrary JSON value to the report.
  const referrer = sql`(${touch.extra}->>'referrer')`;
  const landing = sql`(${touch.extra}->>'landing_page')`;
  const dimensions = {
    utm_source: staffAttribution.utmSource,
    utm_medium: staffAttribution.utmMedium,
    utm_campaign: staffAttribution.utmCampaign,
    ref_code: staffAttribution.refCode,
    // Preserve large numeric labels verbatim. Never project the underlying click.
    offer_id: sql`CASE WHEN ${touch.refCode} IS NULL AND jsonb_typeof(${touch.extra})='object'
      AND NOT (${touch.extra} ?| ARRAY['ref','fpr','binomid'])
      AND jsonb_typeof(${touch.extra}->'click_id')='string'
      AND length(${touch.extra}->>'click_id') BETWEEN 1 AND 255
      AND (${touch.extra}->>'click_id') !~ '[[:space:][:cntrl:]]'
      AND jsonb_typeof(${touch.extra}->'offer_id')='string'
      AND (${touch.extra}->>'offer_id') ~ '^[1-9][0-9]{0,49}$'
      THEN ${touch.extra}->>'offer_id' END`,
    referrer: sql`CASE WHEN length(${referrer})<=255 AND ${referrer} ~ '^https?://[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$' THEN ${referrer} END`,
    landing_page: sql`CASE WHEN (${landing}='/' OR (
      ${landing} ~* '^/([a-z]{2}(-[a-z]{2})?/)?[a-z][a-z0-9-]{0,62}$'
      AND ${landing} !~* '[a-f0-9]{12}'
      AND regexp_replace(${landing},'^.*/','') !~* ${privateEntry.source}
    )) THEN ${landing} END`,
  };
  const dimension = dimensions[input.groupBy];
  // A missing or private path stays in its own bucket to preserve the channel total.
  const entry = input.splitByEntry ? dimensions.landing_page : sql`NULL::text`;
  return ctx.db.transaction(
    async (tx) => {
      await authorizeAffiliateReview(tx, ctx);
      const receipts = getAffiliatesDeps().acquisitionReceipts?.();
      // Group only the visible page of native first-touch users. Date boundaries refer to capture, not payment.
      const rows = await tx.execute<Summary>(sql`
  WITH audience AS MATERIALIZED (
   SELECT ${user.isAnonymous} AS guest,${dimension} AS label,${entry} AS entry,${touch.userId} AS uid,${touch.capturedAt} AS captured,${user.registeredAt} AS registered
   FROM ${touch} INNER JOIN ${user} ON ${touch.userId}=${user.id}
   WHERE ${user.identityOrigin}='native'
   AND ((${user.isAnonymous} IS FALSE AND ${user.registeredAt} IS NOT NULL AND ${user.registrationId} IS NOT NULL)
   ${input.includeGuests ? sql`OR (${user.isAnonymous} IS TRUE AND ${user.registeredAt} IS NULL AND ${user.registrationId} IS NULL)` : sql``})
   AND ${userWritableCondition(sql`${user.id}`)}
   ${input.startDate ? sql`AND ${touch.capturedAt}>=${input.startDate}::date` : sql``}
   ${input.endDate ? sql`AND ${touch.capturedAt}<(${input.endDate}::date+1)` : sql``}
  ), groups AS (
   SELECT label,entry,count(*) FILTER (WHERE NOT guest)::int AS signups,
    count(*) FILTER (WHERE guest)::int AS guests,count(*) over()>${input.page * 100} AS more
   FROM audience WHERE label IS NOT NULL GROUP BY label,entry ORDER BY signups DESC,guests DESC,label,entry NULLS LAST LIMIT 100 OFFSET ${(input.page - 1) * 100}
  ), charges AS (
   ${receipts ?? sql`SELECT NULL::text AS user_id,NULL::text AS currency,NULL::int AS amount_cents,NULL::timestamp AS paid_at,NULL::text AS state WHERE false`}
  ), classified AS (
   SELECT g.label,g.entry,g.signups,g.guests,g.more,a.uid,c.currency,c.amount_cents,
    CASE WHEN c.user_id IS NULL THEN NULL
    WHEN c.state IN ('paid','refunded') AND c.currency IN ('usd','eur') AND c.amount_cents>0
     AND c.paid_at>=date_trunc('second',greatest(a.captured,a.registered)) THEN c.state ELSE 'held' END AS state
   FROM groups g JOIN audience a ON a.label=g.label AND a.entry IS NOT DISTINCT FROM g.entry LEFT JOIN charges c ON NOT a.guest AND c.user_id=a.uid
  )
  SELECT label,entry,signups,guests,more,count(distinct uid) FILTER(WHERE state='paid')::int AS buyers,
   count(*) FILTER(WHERE state='held')::int AS held,
   coalesce(sum(amount_cents) FILTER(WHERE state='paid' AND currency='usd'),0)::text AS usd,
   coalesce(sum(amount_cents) FILTER(WHERE state='paid' AND currency='eur'),0)::text AS eur,
   coalesce(sum(amount_cents) FILTER(WHERE state='refunded' AND currency='usd'),0)::text AS usd_refunds,
   coalesce(sum(amount_cents) FILTER(WHERE state='refunded' AND currency='eur'),0)::text AS eur_refunds
  FROM classified GROUP BY label,entry,signups,guests,more ORDER BY signups DESC,guests DESC,label,entry NULLS LAST LIMIT 100`);
      await authorizeAffiliateReview(tx, ctx);
      return rows.map((row) => {
        const usd = cents(row.usd),
          eur = cents(row.eur);
        return {
          label: row.label,
          ...(input.splitByEntry ? { entryPage: row.entry } : {}),
          signups: row.signups,
          guests: row.guests,
          hasMore: row.more,
          paidUsers: receipts ? row.buyers : null,
          conversionRate:
            receipts && row.signups > 0
              ? Math.round((row.buyers / row.signups) * 1000) / 10
              : null,
          totalRevenueCents:
            receipts && !eur && !Number(row.eur_refunds) ? usd : null,
          recorded: receipts
            ? {
                usd,
                eur,
                refundedUsd: cents(row.usd_refunds),
                refundedEur: cents(row.eur_refunds),
                held: row.held,
              }
            : null,
        };
      });
    },
    { isolationLevel: 'repeatable read' }
  );
}
