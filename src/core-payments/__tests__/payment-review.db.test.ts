import { recordPaymentReview } from '../lib/payment-review';
import { paymentInbox, reviewPaymentNotice } from '../lib/review-inbox';
import type { WebhookEvent } from '../types/payment';
import { eq } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { expect, it } from 'vitest';

import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import { Role } from '@/core/policy';
import * as schema from '@/server/db/schema';
import { cmsAuditLog } from '@/server/db/schema/audit';
import { session, user } from '@/server/db/schema/auth';

it('retains independent cumulative observations, isolates accounts and refuses changed duplicates', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable local database required');
  const client = createPostgresClient(url.href, { max: 4, onnotice: () => {} });
  const db = drizzle(client, { schema });
  const eventId = crypto.randomUUID(),
    charge = 'ch_' + crypto.randomUUID(),
    account = 'acct_' + crypto.randomUUID().replaceAll('-', '');
  const input = {
    eventId,
    accountScope: account,
    environment: 'test' as const,
    kind: 'charge.refunded' as const,
    occurred: 1793491200,
    charge,
    payment: 'pi_one',
    currency: 'USD',
    amount: 140,
    original: 900,
  };
  function save(reviewNotice: NonNullable<WebhookEvent['reviewNotice']>) {
    return recordPaymentReview(
      db,
      {
        type: 'payment.review',
        reviewNotice,
        providerData: {
          _eventType: reviewNotice.kind,
          _eventId: reviewNotice.eventId,
        },
      },
      reviewNotice.eventId
    );
  }
  const uid = crypto.randomUUID(),
    sid = crypto.randomUUID();
  const ctx = {
    db,
    headers: new Headers(),
    session: { user: { id: uid, role: Role.SUPERADMIN }, session: { id: sid } },
  };
  try {
    await db.insert(user).values({
      id: uid,
      name: 'Synthetic',
      email: uid + '@example.invalid',
      role: Role.SUPERADMIN,
      ...nativeUserLifecycleFields(false),
    });
    await db.insert(session).values({
      id: sid,
      userId: uid,
      token: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 3600000),
    });
    await Promise.all([save(input), save(input), save(input)]);
    await expect(save({ ...input, amount: 160 })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(save({ ...input, payment: null })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await save({ ...input, environment: 'live' });
    await save({ ...input, accountScope: 'platform' });
    await save({ ...input, eventId: crypto.randomUUID(), amount: 200 });
    await save({
      eventId: crypto.randomUUID(),
      accountScope: account,
      environment: 'test',
      kind: 'charge.dispute.created',
      occurred: input.occurred,
      charge,
      payment: null,
      currency: 'USD',
      amount: 500,
      dispute: 'dp_example',
      status: 'needs_response',
    });
    const rows = await db.execute<{ total: number; open: number }>(
      sql`SELECT count(*)::int total,count(*) filter(where acknowledged_at IS NULL)::int AS open FROM public.saas_payment_reviews WHERE charge_id=${charge}`
    );
    expect(rows[0]).toMatchObject({ total: 5, open: 5 });
    const query = {
      browserId: sid,
      charge,
      acknowledged: false,
      environment: 'test' as const,
    };
    await expect(
      paymentInbox(ctx, { ...query, browserId: crypto.randomUUID() })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const page = await paymentInbox(ctx, query);
    expect(page.browserId).toBe(sid);
    expect(page.items).toHaveLength(4);
    expect(
      (await paymentInbox(ctx, { ...query, environment: 'live' })).items
    ).toHaveLength(1);
    const notice = page.items.find(
      (item) => item.event === eventId && item.account === account
    );
    if (!notice) throw Error('Missing fixture');
    const decision = {
      browserId: page.browserId,
      id: notice.id,
      revision: 0,
      acknowledged: true,
      environment: 'test' as const,
    };
    const denied = { code: 'FORBIDDEN' };
    await expect(
      reviewPaymentNotice(ctx, { ...decision, browserId: crypto.randomUUID() })
    ).rejects.toMatchObject(denied);
    for (const headers of [
      new Headers({ 'x-api-key': 'synthetic' }),
      new Headers({ authorization: 'Bearer synthetic' }),
    ]) {
      await expect(
        paymentInbox({ ...ctx, headers }, query)
      ).rejects.toMatchObject(denied);
      await expect(
        reviewPaymentNotice({ ...ctx, headers }, decision)
      ).rejects.toMatchObject(denied);
    }
    await expect(
      reviewPaymentNotice(ctx, { ...decision, environment: 'live' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const race = await Promise.allSettled([
      reviewPaymentNotice(ctx, decision),
      reviewPaymentNotice(ctx, decision),
    ]);
    expect(race.filter((row) => row.status === 'fulfilled')).toHaveLength(1);
    expect(race.filter((row) => row.status === 'rejected')).toHaveLength(1);
    await save(input);
    expect(
      (await paymentInbox(ctx, { ...query, acknowledged: true })).items
    ).toMatchObject([
      { id: notice.id, revision: 1, amount: 140, original: 900 },
    ]);
    expect((await paymentInbox(ctx, query)).items).toHaveLength(3);
    await reviewPaymentNotice(ctx, {
      ...decision,
      acknowledged: false,
      revision: 1,
    });
    await expect(reviewPaymentNotice(ctx, decision)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(
      (
        await db
          .select()
          .from(cmsAuditLog)
          .where(eq(cmsAuditLog.userId, uid))
          .limit(3)
      )
        .map((row) => row.action)
        .sort()
    ).toEqual(['billing.notice.reopened', 'billing.notice.reviewed']);
    await db.update(user).set({ role: Role.USER }).where(eq(user.id, uid));
    await expect(paymentInbox(ctx, query)).rejects.toMatchObject(denied);
    await expect(
      reviewPaymentNotice(ctx, { ...decision, revision: 2 })
    ).rejects.toMatchObject(denied);
    await db
      .update(user)
      .set({ role: Role.SUPERADMIN })
      .where(eq(user.id, uid));
    for (let i = 0; i < 18; i++)
      await save({ ...input, eventId: crypto.randomUUID() });
    const first = await paymentInbox(ctx, query);
    expect(first.items).toHaveLength(20);
    expect(first.next).toBeTruthy();
    const second = await paymentInbox(ctx, { ...query, after: first.next });
    expect(second.items).toHaveLength(2);
    expect(second.next).toBeUndefined();
    expect(
      new Set([...first.items, ...second.items].map((r) => r.id)).size
    ).toBe(22);
    await db.delete(session).where(eq(session.id, sid));
    await expect(paymentInbox(ctx, query)).rejects.toMatchObject(denied);
    await expect(
      reviewPaymentNotice(ctx, { ...decision, revision: 2 })
    ).rejects.toMatchObject(denied);
  } finally {
    await db.execute(
      sql`DELETE FROM public.saas_payment_event_routes WHERE provider_event_id IN (SELECT provider_event_id FROM public.saas_payment_reviews WHERE charge_id=${charge})`
    );
    await db.delete(cmsAuditLog).where(eq(cmsAuditLog.userId, uid));
    await db.delete(user).where(eq(user.id, uid));
    await db.execute(
      sql`DELETE FROM public.saas_payment_reviews WHERE charge_id=${charge}`
    );
    await client.end({ timeout: 5 });
  }
});
