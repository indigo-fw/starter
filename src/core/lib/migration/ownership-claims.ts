import { createHash } from 'node:crypto';

export class OwnershipClaimsError extends Error {}
export interface OwnershipClaimsSnapshot {
  readonly format: 'sha256-json-tuple-v1';
  readonly claims: number;
  readonly associations: number;
  readonly entries: Readonly<Record<string, readonly string[]>>;
}
interface ClaimLimits {
  maximumAssociations: number;
  maximumBytes: number;
}
function invalid(): never {
  throw new OwnershipClaimsError(
    'Ownership claims are malformed, sealed or outside their explicit bounds'
  );
}
/** Opaque composite keys preserve boundaries and case without retaining raw subjects. */
export function ownershipClaimKey(parts: readonly string[]): string {
  if (
    !Array.isArray(parts) ||
    !parts.length ||
    parts.length > 8 ||
    parts.some((part) => typeof part !== 'string')
  )
    invalid();
  const encoded = JSON.stringify(parts);
  if (Buffer.byteLength(encoded) > 2 * 1024 * 1024) invalid();
  return createHash('sha256').update(encoded).digest('hex');
}
/** An ephemeral bounded accumulator, not proof of authentication or authority to assign ownership. */
export class OwnershipClaimIndex {
  private entries = new Map<string, Set<string>>();
  private associations = 0;
  private bytes = 0;
  private failed = false;
  private sealed: OwnershipClaimsSnapshot | undefined;
  constructor(private readonly limits: ClaimLimits) {
    if (
      !Number.isSafeInteger(limits.maximumAssociations) ||
      limits.maximumAssociations < 1 ||
      limits.maximumAssociations > 2_000_000 ||
      !Number.isSafeInteger(limits.maximumBytes) ||
      limits.maximumBytes < 1 ||
      limits.maximumBytes > 512 * 1024 * 1024
    )
      invalid();
    this.limits = Object.freeze({ ...limits });
  }
  private reject(): never {
    this.failed = true;
    this.entries.clear();
    return invalid();
  }
  add(parts: readonly string[], owner: string): void {
    if (this.sealed) invalid();
    if (this.failed) this.reject();
    try {
      if (typeof owner !== 'string' || !owner.length || owner.length > 512)
        this.reject();
      const key = ownershipClaimKey(parts),
        owners = this.entries.get(key);
      if (owners?.has(owner)) return;
      // This conservative charge includes JSON punctuation and repeated key overhead.
      const bytes = this.bytes + Buffer.byteLength(JSON.stringify(owner)) + 128;
      if (
        this.associations >= this.limits.maximumAssociations ||
        bytes > this.limits.maximumBytes
      )
        this.reject();
      const group = owners ?? new Set<string>();
      group.add(owner);
      this.entries.set(key, group);
      this.bytes = bytes;
      this.associations++;
    } catch {
      this.reject();
    }
  }
  finish(): OwnershipClaimsSnapshot {
    if (this.failed) this.reject();
    if (this.sealed) return this.sealed;
    const entries = Object.freeze(
      Object.fromEntries(
        [...this.entries]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, owners]) => [key, Object.freeze([...owners].sort())])
      )
    );
    this.sealed = Object.freeze({
      format: 'sha256-json-tuple-v1',
      claims: this.entries.size,
      associations: this.associations,
      entries,
    });
    this.entries.clear();
    return this.sealed;
  }
}
/** Absence is not ownership proof. A foreign claim must remain held even if the current row disappeared. */
export function hasForeignOwnershipClaim(
  snapshot: OwnershipClaimsSnapshot,
  parts: readonly string[],
  owner: string
): boolean {
  if (snapshot.format !== 'sha256-json-tuple-v1') invalid();
  const key = ownershipClaimKey(parts);
  return (
    Object.hasOwn(snapshot.entries, key) &&
    Boolean(snapshot.entries[key]?.some((value) => value !== owner))
  );
}
