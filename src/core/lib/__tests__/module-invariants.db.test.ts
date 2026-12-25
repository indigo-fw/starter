import provenance from '../../database/provenance.json';
import { it } from 'vitest';

import { createPostgresClient } from '@/core/lib/infra/postgres';
import { verifyDatabaseInvariants } from '@/core/lib/module/testing/database-invariants';

it('installs every owned invariant without relying on another module SQL history', async () => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Disposable database required');
  const url = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local database required');
  const client = createPostgresClient(raw, { max: 1, onnotice: () => {} });
  try {
    await verifyDatabaseInvariants(client, provenance.objects);
  } finally {
    await client.end({ timeout: 5 });
  }
});
