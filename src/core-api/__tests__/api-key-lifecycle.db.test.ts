import { setApiDeps } from '../deps';
import * as keys from '../lib/api-key-service';
import { apiKeysRouter } from '../routers/api-keys';
import { sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { Role } from '@/core/policy';
import { type DrizzleDB, db } from '@/server/db';

const policy = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/core/lib/auth/session-policy', () => ({ allowsAutomation: policy }));
vi.mock('@/core/lib/infra/audit', () => ({ logAudit: vi.fn() }));
vi.mock('@/core/lib/webhooks/webhooks', () => ({ dispatchWebhook: vi.fn() }));
vi.mock('@/server/trpc', async () => {
  const { initTRPC } = await import('@trpc/server');
  const t = initTRPC
    .context<{
      db: DrizzleDB;
      session: { user: { id: string } };
      activeOrganizationId: string;
    }>()
    .create();
  return {
    createTRPCRouter: t.router,
    protectedProcedure: t.procedure,
    sectionProcedure: () => t.procedure,
    superadminProcedure: t.procedure,
  };
});

const owner = randomUUID(),
  org = randomUUID(),
  membership = randomUUID();
function local() {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable localhost database required');
}
function caller(sid?: string, headers = new Headers()) {
  // Only the route's issuer and tenant checks are under test here.
  return apiKeysRouter.createCaller({
    db,
    session: {
      user: { id: owner, role: sid ? Role.SUPERADMIN : Role.USER },
      session: { id: sid },
    },
    headers,
    activeOrganizationId: org,
  } as unknown as Parameters<typeof apiKeysRouter.createCaller>[0]);
}
const data = { name: 'Test key', scopes: [] };
beforeEach(async () => {
  local();
  policy.mockResolvedValue(true);
  setApiDeps({ resolveOrgId: async () => org });
  await db.execute(
    sql`INSERT INTO "user"(id,name,email) VALUES(${owner},'Test',${owner + '@example.invalid'})`
  );
  await db.execute(
    sql`INSERT INTO organization(id,name,slug) VALUES(${org},'Test',${org})`
  );
  await db.execute(
    sql`INSERT INTO member(id,user_id,organization_id,role) VALUES(${membership},${owner},${org},'owner')`
  );
});
afterEach(async () => {
  local();
  vi.restoreAllMocks();
  await db.execute(
    sql`DELETE FROM cms_audit_log WHERE user_id=${owner} AND action IN ('api_key.admin_revoke','api_key.admin_issue')`
  );
  await db.execute(sql`DELETE FROM organization WHERE id=${org}`);
  await db.execute(sql`DELETE FROM "user" WHERE id=${owner}`);
  await db.execute(
    sql`DELETE FROM cms_user_write_fences WHERE user_id=${owner}`
  );
});
it('limits the replacement and old key to the original expiry and rotates exactly once', async () => {
  const expiresAt = new Date(Date.now() + 900000);
  const first = await caller().create({ ...data, expiresAt });
  expect((await keys.verifyApiKey(first.key))?.organizationId).toBe(org);
  const results = await Promise.allSettled([
    caller().roll({ id: first.id }),
    caller().roll({ id: first.id }),
  ]);
  expect(results.filter((x) => x.status === 'fulfilled').length).toBe(1);
  const success = results.find((x) => x.status === 'fulfilled');
  if (!success || success.status !== 'fulfilled')
    throw Error('Missing replacement');
  expect(success.value.oldKeyExpiresAt.getTime()).toBe(expiresAt.getTime());
  expect((await keys.verifyApiKey(success.value.key))?.id).toBe(
    success.value.id
  );
  const rows = await caller().list();
  expect(rows).toHaveLength(2);
  expect(
    rows.every((x) => x.expiresAt?.getTime() === expiresAt.getTime())
  ).toBe(true);
  await caller().roll({ id: success.value.id, gracePeriodHours: 0 });
  expect(await keys.verifyApiKey(success.value.key)).toBeNull();
});
it('rolls back failure to store a replacement and refuses expired keys', async () => {
  const first = await caller().create(data);
  const duplicate = keys.generateApiKey();
  vi.spyOn(keys, 'generateApiKey').mockReturnValueOnce({
    ...duplicate,
    prefix: first.prefix,
  });
  await expect(caller().roll({ id: first.id })).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });
  expect((await caller().list()).map((r) => r.status)).toEqual(['active']);
  expect((await keys.verifyApiKey(first.key))?.id).toBe(first.id);
  await db.execute(
    sql`UPDATE saas_api_keys SET expires_at=now()-interval '1 second' WHERE id=${first.id}`
  );
  expect(await keys.verifyApiKey(first.key)).toBeNull();
  await expect(caller().roll({ id: first.id })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
  await expect(
    caller().create({ ...data, expiresAt: new Date(0) })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});
it('keeps the active key cap when two issuers compete for the last slot', async () => {
  await db.execute(sql`INSERT INTO saas_api_keys(id,organization_id,created_by,name,key_hash,prefix)
 SELECT gen_random_uuid()::text,${org},${owner},'Test',gen_random_uuid()::text,substr(gen_random_uuid()::text,1,16) FROM generate_series(1,24)`);
  const results = await Promise.allSettled([
    caller().create(data),
    caller().create(data),
  ]);
  expect(results.filter((x) => x.status === 'fulfilled').length).toBe(1);
  expect((await caller().list()).length).toBe(25);
});
it.each(['membership', 'demotion', 'duplicate', 'ban', 'fence', 'policy'])(
  'refuses use and replacement after %s',
  async (reason) => {
    const first = await caller().create(data);
    if (reason === 'membership')
      await db.execute(sql`DELETE FROM member WHERE id=${membership}`);
    if (reason === 'demotion')
      await db.execute(
        sql`UPDATE member SET role='member' WHERE id=${membership}`
      );
    if (reason === 'duplicate')
      await db.execute(
        sql`INSERT INTO member(id,user_id,organization_id,role) VALUES(${randomUUID()},${owner},${org},'member')`
      );
    if (reason === 'ban')
      await db.execute(sql`UPDATE "user" SET banned=true WHERE id=${owner}`);
    if (reason === 'fence') await blockUserWrites(db, owner);
    if (reason === 'policy') policy.mockResolvedValue(false);
    expect(await keys.verifyApiKey(first.key)).toBeNull();
    await expect(caller().roll({ id: first.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(caller().create(data)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  }
);

it('requires a current browser superadmin, exact key and organization, and one audit event for a revocation', async () => {
  const key = await caller().create(data),
    sid = randomUUID();
  const input = { id: key.id, prefix: key.prefix, organizationId: org };
  await db.execute(
    sql`INSERT INTO session(id,user_id,token,expires_at) VALUES(${sid},${owner},${randomUUID()},now()+interval '1 hour')`
  );
  await expect(caller(sid).adminRevoke(input)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await db.execute(
    sql`UPDATE "user" SET role=${Role.SUPERADMIN} WHERE id=${owner}`
  );
  for (const actor of [
    caller(),
    caller(randomUUID()),
    caller(sid, new Headers({ 'x-api-key': 'test' })),
    caller(sid, new Headers({ authorization: 'Bearer test' })),
  ])
    await expect(actor.adminRevoke(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  const admin = caller(sid);
  for (const mismatch of [
    { ...input, prefix: 'wrong' },
    { ...input, organizationId: randomUUID() },
  ])
    await expect(admin.adminRevoke(mismatch)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  const view = await admin.adminListKeys({ page: 1, pageSize: 20 });
  expect(view.canRevoke).toBe(true);
  const current = view.results.find((row) => row.id === key.id);
  expect(current?.createdBy).toBe(owner);
  expect(current).not.toHaveProperty('keyHash');
  expect(current).not.toHaveProperty('key');
  const results = await Promise.allSettled([
    admin.adminRevoke(input),
    admin.adminRevoke(input),
  ]);
  expect(results.filter((x) => x.status === 'fulfilled').length).toBe(1);
  expect(await keys.verifyApiKey(key.key)).toBeNull();
  expect(
    await db.execute(
      sql`SELECT 1 FROM cms_audit_log WHERE entity_id=${key.id} AND user_id=${owner} AND action='api_key.admin_revoke'`
    )
  ).toHaveLength(1);
});
it('refuses stale organization access to key metadata and usage', async () => {
  const key = await caller().create(data);
  await db.execute(sql`DELETE FROM member WHERE id=${membership}`);
  await expect(caller().list()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(caller().getKeyStats({ id: key.id })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});

it('refuses edits after an account fence and keeps the original key intact', async () => {
  const key = await caller().create(data);
  await blockUserWrites(db, owner);
  for (const edit of [
    () => caller().rename({ id: key.id, name: 'Blocked' }),
    () => caller().updateScopes({ id: key.id, scopes: null }),
    () => caller().revoke({ id: key.id }),
  ]) {
    await expect(edit()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  const [row] = await db.execute(
    sql`SELECT name,scopes,status FROM saas_api_keys WHERE id=${key.id}`
  );
  expect(row).toMatchObject({ name: data.name, scopes: [], status: 'active' });
});
it('borrows the locked transaction for issuance and scope checks, and serializes repeated revocation', async () => {
  policy.mockClear();
  const key = await caller().create(data);
  expect(policy).toHaveBeenCalledWith(
    owner,
    expect.objectContaining({ execute: expect.any(Function) })
  );
  policy.mockResolvedValue(false);
  await expect(
    caller().updateScopes({ id: key.id, scopes: null })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect((await caller().list())[0].scopes).toEqual([]);
  const results = await Promise.allSettled([
    caller().revoke({ id: key.id }),
    caller().revoke({ id: key.id }),
  ]);
  expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect((await caller().list())[0].status).toBe('revoked');
});

it('binds MCP to the verified creator and rejects malformed stored scopes', async () => {
  const key = await caller().create(data);
  const { getMcpKeyVerifier } = await import('@/core/lib/mcp/key-verifier');
  await import('../lib/mcp-key-verifier');
  const verify = getMcpKeyVerifier();
  if (!verify) throw new Error('Missing MCP verifier');
  expect(await verify(key.key)).toEqual({
    userId: owner,
    organizationId: org,
    apiKeyId: key.id,
    scopes: [],
    approved: false,
    readOnly: false,
  });
  await db.execute(
    sql`UPDATE saas_api_keys SET scopes=to_jsonb('mcp:invoke'::text) WHERE id=${key.id}`
  );
  expect(await verify(key.key)).toBeNull();
  await db.execute(
    sql`UPDATE saas_api_keys SET scopes='[null]'::jsonb WHERE id=${key.id}`
  );
  expect(await keys.verifyApiKey(key.key)).toBeNull();
  await db.execute(
    sql`UPDATE saas_api_keys SET scopes='null'::jsonb WHERE id=${key.id}`
  );
  expect(await verify(key.key)).toBeNull();
  expect((await caller().list())[0].scopes).toEqual([]);
  expect(
    (await caller().adminListKeys({ pageSize: 100 })).results.find(
      (k) => k.id === key.id
    )?.scopes
  ).toEqual([]);
  await expect(caller().roll({ id: key.id })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
  const full = await caller().create({
    name: 'Explicit full access',
    scopes: null,
  });
  expect(await verify(full.key)).toMatchObject({ scopes: null, userId: owner });
});

it('uses actual expiry in customer rows, staff filters and the active cap before maintenance', async () => {
  await db.execute(sql`INSERT INTO saas_api_keys(id,organization_id,created_by,name,key_hash,prefix,expires_at)
 SELECT gen_random_uuid()::text,${org},${owner},'Expired',gen_random_uuid()::text,substr(gen_random_uuid()::text,1,16),now()-interval '10 minutes' FROM generate_series(1,25)`);
  const live = await caller().create(data);
  expect(
    (await caller().list()).filter((r) => r.status === 'expired')
  ).toHaveLength(25);
  const filter = await caller().adminListKeys({
    status: 'active',
    pageSize: 100,
  });
  expect(
    filter.results.filter((r) => r.organizationId === org).map((r) => r.id)
  ).toEqual([live.id]);
  const expired = await caller().adminListKeys({
    status: 'expired',
    pageSize: 100,
  });
  expect(
    expired.results.filter(
      (r) => r.organizationId === org && r.status === 'expired'
    )
  ).toHaveLength(25);
});

describe('a key issued by a superadmin', () => {
  const email = owner + '@example.invalid';
  const request = { email, name: 'Staff agent' };
  async function operator() {
    const sid = randomUUID();
    await db.execute(
      sql`INSERT INTO session(id,user_id,token,expires_at) VALUES(${sid},${owner},${randomUUID()},now()+interval '1 hour')`
    );
    await db.execute(
      sql`UPDATE "user" SET role=${Role.SUPERADMIN} WHERE id=${owner}`
    );
    return { sid, admin: caller(sid) };
  }
  it('works for an account whose policy refuses its own keys, and is read-only by default', async () => {
    const { admin } = await operator();
    const own = await caller().create(data);
    policy.mockResolvedValue(false);
    const issued = await admin.adminIssue({
      ...request,
      email: email.toUpperCase(),
    });
    expect(await keys.verifyApiKey(own.key)).toBeNull();
    expect(await keys.verifyApiKey(issued.key)).toEqual({
      id: issued.id,
      createdBy: owner,
      organizationId: org,
      scopes: ['mcp:invoke'],
      approved: true,
      readOnly: true,
    });
    const listed = (await admin.adminListKeys({ pageSize: 100 })).results.find(
      (row) => row.id === issued.id
    );
    expect(listed).toMatchObject({
      ownerEmail: email,
      approved: true,
      readOnly: true,
    });
    expect(listed).not.toHaveProperty('keyHash');
    expect(
      await db.execute(
        sql`SELECT 1 FROM cms_audit_log WHERE entity_id=${issued.id} AND user_id=${owner} AND action='api_key.admin_issue'`
      )
    ).toHaveLength(1);
    const full = await admin.adminIssue({ ...request, readOnly: false });
    expect(await keys.verifyApiKey(full.key)).toMatchObject({
      readOnly: false,
    });
  });
  it('refuses a key, a missing or ended session and a lower role', async () => {
    const { sid, admin } = await operator();
    for (const actor of [
      caller(),
      caller(randomUUID()),
      caller(sid, new Headers({ 'x-api-key': 'test' })),
      caller(sid, new Headers({ authorization: 'Bearer test' })),
    ])
      await expect(actor.adminIssue(request)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    await expect(
      admin.adminIssue({ ...request, email: 'nobody@example.invalid' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await db.execute(
      sql`UPDATE "user" SET role=${Role.USER} WHERE id=${owner}`
    );
    await expect(admin.adminIssue(request)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(await caller().list()).toEqual([]);
  });
  it('cannot be widened or replaced by its owner, and stops with a ban or a revocation', async () => {
    const { admin } = await operator();
    const issued = await admin.adminIssue(request);
    for (const edit of [
      () => caller().roll({ id: issued.id }),
      () => caller().updateScopes({ id: issued.id, scopes: null }),
    ])
      await expect(edit()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await db.execute(sql`UPDATE "user" SET banned=true WHERE id=${owner}`);
    expect(await keys.verifyApiKey(issued.key)).toBeNull();
    await expect(admin.adminIssue(request)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await db.execute(sql`UPDATE "user" SET banned=false WHERE id=${owner}`);
    expect(await keys.verifyApiKey(issued.key)).not.toBeNull();
    await admin.adminRevoke({
      id: issued.id,
      prefix: issued.prefix,
      organizationId: org,
    });
    expect(await keys.verifyApiKey(issued.key)).toBeNull();
  });
});
