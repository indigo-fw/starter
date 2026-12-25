import { validStoredScopes } from './api-scopes';
import crypto from 'crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';

import { saasApiKeys } from '@/core-api/schema/api-keys';
import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { allowsAutomation } from '@/core/lib/auth/session-policy';
import { createLogger } from '@/core/lib/infra/logger';
import { db } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { member } from '@/server/db/schema/organization';

const logger = createLogger('api-key-service');

export interface VerifiedKey {
  createdBy: string;
  id: string;
  organizationId: string;
  scopes: string[] | null;
  /** Issued by a superadmin, so the automation policy of the account does not apply. */
  approved: boolean;
  readOnly: boolean;
}

/**
 * Generate a new API key with a human-readable prefix.
 * Returns the plaintext key (shown once) and its SHA-256 hash (stored).
 */
export function generateApiKey(): {
  key: string;
  hash: string;
  prefix: string;
} {
  const randomPart = crypto.randomBytes(32).toString('base64url');
  const key = `sk_live_${randomPart}`;
  const hash = crypto.createHash('sha256').update(key).digest('hex');
  const prefix = key.slice(0, 16);
  return { key, hash, prefix };
}

/**
 * Verify a Bearer token against stored API keys.
 * Returns the key record if valid, null otherwise.
 * Accepts keys with status 'active' or 'expiring' (grace period after roll).
 */
export async function verifyApiKey(
  keyString: string
): Promise<VerifiedKey | null> {
  const hash = crypto.createHash('sha256').update(keyString).digest('hex');

  const keys = await db
    .select({
      id: saasApiKeys.id,
      organizationId: saasApiKeys.organizationId,
      scopes: saasApiKeys.scopes,
      fullAccess: sql<boolean>`${saasApiKeys.scopes} IS NULL`,
      status: saasApiKeys.status,
      expiresAt: saasApiKeys.expiresAt,
      keyHash: saasApiKeys.keyHash,
      createdBy: saasApiKeys.createdBy,
      approvedAt: saasApiKeys.approvedAt,
      readOnly: saasApiKeys.readOnly,
    })
    .from(saasApiKeys)
    .innerJoin(user, eq(user.id, saasApiKeys.createdBy))
    .innerJoin(
      member,
      and(
        eq(member.userId, user.id),
        eq(member.organizationId, saasApiKeys.organizationId)
      )
    )
    .where(
      and(
        eq(saasApiKeys.keyHash, hash),
        eq(user.banned, false),
        sql`${user.isAnonymous} IS NOT TRUE`,
        userWritableCondition(sql`${user.id}`),
        inArray(member.role, ['owner', 'admin']),
        sql`(SELECT count(*) FROM ${member} m WHERE m.user_id=${user.id} AND m.organization_id=${saasApiKeys.organizationId})=1`
      )
    )
    .limit(2);

  const [key] = keys;
  if (!key || keys.length !== 1) {
    return null;
  }

  // Timing-safe comparison on the hash
  const a = Buffer.from(hash);
  const b = Buffer.from(key.keyHash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  if (key.status !== 'active' && key.status !== 'expiring') {
    logger.warn('API key not active', { keyId: key.id, status: key.status });
    return null;
  }

  if (
    (key.status === 'expiring' && !key.expiresAt) ||
    (key.expiresAt && key.expiresAt <= new Date())
  ) {
    logger.warn('API key expired', { keyId: key.id });
    return null;
  }

  if (!validStoredScopes(key.scopes, key.fullAccess)) return null;
  const approved = key.approvedAt !== null;
  if (!approved && !(await allowsAutomation(key.createdBy))) return null;

  return {
    id: key.id,
    createdBy: key.createdBy,
    organizationId: key.organizationId,
    scopes: key.scopes,
    approved,
    readOnly: key.readOnly,
  };
}

/**
 * Update last-used timestamp for a key. Fire-and-forget.
 */
export function touchKeyLastUsed(keyId: string): void {
  db.update(saasApiKeys)
    .set({ lastUsedAt: new Date() })
    .where(eq(saasApiKeys.id, keyId))
    .catch((err) =>
      logger.error('Failed to update key lastUsedAt', {
        keyId,
        error: String(err),
      })
    );
}
