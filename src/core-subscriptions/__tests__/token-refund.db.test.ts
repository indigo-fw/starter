import { clearBillingConfig } from '../lib/billing-config';
import { readRecordedDebit } from '../lib/recorded-debit';
import { expireDueTokenLots } from '../lib/token-service';
import {
  addTokens,
  deductTokens,
  expirePlanTokens,
  getTokenBalanceRecord,
  refundRecordedTokenDebit,
  refundTokenDebit,
} from '../lib/token-service';
import { saasTokenLots, saasTokenTransactions } from '../schema/subscriptions';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { type PostgresJsDatabase, drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { clearHooks, registerHook } from '@/core/lib/module/module-hooks';
import * as databaseSchema from '@/server/db/schema';

const state = vi.hoisted(() => ({
  db: undefined as PostgresJsDatabase<typeof databaseSchema> | undefined,
}));
vi.mock('@/server/db', () => ({
  get db() {
    if (!state.db) throw new Error('Missing isolated DB');
    return state.db;
  },
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
let admin: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const schema = 'indigo_refund_test_' + crypto.randomUUID().replaceAll('-', '');
function db() {
  if (!state.db) throw new Error('Missing DB');
  return state.db;
}
beforeAll(async () => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Isolated local DB required');
  const url = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    (!/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname) &&
      process.env.INDIGO_TEST_DATABASE !== url.pathname.slice(1))
  )
    throw new Error('Isolated local DB required');
  admin = postgres(raw, { max: 1 });
  await admin.unsafe('CREATE SCHEMA "' + schema + '"');
  for (const table of [
    'organization',
    'saas_token_balances',
    'saas_token_lots',
    'saas_token_transactions',
    'saas_task_queue',
  ])
    await admin.unsafe(
      'CREATE TABLE "' +
        schema +
        '".' +
        table +
        ' (LIKE public.' +
        table +
        ' INCLUDING ALL)'
    );
  client = postgres(raw, { max: 4, connection: { search_path: schema } });
  state.db = drizzle(client, { schema: databaseSchema });
});
beforeEach(() => {
  clearBillingConfig();
  vi.useRealTimers();
});
afterAll(async () => {
  vi.useRealTimers();
  await client?.end();
  if (admin && /^indigo_refund_test_[0-9a-f]{32}$/.test(schema)) {
    await admin.unsafe('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
async function fixture(plan = 0, purchased = 100, expiresAt?: Date) {
  const org = crypto.randomUUID(),
    id = crypto.randomUUID();
  if (plan)
    await addTokens(org, plan, 'grant', undefined, {
      bucket: 'plan',
      expiresAt,
    });
  if (purchased) await addTokens(org, purchased, 'purchase');
  return {
    org,
    id,
    metadata: { billingDebitId: id, responseRequestId: crypto.randomUUID() },
  };
}
async function reversal(id: string) {
  return db()
    .select()
    .from(saasTokenTransactions)
    .where(eq(saasTokenTransactions.reversesTransactionId, id))
    .limit(2);
}

describe('Exact debit refunds with real PostgreSQL transactions', () => {
  it('preserves earliest-expiry allocation across multiple lots', async () => {
    const f = await fixture(0, 20);
    const early = new Date(Date.now() + 60_000),
      late = new Date(Date.now() + 600_000);
    await addTokens(f.org, 30, 'late', undefined, {
      bucket: 'plan',
      expiresAt: late,
    });
    await addTokens(f.org, 10, 'early', undefined, {
      bucket: 'plan',
      expiresAt: early,
    });
    await deductTokens(f.org, 25, 'usage', undefined, { transactionId: f.id });
    await refundTokenDebit(f.org, f.id, 25, 'refund');
    const lots = await db()
      .select()
      .from(saasTokenLots)
      .where(eq(saasTokenLots.organizationId, f.org))
      .limit(10);
    expect(
      lots.find((x) => x.expiresAt.getTime() === early.getTime())?.remaining
    ).toBe(10);
    expect(
      lots.find((x) => x.expiresAt.getTime() === late.getTime())?.remaining
    ).toBe(30);
  });
  it('serializes concurrent duplicate reversals on independent connections', async () => {
    const f = await fixture();
    await deductTokens(f.org, 40, 'usage', undefined, { transactionId: f.id });
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        refundTokenDebit(f.org, f.id, 40, 'refund')
      )
    );
    expect(results).toEqual(Array(8).fill(100));
    expect(await reversal(f.id)).toHaveLength(1);
    expect(await getTokenBalanceRecord(f.org)).toMatchObject({ balance: 100 });
  });
  it('does not resurrect a plan grant reset while all its tokens were in flight', async () => {
    const f = await fixture(30, 100);
    await deductTokens(f.org, 50, 'usage', undefined, { transactionId: f.id });
    expect(await expirePlanTokens(f.org)).toBe(0);
    await addTokens(f.org, 70, 'next-period', undefined, { bucket: 'plan' });
    expect(await refundTokenDebit(f.org, f.id, 50, 'refund')).toBe(170);
    expect(await getTokenBalanceRecord(f.org)).toMatchObject({
      balance: 100,
      planBalance: 70,
      planVersion: 1,
    });
    expect((await reversal(f.id))[0]?.metadata).toMatchObject({
      expiredPlanAmount: 30,
      purchasedRestored: 20,
    });
  });
  it('records a zero credit when the entire consumed lot expired during the request', async () => {
    const now = Date.now(),
      expiry = new Date(now + 60_000);
    const f = await fixture(30, 0, expiry);
    await deductTokens(f.org, 30, 'usage', undefined, { transactionId: f.id });
    vi.setSystemTime(now + 120_000);
    expect(await refundTokenDebit(f.org, f.id, 30, 'refund')).toBe(0);
    expect(await refundTokenDebit(f.org, f.id, 30, 'refund')).toBe(0);
    expect(await reversal(f.id)).toMatchObject([
      { amount: 0, metadata: { expiredPlanAmount: 30 } },
    ]);
  });
  it('expires outstanding lot remainder while restoring only the purchased share', async () => {
    const now = Date.now();
    const f = await fixture(30, 100, new Date(now + 60_000));
    await deductTokens(f.org, 50, 'usage', undefined, { transactionId: f.id });
    await addTokens(f.org, 5, 'expiring', undefined, {
      bucket: 'plan',
      expiresAt: new Date(now + 60_000),
    });
    vi.setSystemTime(now + 120_000);
    expect(await refundTokenDebit(f.org, f.id, 50, 'refund')).toBe(100);
    expect(await getTokenBalanceRecord(f.org)).toMatchObject({
      balance: 100,
      planBalance: 0,
    });
  });
  it('rejects foreign, mismatched, missing and incomplete historic debit receipts', async () => {
    const f = await fixture(),
      other = await fixture();
    await deductTokens(f.org, 40, 'usage', undefined, { transactionId: f.id });
    await expect(
      refundTokenDebit(other.org, f.id, 40, 'refund')
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(
      refundTokenDebit(f.org, f.id, 20, 'refund')
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(
      refundTokenDebit(f.org, crypto.randomUUID(), 40, 'refund')
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await db()
      .update(saasTokenTransactions)
      .set({ metadata: { planUsed: 0, purchasedUsed: 40 } })
      .where(eq(saasTokenTransactions.id, f.id));
    await expect(
      refundTokenDebit(f.org, f.id, 40, 'refund')
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await getTokenBalanceRecord(f.org)).toMatchObject({ balance: 60 });
    expect(await reversal(f.id)).toHaveLength(0);
  });
  it('rolls back buckets, lots and receipt together when the caller transaction fails', async () => {
    const f = await fixture(30, 100, new Date(Date.now() + 600_000));
    await deductTokens(f.org, 50, 'usage', undefined, { transactionId: f.id });
    await expect(
      db().transaction(async (tx) => {
        await refundTokenDebit(f.org, f.id, 50, 'refund', undefined, { tx });
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Synthetic commit failure',
        });
      })
    ).rejects.toThrow('Synthetic commit failure');
    expect(await getTokenBalanceRecord(f.org)).toMatchObject({
      balance: 80,
      planBalance: 0,
    });
    expect(await reversal(f.id)).toHaveLength(0);
    const [lot] = await db()
      .select()
      .from(saasTokenLots)
      .where(eq(saasTokenLots.organizationId, f.org))
      .limit(1);
    expect(lot?.remaining).toBe(0);
    expect(await refundTokenDebit(f.org, f.id, 50, 'refund')).toBe(130);
  });
  it('never repeats a debit when its supplied receipt ID collides', async () => {
    const f = await fixture();
    await deductTokens(f.org, 40, 'usage', undefined, { transactionId: f.id });
    await expect(
      deductTokens(f.org, 40, 'usage', undefined, { transactionId: f.id })
    ).rejects.toThrow();
    expect(await getTokenBalanceRecord(f.org)).toMatchObject({
      balance: 60,
      lifetimeUsed: 40,
    });
  });
  it('fails closed when original lot evidence was removed', async () => {
    const f = await fixture(30, 100, new Date(Date.now() + 600_000));
    await deductTokens(f.org, 50, 'usage', undefined, { transactionId: f.id });
    await db()
      .delete(saasTokenLots)
      .where(eq(saasTokenLots.organizationId, f.org));
    await expect(
      refundTokenDebit(f.org, f.id, 50, 'refund')
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await getTokenBalanceRecord(f.org)).toMatchObject({
      balance: 80,
      planBalance: 0,
    });
  });
  it('rejects duplicate lot evidence even when the forged aggregate sums match', async () => {
    const f = await fixture(30, 0, new Date(Date.now() + 600_000));
    await deductTokens(f.org, 30, 'usage', undefined, { transactionId: f.id });
    const [lot] = await db()
      .select()
      .from(saasTokenLots)
      .where(eq(saasTokenLots.organizationId, f.org))
      .limit(1);
    if (!lot) throw new Error('Missing fixture');
    const duplicate = {
      id: lot.id,
      amount: 15,
      expiresAt: lot.expiresAt.toISOString(),
    };
    await db()
      .update(saasTokenTransactions)
      .set({
        metadata: {
          refundEvidenceVersion: 1,
          planVersion: 0,
          planUsed: 30,
          purchasedUsed: 0,
          legacyPlanUsed: 0,
          lotDebits: [duplicate, duplicate],
        },
      })
      .where(eq(saasTokenTransactions.id, f.id));
    await expect(
      refundTokenDebit(f.org, f.id, 30, 'refund')
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await reversal(f.id)).toHaveLength(0);
  });
});

describe('Proof of a recorded debit', () => {
  const prove = (
    org: string,
    id: string,
    expected: Parameters<typeof readRecordedDebit>[3]
  ) => db().transaction((tx) => readRecordedDebit(tx, org, id, expected));
  it('accepts only the exact receipt and reports its reversal once it exists', async () => {
    const f = await fixture(10, 100);
    const other = await fixture();
    await deductTokens(f.org, 25, 'ai_chat', f.metadata, {
      transactionId: f.id,
    });
    const expected = { reason: 'ai_chat', metadata: f.metadata, amount: 25 };
    const read = (org = f.org, change: Partial<typeof expected> = {}) =>
      prove(org, f.id, { ...expected, ...change });
    const open = { state: 'proven', amount: 25, reversal: null };
    expect(await read()).toEqual(open);
    expect(await read(f.org, { amount: undefined })).toEqual(open);
    const before = await getTokenBalanceRecord(f.org);
    for (const attempt of [
      read(other.org),
      read(f.org, { reason: 'voice_call' }),
      read(f.org, { amount: 24 }),
      read(f.org, {
        metadata: { ...f.metadata, responseRequestId: crypto.randomUUID() },
      }),
      // Nothing to compare is no proof.
      prove(f.org, f.id, { reason: 'ai_chat', metadata: {} }),
      prove(f.org, crypto.randomUUID(), expected),
    ])
      expect(await attempt).toEqual({ state: 'missing' });
    expect(await getTokenBalanceRecord(f.org)).toEqual(before);

    await refundTokenDebit(f.org, f.id, 25, 'refund', f.metadata);
    const [row] = await reversal(f.id);
    if (!row) throw new Error('Missing reversal');
    expect(await read()).toEqual({
      ...open,
      reversal: { id: row.id, amount: 25 },
    });
    // A reversal is no debit, and it can never prove another refund.
    expect(
      await prove(f.org, row.id, {
        reason: 'refund',
        metadata: f.metadata,
      })
    ).toEqual({ state: 'missing' });
    await client`UPDATE saas_token_transactions SET metadata=jsonb_set(metadata,'{purchasedRestored}','99') WHERE id=${row.id}`;
    expect(await read()).toEqual({ state: 'unreconciled' });
    await expect(
      refundRecordedTokenDebit(f.org, f.id, expected, 'refund')
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Original reversal evidence does not reconcile',
    });
  });
});

describe('Financial policy guards inside token transactions', () => {
  it.each([
    'credit',
    'debit',
    'expire',
    'expire-lots',
    'refund',
    'recorded-refund',
  ] as const)(
    'blocks %s without changing money or ledger',
    async (operation) => {
      const f = await fixture(10, 100);
      const before = await getTokenBalanceRecord(f.org);
      const beforeLedger =
        await client`SELECT count(*)::int count FROM saas_token_transactions WHERE organization_id=${f.org}`;
      registerHook(
        'subscriptions.tokens.authorize',
        (orgId, _operation, tx) => {
          expect(orgId).toBe(f.org);
          expect(tx).not.toBe(db());
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Synthetic financial hold',
          });
        }
      );
      try {
        const invoke = {
          credit: () => addTokens(f.org, 5, 'test'),
          debit: () => deductTokens(f.org, 5, 'test'),
          expire: () => expirePlanTokens(f.org),
          'expire-lots': () => expireDueTokenLots(f.org),
          refund: () => refundTokenDebit(f.org, f.id, 5, 'test'),
          'recorded-refund': () =>
            refundRecordedTokenDebit(
              f.org,
              f.id,
              { reason: 'test', metadata: { id: f.id } },
              'test'
            ),
        }[operation];
        await expect(invoke()).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
        });
        expect(await getTokenBalanceRecord(f.org)).toEqual(before);
        expect(
          await client`SELECT count(*)::int count FROM saas_token_transactions WHERE organization_id=${f.org}`
        ).toEqual(beforeLedger);
      } finally {
        clearHooks('subscriptions.tokens.authorize');
      }
    }
  );
  it('fails closed on unavailable policy evidence without creating a wallet', async () => {
    const org = crypto.randomUUID();
    registerHook('subscriptions.tokens.authorize', () => {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Synthetic policy store unavailable',
      });
    });
    try {
      await expect(addTokens(org, 10, 'signup')).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
      });
      expect(await getTokenBalanceRecord(org)).toBeNull();
    } finally {
      clearHooks('subscriptions.tokens.authorize');
    }
  });
});
