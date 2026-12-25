import { notificationsRouter } from '../notifications';
import { drizzle } from 'drizzle-orm/postgres-js';
import { expect, it, vi } from 'vitest';

import { createPostgresClient } from '@/core/lib/infra/postgres';
import { Role } from '@/core/policy';

vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/core/lib/infra/redis', () => ({ getRedis: () => null }));
vi.mock('@/core/lib/api/trpc-rate-limit', () => ({ applyRateLimit: vi.fn() }));

it('pages through equal instants and microseconds without exposing expired or other account notifications', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable database required');
  const client = createPostgresClient(url.href, { max: 1, onnotice: () => {} });
  try {
    await client.unsafe(
      'CREATE TEMP TABLE saas_notifications (LIKE public.saas_notifications INCLUDING ALL)'
    );
    await client.unsafe(`INSERT INTO pg_temp.saas_notifications(id,user_id,title,body,created_at,read,expires_at) VALUES
 ('z','owner','A','a','2026-04-04 10:11:12.123456',false,null),
 ('x','owner','B','b','2026-04-04 10:11:12.123456',true,null),
 ('y','owner','C','c','2026-04-04 10:11:12.123455',false,null),
 ('a','owner','D','d','2026-04-04 10:11:12.123000',false,null),
 ('other','foreign','E','e','2026-04-04 10:11:12.123457',false,null),
 ('expired','owner','F','f','2026-04-04 10:11:12.123458',false,now()-interval '1 minute')`);
    // Expiration is timestamptz. Cursor and session timestamps are stored as UTC without a zone.
    await client.unsafe("SET TIME ZONE 'America/New_York'");
    const inbox = { owner: 'owner', browserId: 'active' };
    await client.unsafe(
      `CREATE TEMP TABLE "session" (LIKE public."session" INCLUDING ALL)`
    );
    await client.unsafe(
      `INSERT INTO pg_temp."session"(id,user_id,token,expires_at) VALUES ('active','owner','fixture',(now() AT TIME ZONE 'UTC')+interval '1 hour')`
    );
    const caller = notificationsRouter.createCaller({
      session: {
        session: { id: inbox.browserId },
        user: { id: 'owner', role: Role.USER, emailVerified: true },
      },
      headers: new Headers(),
      activeOrganizationId: null,
      db: drizzle(client),
    } as Parameters<typeof notificationsRouter.createCaller>[0]);
    const first = await caller.list({ inbox, limit: 1 });
    expect(first.items.map((n) => n.id)).toEqual(['z']);
    expect(first.items[0]).not.toHaveProperty('cursorTime');
    expect(first.nextCursor).toBe('2026-04-04T10:11:12.123456Z|z');
    await client.unsafe("DELETE FROM pg_temp.saas_notifications WHERE id='z'");
    const second = await caller.list({
      inbox,
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(second.items.map((n) => n.id)).toEqual(['x']);
    const rest = await caller.list({
      inbox,
      limit: 2,
      cursor: second.nextCursor,
    });
    expect(rest.items.map((n) => n.id)).toEqual(['y', 'a']);
    expect(rest.nextCursor).toBeUndefined();
    expect(
      (await caller.list({ inbox, unreadOnly: true })).items.map((n) => n.id)
    ).toEqual(['y', 'a']);
    expect(
      (
        await caller.list({ inbox, cursor: '2026-04-04T10:11:12.123Z|b' })
      ).items.map((n) => n.id)
    ).toEqual(['a']);
    for (const cursor of [
      'garbage',
      '2026-02-31T10:11:12.123Z|id',
      '2026-01-01T10:11:12.123Z|',
      '2026-01-01T10:11:12.123Z|id|bad',
    ]) {
      await expect(caller.list({ inbox, cursor })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    }
    await expect(caller.list({ inbox, limit: 1.5 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(await caller.unreadCount({ inbox })).toBe(2);
    await client.unsafe(`CREATE FUNCTION pg_temp.expire_inbox_session() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN UPDATE pg_temp."session" SET expires_at=now()-interval '1 hour'; RETURN NEW; END $$`);
    await client.unsafe(
      `CREATE TRIGGER expire_inbox AFTER UPDATE OR DELETE ON pg_temp.saas_notifications FOR EACH ROW EXECUTE FUNCTION pg_temp.expire_inbox_session()`
    );
    await expect(caller.markAllRead({ inbox })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    await expect(caller.delete({ inbox, id: 'y' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(await caller.unreadCount({ inbox })).toBe(2);
    await client.unsafe(
      'DROP TRIGGER expire_inbox ON pg_temp.saas_notifications'
    );
    await caller.markRead({ inbox, id: 'y' });
    expect(await caller.unreadCount({ inbox })).toBe(1);
    await caller.markAllRead({ inbox });
    expect(await caller.unreadCount({ inbox })).toBe(0);
    for (const id of ['other', 'expired', 'a'])
      await caller.delete({ inbox, id });
    const rows = await client.unsafe(
      'SELECT id FROM pg_temp.saas_notifications WHERE NOT read ORDER BY id'
    );
    expect(rows.map((row) => row.id)).toEqual(['expired', 'other']);
    expect((await caller.list({ inbox })).items.map((n) => n.id)).toEqual([
      'x',
      'y',
    ]);
    await client.unsafe(
      `UPDATE pg_temp."session" SET active_organization_id='different'`
    );
    await expect(caller.list({ inbox })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  } finally {
    await client.end();
  }
});
