import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';

/**
 * Module migrations own the account write fences on their tables through the
 * core installer. After every migration each table carries exactly one fence,
 * and installing again is a no-op.
 */
const CORE_TABLES = [
  'user',
  'session',
  'account',
  'cms_user_preferences',
  'cms_age_verification_attempts',
  'cms_user_age_levels',
  'cms_site_members',
];
let client: ReturnType<typeof postgres>;
beforeAll(() => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Test DB required');
  const url = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local DB required');
  client = postgres(raw, { max: 2 });
  drizzle(client);
});
afterAll(() => client?.end());
async function fenceCount(table: string) {
  const rows = await client`
    SELECT count(*)::int AS count FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ${table}
      AND t.tgname = 'indigo_user_write_fence' AND NOT t.tgisinternal`;
  return rows[0]?.count ?? 0;
}
it('fences every core table exactly once after migration', async () => {
  for (const table of CORE_TABLES)
    expect({ table, fences: await fenceCount(table) }).toEqual({
      table,
      fences: 1,
    });
});
it('keeps the installer idempotent and silent for an unknown table', async () => {
  await client`SELECT indigo_install_user_write_fence('cms_user_preferences', 'user_id')`;
  await client`SELECT indigo_install_user_write_fence('cms_user_preferences', 'user_id')`;
  expect(await fenceCount('cms_user_preferences')).toBe(1);
  await client`SELECT indigo_install_user_write_fence('no_such_table', 'user_id')`;
  expect(await fenceCount('no_such_table')).toBe(0);
});
it('still fences a core table through its reinstalled trigger', async () => {
  const userId = crypto.randomUUID();
  await client`INSERT INTO cms_user_write_fences (user_id, blocked_at) VALUES (${userId}, now())`;
  try {
    await expect(
      client`INSERT INTO cms_user_preferences (user_id) VALUES (${userId})`
    ).rejects.toThrow(/erasure/);
  } finally {
    await client`DELETE FROM cms_user_write_fences WHERE user_id = ${userId}`;
  }
});
