import {
  listAgentAccess,
  pruneAgentAccess,
  revokeAgent,
  revokeAgentTokens,
} from '../oauth-tokens';
import { sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { withActionOrigin } from '@/core/lib/infra/action-origin';
import { logAudit } from '@/core/lib/infra/audit';
import { db } from '@/server/db';

const mark = 'agent-' + randomUUID();
const owner = randomUUID();
const other = randomUUID();

function local() {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable localhost database required');
}
async function client(name: string, age = '0 days', disabled = false) {
  await db.execute(sql`INSERT INTO oauth_application
    (id,name,client_id,redirect_urls,type,disabled,created_at)
    VALUES(${randomUUID()},'Tool',${mark + name},'https://example.test/cb','public',${disabled},now()-${age}::interval)`);
}
async function token(
  name: string,
  userId: string,
  access = '1 hour',
  refresh = '7 days'
) {
  await db.execute(sql`INSERT INTO oauth_access_token
    (id,access_token,refresh_token,access_token_expires_at,refresh_token_expires_at,client_id,user_id,scopes)
    VALUES(${randomUUID()},${randomUUID()},${randomUUID()},
      timezone('UTC',now())+${access}::interval,timezone('UTC',now())+${refresh}::interval,
      ${mark + name},${userId},'openid')`);
}
const clients = async () =>
  (
    await db.execute<{ name: string }>(
      sql`SELECT substr(client_id,${mark.length + 1}) AS name FROM oauth_application WHERE client_id LIKE ${mark + '%'} ORDER BY 1`
    )
  ).map((row) => row.name);
const tokens = async (userId: string) =>
  (
    await db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM oauth_access_token WHERE user_id=${userId}`
    )
  )[0]!.n;

beforeEach(async () => {
  local();
  for (const id of [owner, other])
    await db.execute(
      sql`INSERT INTO "user"(id,name,email) VALUES(${id},'Test',${id + '@example.invalid'})`
    );
});
afterEach(async () => {
  local();
  await db.execute(sql`DELETE FROM cms_audit_log WHERE user_id=${owner}`);
  await db.execute(
    sql`DELETE FROM oauth_application WHERE client_id LIKE ${mark + '%'}`
  );
  await db.execute(sql`DELETE FROM "user" WHERE id IN (${owner},${other})`);
});

it('ends the agents of one account only', async () => {
  await client('a');
  await token('a', owner);
  await token('a', owner);
  await token('a', other);
  await revokeAgentTokens(db, owner);
  expect([await tokens(owner), await tokens(other)]).toEqual([0, 1]);
});

it('lists the applications of one account and ends a chosen one', async () => {
  for (const name of ['a', 'b', 'dead', 'foreign']) await client(name);
  await token('a', owner);
  await token('a', owner);
  await token('b', owner, '-1 hour', '7 days');
  await token('dead', owner, '-2 days', '-1 day');
  await token('foreign', other);
  await token('a', other);
  await db.execute(sql`INSERT INTO oauth_consent(id,client_id,user_id,scopes,consent_given)
    VALUES(${randomUUID()},${mark + 'a'},${owner},'openid',true)`);
  const names = async (userId: string) =>
    (await listAgentAccess(db, userId))
      .map((row) => row.clientId.slice(mark.length))
      .sort();
  expect(await names(owner)).toEqual(['a', 'b']);
  const listed = await listAgentAccess(db, owner);
  expect(listed.find((row) => row.clientId === mark + 'a')).toMatchObject({
    name: 'Tool',
    allowedAt: expect.any(Date),
  });

  expect(await revokeAgent(db, owner, mark + 'foreign')).toBe(false);
  expect(await revokeAgent(db, owner, mark + 'a')).toBe(true);
  expect(await names(owner)).toEqual(['b']);
  expect(await names(other)).toEqual(['a', 'foreign']);
  expect(
    await db.execute(
      sql`SELECT id FROM oauth_consent WHERE user_id=${owner} AND client_id=${mark + 'a'}`
    )
  ).toHaveLength(0);
  expect(await revokeAgent(db, owner, mark + 'a')).toBe(false);
});

it('removes dead tokens and forgotten clients, and keeps everything still in use', async () => {
  await client('expired', '30 days');
  await token('expired', owner, '-2 days', '-1 day');
  await client('renewable', '30 days');
  await token('renewable', owner, '-1 day', '1 day');
  await client('consented', '30 days');
  await db.execute(sql`INSERT INTO oauth_consent(id,client_id,user_id,scopes,consent_given)
    VALUES(${randomUUID()},${mark + 'consented'},${owner},'openid',true)`);
  // An administrator closed it. Removing the row would hide that decision.
  await client('disabled', '30 days', true);
  await client('new', '1 day');
  await client('unused', '30 days');

  await pruneAgentAccess(db);
  expect(await clients()).toEqual([
    'consented',
    'disabled',
    'new',
    'renewable',
  ]);
  expect(await tokens(owner)).toBe(1);
  await pruneAgentAccess(db);
  expect(await clients()).toHaveLength(4);
});

it('records which agent performed an action', async () => {
  const entry = {
    db,
    userId: owner,
    action: 'agent.test',
    entityType: 'test',
    entityId: randomUUID(),
    metadata: { kept: 1 },
  } as unknown as Parameters<typeof logAudit>[0];
  const rows = () =>
    db.execute<{ metadata: unknown }>(
      sql`SELECT metadata FROM cms_audit_log WHERE user_id=${owner} ORDER BY created_at`
    );
  withActionOrigin({ agent: 'oauth', credentialId: 'client-1' }, () =>
    logAudit(entry)
  );
  await expect.poll(async () => (await rows()).length).toBe(1);
  expect((await rows())[0]!.metadata).toEqual({
    kept: 1,
    agent: 'oauth',
    credentialId: 'client-1',
  });
  logAudit(entry);
  await expect.poll(async () => (await rows()).length).toBe(2);
  expect((await rows())[1]!.metadata).toEqual({ kept: 1 });
});
