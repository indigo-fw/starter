import { TRPCError } from '@trpc/server';
import postgres from 'postgres';

/** PostgreSQL timestamps without a zone represent UTC throughout Indigo. */
export function utcPostgresUrl(value: string | undefined): string {
  if (typeof value !== 'string' || !value.trim())
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Database configuration is required',
    });
  const fragmentAt = value.indexOf('#');
  const address = fragmentAt < 0 ? value : value.slice(0, fragmentAt);
  const fragment = fragmentAt < 0 ? '' : value.slice(fragmentAt);
  const queryAt = address.indexOf('?');
  const base = queryAt < 0 ? address : address.slice(0, queryAt);
  const query = new URLSearchParams(
    queryAt < 0 ? '' : address.slice(queryAt + 1)
  );
  for (const key of [...query.keys()])
    if (key.toLowerCase() === 'timezone') query.delete(key);
  query.set('TimeZone', 'UTC');
  // Preserve multi-host/socket URI syntax; URL's host parser cannot represent every driver URI.
  return base + '?' + query.toString() + fragment;
}

/** Native startup parameters initialize every pooled/replacement session without a SET round trip. */
export function createPostgresClient<
  T extends Record<string, postgres.PostgresType> = Record<string, never>,
>(url: string | undefined, options?: postgres.Options<T>) {
  const connection = Object.fromEntries(
    Object.entries(options?.connection ?? {}).filter(
      ([key]) => key.toLowerCase() !== 'timezone'
    )
  );
  const client = postgres<T>(utcPostgresUrl(url), {
    ...options,
    connection: { ...connection, TimeZone: 'UTC' },
  });
  const explicitTypes = Object.values(options?.types ?? {});
  // Use the driver's declared codec maps, like Drizzle, without inventing a public typed helper.
  if (!explicitTypes.some((type) => type.from.includes(1114)))
    client.options.parsers[1114] = (value: string) => new Date(value + '+0000');
  if (
    !explicitTypes.some((type) => type.to === 1114 || type.from.includes(1114))
  )
    client.options.serializers[1114] = (value: unknown) =>
      value instanceof Date ? value.toISOString() : String(value);
  return client;
}
