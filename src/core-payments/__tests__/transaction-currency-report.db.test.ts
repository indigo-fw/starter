import {
  getRecentTransactionsWithOrg,
  getRevenueOverTime,
  getTransactionRevenue,
} from '../lib/transaction-service';
import { saasPaymentTransactions as payments } from '../schema/payments';
import { TransactionStatus as Status } from '../types/payment';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(url.hostname);
  expect(url.pathname).toMatch(/^\/indigo_test_[a-z0-9_]+$/);
});
afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});
async function fixture(run: (org: string) => Promise<void>) {
  const id = crypto.randomUUID();
  await db.insert(organization).values({
    id,
    name: 'Report test',
    slug: 'test-' + id,
    createdAt: new Date(),
  });
  try {
    await run(id);
  } finally {
    await db.delete(organization).where(eq(organization.id, id));
  }
}
it('keeps normalized currencies separate, excludes reversals and filters all payment views by creation time', async () =>
  fixture(async (organizationId) => {
    const from = '2084-09-11T00:00:00.000Z',
      to = '2084-09-12T23:59:59.999Z';
    const payment = {
      organizationId,
      providerId: 'synthetic',
      createdAt: new Date(from),
      amountCents: 100,
      status: Status.SUCCESSFUL,
      currency: 'USD',
    };
    await db.insert(payments).values([
      payment,
      { ...payment, currency: 'usd', amountCents: 55 },
      { ...payment, currency: 'EUR', amountCents: 901 },
      {
        ...payment,
        currency: 'eur',
        amountCents: 305,
        createdAt: new Date(to),
      },
      { ...payment, status: Status.REFUNDED },
      { ...payment, status: Status.PARTIALLY_REFUNDED },
      { ...payment, status: Status.FAILED },
      { ...payment, transactionType: 'refund' },
      { ...payment, status: Status.PENDING },
      { ...payment, createdAt: new Date(Date.parse(from) - 1) },
      { ...payment, createdAt: new Date(Date.parse(to) + 1) },
    ]);
    expect(await getTransactionRevenue(Status.SUCCESSFUL, from, to)).toEqual([
      { currency: 'eur', cents: 1206 },
      { currency: 'usd', cents: 155 },
    ]);
    expect(await getRevenueOverTime(from, to)).toEqual([
      { date: '2084-09-11', currency: 'eur', revenue: 901, count: 1 },
      { date: '2084-09-11', currency: 'usd', revenue: 155, count: 2 },
      { date: '2084-09-12', currency: 'eur', revenue: 305, count: 1 },
    ]);
    expect(await getRecentTransactionsWithOrg(10, from, to)).toHaveLength(9);
  }));
it('does not silently drop later payments after 365 active days', async () =>
  fixture(async (organizationId) => {
    const start = Date.parse('2087-01-01T00:00:00Z');
    await db.insert(payments).values(
      Array.from({ length: 368 }, (_, i) => ({
        organizationId,
        providerId: 'synthetic',
        createdAt: new Date(start + i * 86400000),
        status: Status.SUCCESSFUL,
        amountCents: 100,
        currency: 'EUR',
      }))
    );
    const rows = await getRevenueOverTime(
      new Date(start).toISOString(),
      new Date(start + 368 * 86400000).toISOString()
    );
    expect(rows).toHaveLength(368);
    expect(rows.at(-1)).toMatchObject({ currency: 'eur', revenue: 100 });
  }));

it.each(['full', 'pseudonymize'] as const)(
  'redacts personal payment names at the %s request without hiding amounts',
  async (mode) =>
    fixture(async (organizationId) => {
      const id = crypto.randomUUID();
      await db.insert(user).values({
        id,
        name: 'Synthetic owner',
        email: id + '@example.invalid',
      });
      try {
        await db.insert(member).values({
          id: crypto.randomUUID(),
          userId: id,
          organizationId,
          role: 'owner',
        });
        const point = '2088-09-11T00:00:00.000Z';
        await db.insert(payments).values({
          organizationId,
          providerId: 'synthetic',
          createdAt: new Date(point),
          amountCents: 123,
          status: Status.SUCCESSFUL,
          currency: 'EUR',
        });
        const report = async () =>
          (await getRecentTransactionsWithOrg(10, point, point)).find(
            (row) => row.organizationId === organizationId
          );
        expect(await report()).toMatchObject({
          orgName: 'Report test',
          amountCents: 123,
        });
        await blockUserWrites(db, id, {
          mode,
          mayResume: false,
          authorize: async () => {},
        });
        expect(await report()).toMatchObject({
          orgName: null,
          amountCents: 123,
          organizationId,
        });
      } finally {
        await db.delete(user).where(eq(user.id, id));
        await db.delete(userWriteFences).where(eq(userWriteFences.userId, id));
      }
    })
);
