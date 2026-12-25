/** Trusted local operator command. Imported accounts use the reviewed recovery path. */
import { changeLocalAccount } from './provision-user';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';

import { invalidateUserSessions } from '@/core/lib/auth/session-invalidation';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import { disconnectAll } from '@/core/lib/infra/redis';
import * as schema from '@/server/db/schema';
import { user } from '@/server/db/schema/auth';

async function main() {
  const email = process.argv[2]?.trim().toLowerCase();
  const url = process.env.DATABASE_URL;
  if (!url || !email)
    throw new Error('Set DATABASE_URL and specify an email address.');
  if (email === process.env.INDIGO_PUBLIC_DEMO_EMAIL?.trim().toLowerCase())
    throw new Error('Public demo accounts cannot use this command.');
  const connection = createPostgresClient(url);
  try {
    const db = drizzle(connection, { schema });
    const [found] = await db
      .select({ id: user.id, email: user.email })
      .from(user)
      .where(eq(user.email, email))
      .limit(1);
    if (!found) throw new Error('Account unavailable.');

    const changed = await changeLocalAccount(db, found, { kind: 'promote' });
    if (changed) await invalidateUserSessions(found.id);
    console.log(
      changed
        ? 'Promoted to superadmin. Previous sessions revoked.'
        : 'No change needed.'
    );
  } finally {
    await Promise.all([connection.end(), disconnectAll()]);
  }
}
main().catch(() => {
  console.error(
    'Could not promote this account. Check the command, verified native account, database and access holds.'
  );
  process.exitCode = 1;
});
