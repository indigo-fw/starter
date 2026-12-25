import { createHash } from 'node:crypto';

/** UUIDv5 is an identity transform, never an authorization token. */
export function uuidV5(namespace: string, name: string): string {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      namespace
    )
  ) {
    throw new TypeError('Expected a UUID namespace');
  }
  if (!name || Buffer.byteLength(name, 'utf8') > 4096) {
    throw new TypeError('UUID name must contain 1 to 4096 UTF-8 bytes');
  }
  const bytes = createHash('sha1')
    .update(Buffer.from(namespace.replaceAll('-', ''), 'hex'))
    .update(name, 'utf8')
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Canonical decimal IDs remain strings to avoid BIGINT precision loss. */
export function legacyUuid(
  namespace: string,
  source: string,
  entity: string,
  id: string
): string {
  for (const label of [source, entity]) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(label)) {
      throw new TypeError(
        'Source and entity must be canonical lowercase labels'
      );
    }
  }
  if (
    !/^(0|[1-9][0-9]{0,19})$/.test(id) ||
    BigInt(id) > BigInt('18446744073709551615')
  ) {
    throw new TypeError('Expected a canonical unsigned 64-bit decimal ID');
  }
  return uuidV5(namespace, `v1:${source}:${entity}:${id}`);
}
