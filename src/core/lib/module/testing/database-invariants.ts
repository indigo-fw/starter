/** Test helper for checking a module's independently shipped SQL after fresh install or historical upgrade. */
import type { createPostgresClient } from '../../infra/postgres';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

type Reader = Pick<
  ReturnType<typeof createPostgresClient<Record<string, never>>>,
  'unsafe'
>;
interface Invariant {
  type: string;
  name: string;
  sha256: string;
}
export async function verifyDatabaseInvariants(
  client: Reader,
  objects: readonly Invariant[]
): Promise<void> {
  assert.ok(objects.length > 0 && objects.length <= 4096);
  for (const object of objects) {
    assert.match(object.sha256, /^[a-f0-9]{64}$/);
    let query: string;
    let parameters: string[];
    if (object.type === 'function') {
      const opening = object.name.indexOf('(');
      assert.ok(opening > 0 && object.name.endsWith(')'));
      query =
        "SELECT pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname=$1 AND pg_get_function_identity_arguments(p.oid)=$2 LIMIT 2";
      parameters = [
        object.name.slice(0, opening),
        object.name.slice(opening + 1, -1),
      ];
    } else {
      const parts = object.name.split('.');
      assert.equal(parts.length, 2);
      const [table, name] = parts;
      assert.ok(table && name);
      parameters = [table, name];
      const condition =
        " JOIN pg_class c ON c.oid=o.table_oid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=$1 AND o.name=$2 LIMIT 2";
      if (object.type === 'trigger')
        query =
          'SELECT pg_get_triggerdef(o.oid,false) AS definition, o.enabled FROM (SELECT oid, tgrelid AS table_oid, tgname AS name, tgenabled AS enabled FROM pg_trigger WHERE NOT tgisinternal) o' +
          condition;
      else if (object.type === 'check')
        query =
          "SELECT pg_get_constraintdef(o.oid,false) AS definition FROM (SELECT oid, conrelid AS table_oid, conname AS name FROM pg_constraint WHERE contype='c') o" +
          condition;
      else {
        assert.equal(object.type, 'index');
        query =
          'SELECT pg_get_indexdef(o.oid) AS definition FROM (SELECT indexrelid AS oid, indrelid AS table_oid, indexrelid::regclass::text AS name FROM pg_index) o' +
          condition;
      }
    }
    const rows = await client.unsafe<
      { definition: string | null; enabled?: string }[]
    >(query, parameters);
    assert.equal(rows.length, 1, object.type + ':' + object.name);
    const row = rows[0];
    assert.ok(row && typeof row.definition === 'string', object.name);
    assert.equal(
      createHash('sha256')
        .update(
          row.definition + (object.type === 'trigger' ? ':' + row.enabled : '')
        )
        .digest('hex'),
      object.sha256,
      object.name
    );
    if (object.type === 'trigger')
      assert.ok(row.enabled === 'O' || row.enabled === 'A', object.name);
  }
}
