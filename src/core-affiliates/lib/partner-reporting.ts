import type { PartnerNetwork, PartnerResult } from './partner-networks';
import { TRPCError } from '@trpc/server';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';

import { registerCronJob } from '@/core/lib/infra/cron';
import { createLogger } from '@/core/lib/infra/logger';
import type { DbClient, DrizzleDB } from '@/server/db';
import { cmsAuditLog } from '@/server/db/schema/audit';

const log = createLogger('partner-networks');
const ATTEMPTS = 8;
const PAGE = 25;

export interface PartnerReporting {
  enabled(): boolean;
  /** Why staff sees no reports, for example a missing credential. */
  networks(): readonly PartnerNetwork[];
  /**
   * Payments taken by this installation: user_id, kind ('sale' or 'refund'), reference,
   * amount_cents, currency, rebill, plan, at. Never payments copied from elsewhere.
   */
  payments(): SQL;
  /** All payments for the staff table: user_id, currency, amount_cents, refunded_cents. */
  revenue(): SQL;
  /** Account number the networks know, as SQL for the given user ID. */
  account(userId: SQL): SQL;
}
const runtime = globalThis as typeof globalThis & {
  __indigoPartnerReporting?: PartnerReporting;
  __indigoPartnerReportingJob?: boolean;
};

export function registerPartnerReporting(
  db: DrizzleDB,
  options: PartnerReporting
) {
  runtime.__indigoPartnerReporting = options;
  if (runtime.__indigoPartnerReportingJob) return;
  runtime.__indigoPartnerReportingJob = true;
  registerCronJob({
    name: 'partner-network-reports',
    pattern: '*/2 * * * *',
    handler: async () => {
      const current = runtime.__indigoPartnerReporting;
      if (!current) return;
      const totals = await reportPartnerEvents(db, current);
      if (totals.failed) log.warn('Partner reports failed', totals);
    },
  });
}

/** A link names a partner directly, or a network that identifies the visit by a click token. */
const touches = sql`
  SELECT t.user_id,
    coalesce(nullif(btrim(t.ref_code),''),nullif(t.extra->>'fpr',''),
      CASE WHEN t.extra->>'click_id' IS NOT NULL THEN left('crakrevenue:'||coalesce(t.utm_source,'unknown'),255)
           WHEN t.extra->>'binomid' IS NOT NULL THEN left('binom:'||coalesce(t.utm_source,'unknown'),255) END) AS code,
    CASE WHEN nullif(btrim(t.ref_code),'') IS NULL AND nullif(t.extra->>'fpr','') IS NULL
      THEN CASE WHEN t.extra->>'click_id' IS NOT NULL THEN 'crakrevenue' ELSE 'binom' END END AS network,
    coalesce(t.extra->>'click_id',t.extra->>'binomid') AS click,
    t.extra->>'offer_id' AS offer_id
  FROM public.saas_user_acquisitions t
  WHERE t.utm_source IS DISTINCT FROM 'member-invite'
    AND NOT EXISTS(SELECT 1 FROM public.saas_affiliates a WHERE a.code=t.ref_code)`;

/** Collects new events, then sends what is due. Safe to run on several servers. */
export async function reportPartnerEvents(
  db: DrizzleDB,
  options: PartnerReporting
) {
  const totals = { queued: 0, sent: 0, skipped: 0, failed: 0 };
  const networks = options.networks();
  if (!options.enabled() || !networks.length) return totals;
  // The short windows keep a later activation from reporting the past.
  const rows = await db.execute<{ kind: string }>(sql`
    WITH touch AS MATERIALIZED (${touches}), events AS (
      SELECT u.id AS user_id,k.kind,'' AS reference,NULL::int AS amount_cents,NULL::text AS currency,false AS rebill,NULL::text AS plan,u.registered_at AS at
      FROM "user" u CROSS JOIN (VALUES('signup'),('verified')) k(kind)
      WHERE u.identity_origin='native' AND NOT u.is_anonymous AND u.registered_at>now() AT TIME ZONE 'UTC'-interval '2 days'
        AND (k.kind='signup' OR u.email_verified)
      UNION ALL
      SELECT p.user_id,p.kind,p.reference,p.amount_cents,p.currency,p.rebill,p.plan,p.at FROM (${options.payments()}) p
      WHERE p.at>now() AT TIME ZONE 'UTC'-interval '7 days'
        AND (p.kind='sale' OR EXISTS(SELECT 1 FROM public.saas_partner_events s
          WHERE s.user_id=p.user_id AND s.kind='sale' AND s.reference=p.reference AND s.status='sent'))
    ), found AS (
      SELECT e.*,t.code,t.network,t.offer_id FROM events e JOIN touch t USING(user_id) WHERE t.code IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM public.saas_partner_events s WHERE s.user_id=e.user_id AND s.kind=e.kind AND s.reference=e.reference)
      ORDER BY e.at LIMIT 1000
    ), codes AS (
      INSERT INTO public.saas_partner_codes(code,network,offer_id)
      SELECT DISTINCT ON(code) code,network,offer_id FROM found ORDER BY code,at ON CONFLICT(code) DO NOTHING RETURNING code
    )
    INSERT INTO public.saas_partner_events(user_id,kind,reference,code,network,amount_cents,currency,rebill,plan)
    SELECT f.user_id,f.kind,f.reference,f.code,f.network,f.amount_cents,f.currency,f.rebill,f.plan FROM found f
    ON CONFLICT DO NOTHING RETURNING kind`);
  totals.queued = rows.length;
  for (let index = 0; index < 500; index++) {
    const result = await sendNext(db, options, networks);
    if (!result) break;
    totals[result]++;
  }
  return totals;
}

interface DueEvent extends Record<string, unknown> {
  user_id: string;
  kind: 'signup' | 'verified' | 'sale' | 'refund';
  reference: string;
  code: string;
  network: string | null;
  amount_cents: number | null;
  rebill: boolean;
  plan: string | null;
  attempts: number;
  account: string | null;
  country: string | null;
  known: string | null;
  offer_id: string | null;
  click: string | null;
  touched: boolean;
}
async function sendNext(
  db: DrizzleDB,
  options: PartnerReporting,
  networks: readonly PartnerNetwork[]
) {
  // The next attempt is planned before sending, so a crash repeats late instead of at once.
  const [event] = await db.execute<DueEvent>(sql`
    WITH due AS (
      SELECT e.user_id,e.kind,e.reference FROM public.saas_partner_events e
      WHERE e.status='queued' AND e.next_at<=now() AT TIME ZONE 'UTC'
        AND (e.kind='signup' OR NOT EXISTS(SELECT 1 FROM public.saas_partner_events s
          WHERE s.user_id=e.user_id AND s.kind='signup' AND s.status='queued'))
      ORDER BY e.next_at,e.created_at LIMIT 1 FOR UPDATE SKIP LOCKED
    ), claimed AS (
      UPDATE public.saas_partner_events e SET attempts=e.attempts+1,
        next_at=now() AT TIME ZONE 'UTC'+least(power(2,e.attempts),64)*interval '5 minutes'
      FROM due WHERE e.user_id=due.user_id AND e.kind=due.kind AND e.reference=due.reference RETURNING e.*
    )
    SELECT c.*,${options.account(sql`c.user_id`)} AS account,u.country,p.network AS known,
      coalesce(t.offer_id,p.offer_id) AS offer_id,t.click,t.user_id IS NOT NULL AS touched
    FROM claimed c JOIN "user" u ON u.id=c.user_id JOIN public.saas_partner_codes p ON p.code=c.code
    LEFT JOIN (${touches}) t ON t.user_id=c.user_id`);
  if (!event) return null;
  const name = event.network ?? event.known;
  const network = name
    ? networks.find((item) => item.name === name)
    : networks.find((item) => item.claims);
  let result: PartnerResult;
  if (!event.touched)
    result = { status: 'skipped', reason: 'The account was erased' };
  else if (!network)
    result = { status: 'skipped', reason: 'This network is not set up' };
  else
    result = await network
      .send({
        kind: event.kind,
        account: event.account ?? event.user_id,
        click: event.click ?? event.code,
        reference: event.reference,
        amountCents: event.amount_cents ?? 0,
        rebill: event.rebill,
        plan: event.plan ?? 'unknown',
        offerId: event.offer_id,
        country: event.country,
      })
      .catch((): PartnerResult => ({
        status: 'failed',
        reason: 'Unexpected answer',
        final: false,
      }));
  const over =
    result.status !== 'failed' || result.final || event.attempts >= ATTEMPTS;
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      UPDATE public.saas_partner_events SET status=${over ? result.status : 'queued'},network=${network?.name ?? name},
        error=${result.status === 'sent' ? null : result.reason}
      WHERE user_id=${event.user_id} AND kind=${event.kind} AND reference=${event.reference} AND status='queued'`);
    if (result.status === 'sent' && network && !event.known)
      await tx.execute(
        sql`UPDATE public.saas_partner_codes SET network=${network.name} WHERE code=${event.code} AND network IS NULL`
      );
  });
  return result.status;
}

// ─── Staff ───────────────────────────────────────────────────────────────────

export const partnerListInput = z.strictObject({
  search: z.string().trim().max(255).optional(),
  startDate: z.iso.date().optional(),
  endDate: z.iso.date().optional(),
  page: z.number().int().min(1).max(1000).default(1),
});
const money = z.array(
  z.object({
    currency: z.string(),
    cents: z.coerce.number(),
    refunded: z.coerce.number(),
  })
);

/** Codes with their members, payments and reports. The dates choose when members joined. */
export async function listPartnerCodes(
  tx: DbClient,
  input: z.output<typeof partnerListInput>
) {
  const options = runtime.__indigoPartnerReporting;
  if (!options) return null;
  const joined = sql`${input.startDate ? sql`AND t.captured_at>=${input.startDate}::date` : sql``}
    ${input.endDate ? sql`AND t.captured_at<${input.endDate}::date+1` : sql``}`;
  const rows = await tx.execute<{
    code: string;
    network: string | null;
    members: number;
    buyers: number;
    money: unknown;
    sent: number;
    waiting: number;
    failed: number;
    last_error: string | null;
  }>(sql`
    WITH page AS MATERIALIZED (
      SELECT p.code,p.network,count(t.user_id)::int AS members FROM public.saas_partner_codes p
      LEFT JOIN public.saas_user_acquisitions t ON t.ref_code=p.code ${joined}
      WHERE ${input.search ? sql`strpos(lower(p.code),lower(${input.search}))>0 OR p.network=lower(${input.search})` : sql`true`}
      GROUP BY p.code ORDER BY members DESC,p.code LIMIT ${PAGE + 1} OFFSET ${(input.page - 1) * PAGE}
    ), paid AS (
      SELECT page.code,r.currency,count(DISTINCT r.user_id) AS buyers,sum(r.amount_cents) AS cents,sum(r.refunded_cents) AS refunded
      FROM page JOIN public.saas_user_acquisitions t ON t.ref_code=page.code ${joined}
      JOIN (${options.revenue()}) r ON r.user_id=t.user_id GROUP BY page.code,r.currency
    )
    SELECT page.*,coalesce(m.buyers,0)::int AS buyers,coalesce(m.money,'[]') AS money,
      coalesce(e.sent,0)::int AS sent,coalesce(e.waiting,0)::int AS waiting,coalesce(e.failed,0)::int AS failed,e.last_error
    FROM page LEFT JOIN LATERAL (
      SELECT sum(buyers) AS buyers,jsonb_agg(jsonb_build_object('currency',upper(currency),'cents',cents,'refunded',refunded) ORDER BY currency) AS money
      FROM paid WHERE paid.code=page.code
    ) m ON true LEFT JOIN LATERAL (
      SELECT count(*) FILTER(WHERE status='sent') AS sent,count(*) FILTER(WHERE status='queued') AS waiting,
        count(*) FILTER(WHERE status='failed') AS failed,max(error) FILTER(WHERE status='failed') AS last_error
      FROM public.saas_partner_events WHERE code=page.code
    ) e ON true ORDER BY page.members DESC,page.code`);
  return {
    networks: options.networks().map((network) => network.name),
    enabled: options.enabled(),
    more: rows.length > PAGE,
    items: rows.slice(0, PAGE).map(({ last_error, ...row }) => ({
      ...row,
      money: money.parse(row.money),
      lastError: last_error,
    })),
  };
}

/** Repeats refused reports of one code, for example after an offer was added. */
export async function retryPartnerReports(
  db: DrizzleDB,
  staffId: string,
  code: string
) {
  const options = runtime.__indigoPartnerReporting;
  if (!options?.enabled())
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Reports to partner networks are switched off',
    });
  return db.transaction(async (tx) => {
    const rows = await tx.execute(sql`
      UPDATE public.saas_partner_events SET status='queued',attempts=0,next_at=now() AT TIME ZONE 'UTC'
      WHERE code=${code} AND status='failed' RETURNING kind`);
    if (!rows.length)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Nothing failed for this partner',
      });
    await tx.insert(cmsAuditLog).values({
      userId: staffId,
      action: 'partner.retryReports',
      entityType: 'partner_code',
      entityId: code,
      metadata: { reports: rows.length },
    });
    return { reports: rows.length };
  });
}
