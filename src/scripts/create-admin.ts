/** Trusted local operator command. The first way into a running server that sends no mail yet. */
import {
  installerCredentials,
  provisionCredentialUser,
  readPrivatePassword,
} from './provision-user';
import { eq, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { drizzle } from 'drizzle-orm/postgres-js';
import { pathToFileURL } from 'node:url';

import { createPostgresClient } from '@/core/lib/infra/postgres';
import { hashPassword } from '@/lib/password';
import * as schema from '@/server/db/schema';
import { cmsAuditLog } from '@/server/db/schema/audit';
import { user } from '@/server/db/schema/auth';

type Database = PostgresJsDatabase<typeof schema>;

export class AccountExists extends Error {}

async function assertUnused(db: Database, email: string) {
  const [taken] = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(sql`lower(${user.email})`, email))
    .limit(1);
  if (taken) throw new AccountExists();
}

/** Creates a new account only. An existing one is never changed, imported ones included. */
export async function createAdmin(
  db: Database,
  input: { email: string; name?: string },
  readPassword: () => Promise<string>
) {
  const email = input.email.trim().toLowerCase();
  await assertUnused(db, email);
  const admin = installerCredentials({
    ...input,
    email,
    name: input.name,
    password: await readPassword(),
    localAuto: false,
    publicEmail: process.env.INDIGO_PUBLIC_DEMO_EMAIL,
    publicPassword: process.env.INDIGO_PUBLIC_DEMO_PASSWORD,
  });
  const hash = await hashPassword(admin.password);
  const id = crypto.randomUUID();
  await db.transaction(async (tx) => {
    await provisionCredentialUser(
      tx,
      {
        id,
        name: admin.name,
        email,
        emailVerified: true,
        role: 'superadmin',
      },
      hash
    );
    await tx.insert(cmsAuditLog).values({
      userId: id,
      action: 'operator.superadmin',
      entityType: 'user',
      entityId: id,
      entityTitle: admin.name,
    });
  });
  return id;
}

async function main() {
  const [email, name] = process.argv.slice(2);
  const url = process.env.DATABASE_URL;
  if (!url || !email)
    throw new Error('Set DATABASE_URL and specify an email address.');
  const connection = createPostgresClient(url);
  try {
    await createAdmin(drizzle(connection, { schema }), { email, name }, () =>
      readPrivatePassword('Admin')
    );
    console.log(
      'Superadmin created. Sign in and set up an authenticator if this site asks for one.'
    );
  } finally {
    await connection.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error: unknown) => {
    console.error(
      error instanceof AccountExists
        ? 'An account with this address already exists. Use another address, or promote.ts for a verified account created here.'
        : 'Could not create this account. Check the command, the address, a password of 12 to 128 characters and the database.'
    );
    process.exitCode = 1;
  });
