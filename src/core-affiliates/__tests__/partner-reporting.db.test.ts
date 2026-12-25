import type { PartnerEvent, PartnerResult } from '../lib/partner-networks';
import {
  type PartnerReporting,
  listPartnerCodes,
  partnerListInput,
  registerPartnerReporting,
  reportPartnerEvents,
  retryPartnerReports,
} from '../lib/partner-reporting';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, expect, it } from 'vitest';

import { saasUserAcquisitions } from '@/core-affiliates/schema/attributions';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import type { DrizzleDB } from '@/server/db';
import * as schema from '@/server/db/schema';

const url = new URL(process.env.DATABASE_URL ?? '');
if (
  !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
  !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
)
  throw Error('Disposable local database required');
const client = createPostgresClient(url.href, { max: 6, onnotice: () => {} });
const db: DrizzleDB = drizzle(client, { schema });
afterAll(() => client.end());

let calls: (PartnerEvent & { network: string })[] = [];
let answer: (event: PartnerEvent) => PartnerResult = () => ({ status: 'sent' });
let payments: Record<string, unknown>[] = [];
let on = true;
const network = (name: string, claims = false) => ({
  name,
  claims,
  send: async (event: PartnerEvent) => {
    calls.push({ ...event, network: name });
    return answer(event);
  },
});
const rows = () =>
  sql`SELECT * FROM jsonb_to_recordset(${JSON.stringify(payments)}::text::jsonb)
    AS p(user_id text,kind text,reference text,amount_cents int,currency text,rebill boolean,plan text,at timestamp)`;
const options: PartnerReporting = {
  enabled: () => on,
  networks: () => [network('open', true), network('crakrevenue')],
  payments: rows,
  revenue: () =>
    sql`SELECT user_id,currency,amount_cents,0 AS refunded_cents FROM (${rows()}) x WHERE kind='sale'`,
  account: (id) => sql`'n-'||${id}`,
};
const run = () => reportPartnerEvents(db, options);
const now = () => new Date().toISOString().slice(0, 19);
const due = () =>
  db.execute(sql`UPDATE saas_partner_events SET next_at='2020-01-01'`);
const events = () =>
  db.execute<{ kind: string; status: string; error: string | null }>(
    sql`SELECT kind,status,error FROM saas_partner_events ORDER BY kind`
  );

async function member(
  touch: Partial<typeof saasUserAcquisitions.$inferInsert> | null,
  values: Partial<typeof schema.user.$inferInsert> = {}
) {
  const id = randomUUID();
  await db.insert(schema.user).values({
    id,
    name: 'Member',
    email: `${id}@example.invalid`,
    ...nativeUserLifecycleFields(false),
    ...values,
  });
  if (touch)
    await db.insert(saasUserAcquisitions).values({ userId: id, ...touch });
  return id;
}
const sale = (user_id: string, reference = 'pay-1', more = {}) => ({
  user_id,
  kind: 'sale',
  reference,
  amount_cents: 1999,
  currency: 'usd',
  rebill: false,
  plan: 'gold',
  at: now(),
  ...more,
});

beforeEach(async () => {
  await db.execute(
    sql`TRUNCATE saas_partner_events,saas_partner_codes,saas_user_acquisitions,saas_affiliates CASCADE`
  );
  calls = [];
  payments = [];
  on = true;
  answer = () => ({ status: 'sent' });
});

it('reports each native event once and never the past or other channels', async () => {
  const id = await member({ refCode: 'partner' }, { emailVerified: true });
  await member(null);
  await member({ utmSource: 'member-invite' });
  await member({ utmSource: 'newsletter' });
  const old = new Date(Date.now() - 5 * 86400000);
  await member({ refCode: 'partner' }, { registeredAt: old, createdAt: old });
  await member(
    { refCode: 'partner' },
    { identityOrigin: 'imported', registeredAt: null, registrationId: null }
  );
  const owner = await member(null);
  await db.execute(
    sql`INSERT INTO saas_affiliates(id,user_id,code) VALUES ('a',${owner},'own-partner')`
  );
  await member({ refCode: 'own-partner' });
  payments = [
    sale(id),
    sale(id, 'pay-old', { at: '2020-01-01T00:00:00' }),
    { ...sale(id, 'pay-other'), kind: 'refund' },
  ];
  expect(await run()).toMatchObject({ queued: 3, sent: 3 });
  expect(calls[0]?.kind).toBe('signup');
  expect(calls.map((call) => call.kind).sort()).toEqual([
    'sale',
    'signup',
    'verified',
  ]);
  expect(calls.every((call) => call.account === `n-${id}`)).toBe(true);
  expect(calls.find((call) => call.kind === 'sale')).toMatchObject({
    click: 'partner',
    amountCents: 1999,
    reference: 'pay-1',
    network: 'open',
  });
  payments.push({ ...sale(id), kind: 'refund' });
  await due();
  expect(await run()).toMatchObject({ queued: 1, sent: 1 });
  await due();
  expect(await run()).toMatchObject({ queued: 0, sent: 0 });
  const [code] = await db.execute(
    sql`SELECT network FROM saas_partner_codes WHERE code='partner'`
  );
  expect(code).toEqual({ network: 'open' });
});

it('sends a click token to its own network only', async () => {
  await member({
    utmSource: '24118',
    extra: { click_id: 'token-1', offer_id: '10403' },
  });
  await member({ extra: { binomid: 'token-2' } });
  expect(await run()).toMatchObject({ sent: 1, skipped: 1 });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    network: 'crakrevenue',
    click: 'token-1',
    offerId: '10403',
  });
  expect(
    await db.execute(sql`SELECT code FROM saas_partner_codes ORDER BY code`)
  ).toMatchObject([{ code: 'binom:unknown' }, { code: 'crakrevenue:24118' }]);
});

it('holds a sale until the signup is known, repeats outages and stops at a refusal', async () => {
  const id = await member({ refCode: 'partner' });
  payments = [sale(id)];
  answer = () => ({ status: 'failed', reason: 'No answer', final: false });
  expect(await run()).toMatchObject({ failed: 1, sent: 0 });
  expect(calls).toHaveLength(1);
  // Not due yet, so an outage does not turn into a storm of requests.
  await run();
  expect(calls).toHaveLength(1);
  await due();
  answer = (event) =>
    event.kind === 'sale'
      ? { status: 'failed', reason: 'HTTP 404', final: true }
      : { status: 'sent' };
  await run();
  await due();
  await run();
  expect(await events()).toMatchObject([
    { kind: 'sale', status: 'failed', error: 'HTTP 404' },
    { kind: 'signup', status: 'sent', error: null },
  ]);
  expect(calls.filter((call) => call.kind === 'sale')).toHaveLength(1);
});

it('sends nothing while switched off, and one server claims each event', async () => {
  await member({ refCode: 'partner' });
  on = false;
  expect(await run()).toMatchObject({ queued: 0 });
  on = true;
  await Promise.all([run(), run(), run()]);
  expect(calls).toHaveLength(1);
});

it('shows staff every code and repeats failures with an audit entry', async () => {
  registerPartnerReporting(db, options);
  const staff = await member(null);
  const id = await member({ refCode: 'partner' });
  payments = [sale(id)];
  answer = () => ({ status: 'failed', reason: 'Unknown offer', final: true });
  await run();
  await due();
  await run();
  const list = await listPartnerCodes(db, partnerListInput.parse({}));
  expect(list?.items).toMatchObject([
    {
      code: 'partner',
      members: 1,
      buyers: 1,
      failed: 2,
      lastError: 'Unknown offer',
      money: [{ currency: 'USD', cents: 1999, refunded: 0 }],
    },
  ]);
  expect(JSON.stringify(list)).not.toContain(id);
  answer = () => ({ status: 'sent' });
  expect(await retryPartnerReports(db, staff, 'partner')).toEqual({
    reports: 2,
  });
  await due();
  await run();
  expect(await events()).toMatchObject([
    { status: 'sent' },
    { status: 'sent' },
  ]);
  await expect(retryPartnerReports(db, staff, 'partner')).rejects.toMatchObject(
    { code: 'CONFLICT' }
  );
  expect(
    await db.execute(
      sql`SELECT entity_id,metadata->>'reports' n FROM cms_audit_log WHERE action='partner.retryReports'`
    )
  ).toMatchObject([{ entity_id: 'partner', n: '2' }]);
  on = false;
  await expect(retryPartnerReports(db, staff, 'partner')).rejects.toMatchObject(
    { code: 'PRECONDITION_FAILED' }
  );
});
