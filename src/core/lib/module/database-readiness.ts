import { createPostgresClient } from '../infra/postgres';
import {
  type ModuleDatabaseDefinition,
  prepareModuleDatabaseMigrations,
} from './database-plan';
import { assertModuleDatabaseReady } from './database-runner';

/** A short-lived verification connection avoids initializing application pools before the database is ready. */
export async function requireModuleDatabaseReady(
  root: string,
  definitions: readonly ModuleDatabaseDefinition[]
): Promise<void> {
  const plan = prepareModuleDatabaseMigrations(root, definitions);
  const client = createPostgresClient(process.env.DATABASE_URL, {
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
    connection: { statement_timeout: 10000 },
  });
  try {
    await assertModuleDatabaseReady(client, plan);
  } finally {
    await client.end({ timeout: 5 });
  }
}
