// @vitest-environment node
import { newsletterTarget } from '../newsletter-receipt';
import { createPreferenceForms, submitPreference } from '../preference-forms';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { setChannelEnabled } from '@/core/lib/email/channels';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import { getUserPrefs, patchUserPrefs } from '@/core/lib/preferences';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import * as schema from '@/server/db/schema';
import { session, user } from '@/server/db/schema/auth';

const runtime = vi.hoisted(() => ({ db: undefined as DrizzleDB | undefined }));
vi.mock('@/server/db', () => ({
  get db() {
    if (!runtime.db) throw Error('Use isolated DB');
    return runtime.db;
  },
}));

let db: DrizzleDB;
let client: ReturnType<typeof createPostgresClient>;
let id = '';
let sid = '';
const forms = createPreferenceForms({
  emailChannels: ['digest'],
  pushTopics: ['reply', 'offer'],
});
const refused = { code: 'PRECONDITION_FAILED' };
const read = (browser = sid) =>
  db.transaction((tx) => forms.read(tx, id, browser));
const save = (run: (tx: DrizzleDBOrTx) => Promise<void>) =>
  submitPreference(id, run);
const digest = (binding: unknown, enabled: boolean, browser = sid) =>
  save((tx) => forms.saveEmail(tx, id, browser, 'digest', binding, enabled));
const newsletter = (binding: unknown, enabled: boolean) =>
  save((tx) => forms.saveNewsletter(tx, id, sid, binding, enabled));
const reply = (binding: unknown, enabled: boolean) =>
  save((tx) => forms.savePush(tx, id, sid, 'reply', binding, enabled));
async function browser(userId: string, expiresIn = 3_600_000) {
  const next = crypto.randomUUID();
  await db.insert(session).values({
    id: next,
    token: crypto.randomUUID(),
    userId,
    expiresAt: new Date(Date.now() + expiresIn),
  });
  return next;
}
async function account(fields: Partial<typeof user.$inferInsert> = {}) {
  id = crypto.randomUUID();
  await db.insert(user).values({
    id,
    email: `${id}@example.test`,
    name: 'Synthetic',
    emailVerified: true,
    ...nativeUserLifecycleFields(false, Date.now() - 10_000),
    ...fields,
  });
  sid = await browser(id);
}

beforeAll(() => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Disposable test DB required');
  client = createPostgresClient(url.href, { max: 4, onnotice: () => {} });
  db = drizzle(client, { schema });
  runtime.db = db;
});
beforeEach(() => account());
afterAll(() => client.end());

it('shows what was never chosen and stores each choice on its own', async () => {
  const first = await read();
  expect(first).toMatchObject({
    eligible: true,
    marketing: null,
    newsletter: { choice: null, requested: false },
    email: { digest: { choice: null } },
  });
  expect(first.push).toEqual([
    expect.objectContaining({ channel: 'reply', undecided: true }),
    expect.objectContaining({ channel: 'offer', undecided: true }),
  ]);
  expect(
    await Promise.all([
      digest(first.email.digest.binding, false),
      newsletter(first.newsletter.binding, true),
      reply(first.push[0]!.binding, true),
    ])
  ).toEqual([true, true, true]);
  const next = await read();
  expect(next).toMatchObject({
    newsletter: { choice: true, requested: true },
    email: { digest: { choice: false } },
  });
  expect(next.push[0]).toMatchObject({ enabled: true, undecided: false });
  expect(await getUserPrefs(id, {}, db)).toMatchObject({
    newsletterConsent: {
      version: 1,
      target: newsletterTarget(
        id,
        next.registrationId,
        `${id}@example.test`.toUpperCase()
      ),
    },
  });
});

it('refuses a stale, missing or foreign binding and one of another session', async () => {
  const first = await read();
  const { binding } = first.email.digest;
  const other = await browser(id);
  for (const wrong of [undefined, '', first.newsletter.binding, 'x'])
    expect(await digest(wrong, false)).toBe(false);
  expect(await digest(binding, false, other)).toBe(false);
  expect(await reply(first.push[1]!.binding, true)).toBe(false);
  // The same form twice at once: one wins.
  expect(
    (await Promise.all([digest(binding, false), digest(binding, false)])).sort()
  ).toEqual([false, true]);
  // An unsubscribe that repeats the stored value also ends the form.
  const muted = await read();
  await setChannelEnabled(id, 'digest', false, db);
  expect(await digest(muted.email.digest.binding, true)).toBe(false);
  expect((await read()).email.digest.choice).toBe(false);
});

it('ends a newsletter opt-in with the address it was given for', async () => {
  expect(await newsletter((await read()).newsletter.binding, true)).toBe(true);
  const before = await read();
  await db
    .update(user)
    .set({ email: `new-${id}@example.test` })
    .where(eq(user.id, id));
  const after = await read();
  expect(after.newsletter).toMatchObject({ choice: true, requested: false });
  expect(await newsletter(before.newsletter.binding, true)).toBe(false);
  expect(await newsletter(after.newsletter.binding, false)).toBe(true);
  expect(await getUserPrefs(id, {}, db)).toMatchObject({
    newsletterConsent: null,
  });
});

it('lets an unverified or globally muted member only switch off', async () => {
  await account({ emailVerified: false });
  let state = await read();
  expect(state.eligible).toBe(false);
  expect(await digest(state.email.digest.binding, true)).toBe(false);
  expect(await digest(state.email.digest.binding, false)).toBe(true);
  await account();
  await setChannelEnabled(id, 'marketing', false, db);
  state = await read();
  expect(state).toMatchObject({ eligible: false, marketing: false });
  expect(await newsletter(state.newsletter.binding, true)).toBe(false);
  expect(await newsletter(state.newsletter.binding, false)).toBe(true);
});

it('refuses an expired, foreign or missing session, a ban, a guest and an erased account', async () => {
  const { binding } = (await read()).email.digest;
  const expired = await browser(id, -1000);
  await expect(read(expired)).rejects.toMatchObject(refused);
  await expect(read('')).rejects.toMatchObject(refused);
  await expect(read(crypto.randomUUID())).rejects.toMatchObject(refused);
  await db.update(user).set({ banned: true }).where(eq(user.id, id));
  await expect(read()).rejects.toThrow();
  expect(await digest(binding, false)).toBe(false);
  await db.update(user).set({ banned: false }).where(eq(user.id, id));
  await blockUserWrites(db, id);
  expect(await digest(binding, false)).toBe(false);
  expect(await getUserPrefs(id, {}, db)).toEqual({});
  await account(nativeUserLifecycleFields(true));
  await expect(read()).rejects.toMatchObject(refused);
  expect(await digest('x', false)).toBe(false);
});

it('rolls a choice back when the session ends during the write', async () => {
  const before = await read();
  await client`CREATE FUNCTION fixture_end_session() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE "session" SET expires_at = '2000-01-01' WHERE user_id = NEW.user_id;
      RETURN NEW;
    END $$`;
  await client`CREATE TRIGGER fixture_end_session AFTER UPDATE ON cms_user_preferences FOR EACH ROW EXECUTE FUNCTION fixture_end_session()`;
  try {
    expect(await newsletter(before.newsletter.binding, true)).toBe(false);
    expect(await reply(before.push[0]!.binding, true)).toBe(false);
    expect(await digest(before.email.digest.binding, false)).toBe(false);
  } finally {
    await client`DROP TRIGGER fixture_end_session ON cms_user_preferences`;
    await client`DROP FUNCTION fixture_end_session()`;
  }
  expect(await read()).toEqual(before);
});

it('refuses damaged preferences and passes on a real failure', async () => {
  await patchUserPrefs(id, { emailChannels: { digest: 'yes' } }, db);
  await expect(read()).rejects.toMatchObject(refused);
  await expect(
    save(async () => {
      throw Error('synthetic failure');
    })
  ).rejects.toThrow('synthetic failure');
});
