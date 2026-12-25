import { applySearchTriggersWithConnection } from '../apply-search-triggers';
import { afterAll, expect, it } from 'vitest';

import { createPostgresClient } from '@/core/lib/infra/postgres';

const sql = createPostgresClient(process.env.DATABASE_URL!, { max: 1 });
afterAll(() => sql.end());

async function tables() {
  const rows = await sql<{ name: string }[]>`
    SELECT relname AS name FROM pg_trigger JOIN pg_class ON pg_class.oid=tgrelid
    WHERE tgname LIKE '%_search_vector_trigger' AND NOT tgisinternal ORDER BY 1`;
  return rows.map(({ name }) => name);
}

it('works without the store module and still refuses a missing required table', async () => {
  const undo = new Error('undo');
  await sql
    .begin(async (tx) => {
      await tx.unsafe('DROP TABLE IF EXISTS store_products CASCADE');
      await applySearchTriggersWithConnection(tx as unknown as typeof sql);
      throw undo;
    })
    .catch((error: unknown) => expect(error).toBe(undo));
  await applySearchTriggersWithConnection(sql);
  expect(await tables()).toEqual(
    expect.arrayContaining(['cms_docs', 'cms_posts'])
  );
  await expect(
    sql.begin(async (tx) => {
      await tx.unsafe('DROP TABLE cms_docs CASCADE');
      await applySearchTriggersWithConnection(tx as unknown as typeof sql);
    })
  ).rejects.toMatchObject({ code: '42P01' });
});
