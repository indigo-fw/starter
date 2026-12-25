import { TRPCError } from '@trpc/server';
import { and, count, desc, eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';

import { getApiDeps } from '@/core-api/deps';
import { generateApiKey } from '@/core-api/lib/api-key-service';
import {
  getRegisteredScopes,
  validStoredScopes,
  validateScopes,
} from '@/core-api/lib/api-scopes';
import { saasApiKeys, saasApiRequestLogs } from '@/core-api/schema/api-keys';
import { paginatedResult, parsePagination } from '@/core/crud/admin-crud';
import { MAX_PAGE } from '@/core/crud/router-schemas';
import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { allowsAutomation } from '@/core/lib/auth/session-policy';
import { logAudit } from '@/core/lib/infra/audit';
import { MCP_SCOPE } from '@/core/lib/mcp/key-verifier';
import { dispatchWebhook } from '@/core/lib/webhooks/webhooks';
import { Role, type UserRole, isSuperAdmin } from '@/core/policy';
import type { DbClient, DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { cmsAuditLog } from '@/server/db/schema/audit';
import { session, user } from '@/server/db/schema/auth';
import { member, organization } from '@/server/db/schema/organization';
import {
  createTRPCRouter,
  protectedProcedure,
  sectionProcedure,
  superadminProcedure,
} from '@/server/trpc';

const apiAdminProcedure = sectionProcedure('settings');

/** Default grace period for key rotation: 24 hours. */
const ROLL_GRACE_HOURS = 24;
const MAX_ACTIVE_KEYS = 25;

// Display and filter by the actual deadline even before scheduled maintenance.
function displayKey<T extends { scopes: string[] | null; fullAccess: boolean }>(
  row: T
) {
  const { fullAccess, ...visible } = row;
  return {
    ...visible,
    scopes: validStoredScopes(row.scopes, fullAccess) ? row.scopes : [],
  };
}
function effectiveStatus(at: Date) {
  return sql<string>`CASE WHEN ${saasApiKeys.status} IN ('active','expiring')
   AND (${saasApiKeys.expiresAt} <= ${at.toISOString()}::timestamptz AT TIME ZONE 'UTC'
   OR (${saasApiKeys.status}='expiring' AND ${saasApiKeys.expiresAt} IS NULL))
   THEN 'expired' ELSE ${saasApiKeys.status} END`;
}

/** Verify calling user is owner/admin of the org. */
async function requireOrgAdmin(db: DbClient, orgId: string, userId: string) {
  const members = await db
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
    .limit(2)
    .for('share');

  if (members.length !== 1 || !['owner', 'admin'].includes(members[0].role)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Only org owners and admins can manage API keys',
    });
  }
}

// Lock the actor and organization before reading key state. This serializes
// the active-key cap and prevents concurrent rotations of the same key.
async function lockIssuer(tx: DbClient, orgId: string, userId: string) {
  const [actor] = await tx
    .select({ id: user.id })
    .from(user)
    .where(
      and(
        eq(user.id, userId),
        eq(user.banned, false),
        sql`${user.isAnonymous} is not true`,
        userWritableCondition(userId)
      )
    )
    .limit(1)
    .for('share');
  if (!actor)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Account unavailable' });
  const [org] = await tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, orgId))
    .limit(1)
    .for('update');
  if (!org)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization unavailable',
    });
  await requireOrgAdmin(tx, orgId, userId);
}
async function guardedEdit<T>(
  db: DrizzleDB,
  orgId: string,
  userId: string,
  write: (tx: DrizzleDBOrTx) => Promise<T>
) {
  try {
    return await withUserWrite(db, userId, async (tx) => {
      await lockIssuer(tx, orgId, userId);
      return write(tx);
    });
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'PRECONDITION_FAILED')
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Account unavailable',
      });
    throw error;
  }
}
async function requireIssuer(userId: string, tx: DbClient) {
  if (!(await allowsAutomation(userId, tx)))
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Account security policy prevents API key issuance',
    });
}
type OperatorContext = {
  headers: Headers;
  session: {
    user: { id: string; role?: UserRole };
    session?: { id: string } | null;
  };
};
/** Only the browser of a superadmin may act on foreign keys. A key can never approve a key. */
function operatorBrowser(ctx: OperatorContext) {
  const sid = ctx.session.session?.id;
  if (
    !sid ||
    !isSuperAdmin(ctx.session.user.role) ||
    ctx.headers.has('authorization') ||
    ctx.headers.has('x-api-key')
  )
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'A superadmin browser session is required',
    });
  return { actor: ctx.session.user.id, sid };
}
async function requireLiveOperator(tx: DbClient, actor: string, sid: string) {
  const [live] = await tx
    .select({ id: session.id })
    .from(session)
    .innerJoin(user, eq(user.id, session.userId))
    .where(
      and(
        eq(session.id, sid),
        eq(user.id, actor),
        eq(user.role, Role.SUPERADMIN),
        eq(user.banned, false),
        sql`${session.expiresAt}>(clock_timestamp() AT TIME ZONE 'UTC')`,
        userWritableCondition(actor)
      )
    )
    .limit(1)
    .for('share');
  if (!live)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Operator session unavailable',
    });
}
/** Its owner may end or rename such a key, but not change what it can do or make another. */
function refuseIssued(key: { approvedAt: Date | null }) {
  if (key.approvedAt)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'This key was issued by an administrator',
    });
}
// An agent must never create, widen or end credentials, its own included.
export const apiKeysRouter = createTRPCRouter({
  // ─── Customer-facing (protectedProcedure) ──────────────────────────────

  /** List API keys for the active org. Never returns the key hash. */
  list: protectedProcedure.query(async ({ ctx }) => {
    const orgId = await getApiDeps().resolveOrgId(
      ctx.activeOrganizationId,
      ctx.session.user.id
    );

    await requireOrgAdmin(ctx.db, orgId, ctx.session.user.id);
    const status = effectiveStatus(new Date());
    const rows = await ctx.db
      .select({
        id: saasApiKeys.id,
        name: saasApiKeys.name,
        prefix: saasApiKeys.prefix,
        scopes: saasApiKeys.scopes,
        fullAccess: sql<boolean>`${saasApiKeys.scopes} IS NULL`,
        status,
        lastUsedAt: saasApiKeys.lastUsedAt,
        expiresAt: saasApiKeys.expiresAt,
        createdAt: saasApiKeys.createdAt,
      })
      .from(saasApiKeys)
      .where(eq(saasApiKeys.organizationId, orgId))
      .orderBy(desc(saasApiKeys.createdAt))
      .limit(50);
    return rows.map(displayKey);
  }),

  /** Create a new API key. Returns the plaintext key exactly once. */
  create: protectedProcedure
    .meta({ mcp: false })
    .input(
      z.object({
        name: z.string().trim().min(1).max(255),
        scopes: z.array(z.string().min(1).max(100)).max(50).nullable(),
        expiresAt: z.date().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const orgId = await getApiDeps().resolveOrgId(
        ctx.activeOrganizationId,
        ctx.session.user.id
      );
      const { created, key, prefix } = await guardedEdit(
        ctx.db,
        orgId,
        ctx.session.user.id,
        async (tx) => {
          await requireIssuer(ctx.session.user.id, tx);

          // Validate scopes if provided
          if (input.scopes !== null && input.scopes.length > 0) {
            const invalid = validateScopes(input.scopes);
            if (invalid.length > 0) {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: `Unknown scopes: ${invalid.join(', ')}`,
              });
            }
          }

          if (input.expiresAt && input.expiresAt.getTime() <= Date.now())
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Key expiration must be in the future',
            });
          // Enforce max keys per org
          const [{ total }] = await tx
            .select({ total: count() })
            .from(saasApiKeys)
            .where(
              and(
                eq(saasApiKeys.organizationId, orgId),
                eq(effectiveStatus(new Date()), 'active')
              )
            );

          if (total >= MAX_ACTIVE_KEYS) {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: `Maximum ${MAX_ACTIVE_KEYS} active API keys per organization`,
            });
          }

          const { key, hash, prefix } = generateApiKey();

          const [created] = await tx
            .insert(saasApiKeys)
            .values({
              organizationId: orgId,
              createdBy: ctx.session.user.id,
              name: input.name,
              keyHash: hash,
              prefix,
              scopes: input.scopes,
              expiresAt: input.expiresAt ?? null,
            })
            .returning({ id: saasApiKeys.id });

          if (!created)
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Key creation failed',
            });
          return { created, key, prefix };
        }
      );

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'api_key.create',
        entityType: 'api_key',
        entityId: created.id,
        metadata: { name: input.name },
      });

      dispatchWebhook(ctx.db, 'api_key.created', {
        id: created.id,
        organizationId: orgId,
        name: input.name,
        prefix,
        scopes: input.scopes,
      });

      return { id: created.id, key, prefix };
    }),

  /** Revoke an API key immediately. */
  revoke: protectedProcedure
    .meta({ mcp: false })
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const orgId = await getApiDeps().resolveOrgId(
        ctx.activeOrganizationId,
        ctx.session.user.id
      );

      const existing = await guardedEdit(
        ctx.db,
        orgId,
        ctx.session.user.id,
        async (tx) => {
          const [existing] = await tx
            .select({
              id: saasApiKeys.id,
              name: saasApiKeys.name,
              status: saasApiKeys.status,
              prefix: saasApiKeys.prefix,
            })
            .from(saasApiKeys)
            .where(
              and(
                eq(saasApiKeys.id, input.id),
                eq(saasApiKeys.organizationId, orgId)
              )
            )
            .limit(1)
            .for('update');

          if (!existing) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'API key not found',
            });
          }
          if (existing.status === 'revoked') {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Key already revoked',
            });
          }

          await tx
            .update(saasApiKeys)
            .set({ status: 'revoked', updatedAt: new Date() })
            .where(
              and(
                eq(saasApiKeys.id, input.id),
                eq(saasApiKeys.organizationId, orgId)
              )
            );

          return existing;
        }
      );
      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'api_key.revoke',
        entityType: 'api_key',
        entityId: input.id,
      });

      dispatchWebhook(ctx.db, 'api_key.revoked', {
        id: input.id,
        organizationId: orgId,
        name: existing.name,
        prefix: existing.prefix,
      });

      return { success: true };
    }),

  /**
   * Roll (rotate) an API key.
   * Creates a new key and sets the old key to expire after a grace period.
   * Both keys work during the grace window.
   */
  roll: protectedProcedure
    .meta({ mcp: false })
    .input(
      z.object({
        id: z.string().uuid(),
        gracePeriodHours: z
          .number()
          .int()
          .min(0)
          .max(168)
          .default(ROLL_GRACE_HOURS),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const orgId = await getApiDeps().resolveOrgId(
        ctx.activeOrganizationId,
        ctx.session.user.id
      );
      const { created, key, prefix, graceExpiry } = await guardedEdit(
        ctx.db,
        orgId,
        ctx.session.user.id,
        async (tx) => {
          await requireIssuer(ctx.session.user.id, tx);

          const [existing] = await tx
            .select({
              id: saasApiKeys.id,
              name: saasApiKeys.name,
              scopes: saasApiKeys.scopes,
              fullAccess: sql<boolean>`${saasApiKeys.scopes} IS NULL`,
              status: saasApiKeys.status,
              expiresAt: saasApiKeys.expiresAt,
              approvedAt: saasApiKeys.approvedAt,
            })
            .from(saasApiKeys)
            .where(
              and(
                eq(saasApiKeys.id, input.id),
                eq(saasApiKeys.organizationId, orgId)
              )
            )
            .limit(1)
            .for('update');

          if (!existing) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'API key not found',
            });
          }
          refuseIssued(existing);
          const now = Date.now();
          if (
            existing.status !== 'active' ||
            !validStoredScopes(existing.scopes, existing.fullAccess) ||
            (existing.expiresAt && existing.expiresAt.getTime() <= now)
          ) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Can only roll active keys',
            });
          }

          const graceExpiry = new Date(
            Math.min(
              existing.expiresAt?.getTime() ?? Infinity,
              now + input.gracePeriodHours * 3600000
            )
          );
          await tx
            .update(saasApiKeys)
            .set({
              status: input.gracePeriodHours === 0 ? 'revoked' : 'expiring',
              expiresAt: graceExpiry,
              updatedAt: new Date(now),
            })
            .where(
              and(
                eq(saasApiKeys.id, input.id),
                eq(saasApiKeys.organizationId, orgId)
              )
            );

          // Create the replacement key with the same name + scopes
          const { key, hash, prefix } = generateApiKey();

          const [created] = await tx
            .insert(saasApiKeys)
            .values({
              organizationId: orgId,
              createdBy: ctx.session.user.id,
              name: existing.name,
              keyHash: hash,
              prefix,
              scopes: existing.scopes,
              expiresAt: existing.expiresAt,
            })
            .returning({ id: saasApiKeys.id });

          if (!created)
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Key creation failed',
            });
          return { created, key, prefix, graceExpiry };
        }
      );

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'api_key.roll',
        entityType: 'api_key',
        entityId: created.id,
        metadata: {
          replacedKeyId: input.id,
          gracePeriodHours: input.gracePeriodHours,
        },
      });

      dispatchWebhook(ctx.db, 'api_key.rolled', {
        newKeyId: created.id,
        oldKeyId: input.id,
        organizationId: orgId,
        gracePeriodHours: input.gracePeriodHours,
      });

      return { id: created.id, key, prefix, oldKeyExpiresAt: graceExpiry };
    }),

  /** Rename an API key. */
  rename: protectedProcedure
    .meta({ mcp: false })
    .input(
      z.object({
        id: z.string().uuid(),
        name: z.string().trim().min(1).max(255),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const orgId = await getApiDeps().resolveOrgId(
        ctx.activeOrganizationId,
        ctx.session.user.id
      );

      await guardedEdit(ctx.db, orgId, ctx.session.user.id, async (tx) => {
        const [existing] = await tx
          .select({ id: saasApiKeys.id })
          .from(saasApiKeys)
          .where(
            and(
              eq(saasApiKeys.id, input.id),
              eq(saasApiKeys.organizationId, orgId)
            )
          )
          .limit(1)
          .for('update');

        if (!existing) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'API key not found',
          });
        }

        await tx
          .update(saasApiKeys)
          .set({ name: input.name, updatedAt: new Date() })
          .where(
            and(
              eq(saasApiKeys.id, input.id),
              eq(saasApiKeys.organizationId, orgId)
            )
          );
      });
      return { success: true };
    }),

  /** Update scopes on an existing key. */
  updateScopes: protectedProcedure
    .meta({ mcp: false })
    .input(
      z.object({
        id: z.string().uuid(),
        scopes: z.array(z.string().min(1).max(100)).max(50).nullable(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const orgId = await getApiDeps().resolveOrgId(
        ctx.activeOrganizationId,
        ctx.session.user.id
      );

      if (input.scopes !== null && input.scopes.length > 0) {
        const invalid = validateScopes(input.scopes);
        if (invalid.length > 0) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `Unknown scopes: ${invalid.join(', ')}`,
          });
        }
      }

      await guardedEdit(ctx.db, orgId, ctx.session.user.id, async (tx) => {
        await requireIssuer(ctx.session.user.id, tx);
        const [existing] = await tx
          .select({
            id: saasApiKeys.id,
            status: saasApiKeys.status,
            expiresAt: saasApiKeys.expiresAt,
            approvedAt: saasApiKeys.approvedAt,
          })
          .from(saasApiKeys)
          .where(
            and(
              eq(saasApiKeys.id, input.id),
              eq(saasApiKeys.organizationId, orgId)
            )
          )
          .limit(1)
          .for('update');

        if (!existing) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'API key not found',
          });
        }
        refuseIssued(existing);
        if (
          existing.status !== 'active' ||
          (existing.expiresAt && existing.expiresAt.getTime() <= Date.now())
        ) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Can only update scopes on active keys',
          });
        }

        await tx
          .update(saasApiKeys)
          .set({ scopes: input.scopes, updatedAt: new Date() })
          .where(
            and(
              eq(saasApiKeys.id, input.id),
              eq(saasApiKeys.organizationId, orgId)
            )
          );
      });
      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'api_key.update_scopes',
        entityType: 'api_key',
        entityId: input.id,
        metadata: { scopes: input.scopes },
      });

      return { success: true };
    }),

  /** Get available scopes for key creation UI. */
  getScopes: protectedProcedure.query(() => {
    return getRegisteredScopes();
  }),

  /** Get usage stats for a key (last 24h, 7d, 30d). */
  getKeyStats: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const orgId = await getApiDeps().resolveOrgId(
        ctx.activeOrganizationId,
        ctx.session.user.id
      );
      await requireOrgAdmin(ctx.db, orgId, ctx.session.user.id);

      const [existing] = await ctx.db
        .select({ id: saasApiKeys.id })
        .from(saasApiKeys)
        .where(
          and(
            eq(saasApiKeys.id, input.id),
            eq(saasApiKeys.organizationId, orgId)
          )
        )
        .limit(1);

      if (!existing) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'API key not found',
        });
      }

      const now = new Date();
      const day = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const week = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const month = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

      const [stats] = await ctx.db
        .select({
          last24h: count(
            sql`CASE WHEN ${saasApiRequestLogs.createdAt} >= ${day} THEN 1 END`
          ),
          last7d: count(
            sql`CASE WHEN ${saasApiRequestLogs.createdAt} >= ${week} THEN 1 END`
          ),
          last30d: count(),
        })
        .from(saasApiRequestLogs)
        .where(
          and(
            eq(saasApiRequestLogs.apiKeyId, input.id),
            gte(saasApiRequestLogs.createdAt, month)
          )
        );

      if (!stats)
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Key statistics unavailable',
        });
      return stats;
    }),

  // ─── Admin (sectionProcedure) ──────────────────────────────────────────

  /** Admin: browse all API request logs with pagination. */
  adminGetLogs: apiAdminProcedure
    .input(
      z.object({
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
        apiKeyId: z.string().uuid().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const { page, pageSize, offset } = parsePagination(input);
      const conditions = [];

      if (input.apiKeyId) {
        conditions.push(eq(saasApiRequestLogs.apiKeyId, input.apiKeyId));
      }

      const where = conditions.length > 0 ? and(...conditions) : undefined;

      const [[countRow], logs] = await Promise.all([
        ctx.db.select({ total: count() }).from(saasApiRequestLogs).where(where),
        ctx.db
          .select()
          .from(saasApiRequestLogs)
          .where(where)
          .orderBy(desc(saasApiRequestLogs.createdAt))
          .limit(pageSize)
          .offset(offset),
      ]);

      return paginatedResult(logs, countRow?.total ?? 0, page, pageSize);
    }),

  /**
   * A superadmin issues a key for another account, for example a staff member, who may not make
   * keys. The agent acts with the current role of that account. Read-only unless asked otherwise.
   */
  adminIssue: superadminProcedure
    .meta({ mcp: false })
    .input(
      z.strictObject({
        email: z.string().trim().toLowerCase().email().max(254),
        name: z.string().trim().min(1).max(255),
        readOnly: z.boolean().default(true),
        expiresInDays: z.number().int().min(1).max(365).default(30),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { actor, sid } = operatorBrowser(ctx);
      const owners = await ctx.db
        .select({ id: user.id })
        .from(user)
        .where(sql`lower(${user.email})=${input.email}`)
        .limit(2);
      const [owner] = owners;
      if (!owner || owners.length !== 1)
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No account with this e-mail',
        });
      const orgId = await getApiDeps().resolveOrgId(null, owner.id);
      const issued = await guardedEdit(ctx.db, orgId, owner.id, async (tx) => {
        await requireLiveOperator(tx, actor, sid);
        const [{ total }] = await tx
          .select({ total: count() })
          .from(saasApiKeys)
          .where(
            and(
              eq(saasApiKeys.organizationId, orgId),
              eq(effectiveStatus(new Date()), 'active')
            )
          );
        if (total >= MAX_ACTIVE_KEYS)
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: `Maximum ${MAX_ACTIVE_KEYS} active API keys per organization`,
          });
        const { key, hash, prefix } = generateApiKey();
        const now = new Date();
        const expiresAt = new Date(
          now.getTime() + input.expiresInDays * 86_400_000
        );
        const [created] = await tx
          .insert(saasApiKeys)
          .values({
            organizationId: orgId,
            createdBy: owner.id,
            name: input.name,
            keyHash: hash,
            prefix,
            scopes: [MCP_SCOPE],
            expiresAt,
            approvedBy: actor,
            approvedAt: now,
            readOnly: input.readOnly,
          })
          .returning({ id: saasApiKeys.id });
        if (!created)
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Key creation failed',
          });
        await tx.insert(cmsAuditLog).values({
          userId: actor,
          action: 'api_key.admin_issue',
          entityType: 'api_key',
          entityId: created.id,
          metadata: {
            organizationId: orgId,
            ownerId: owner.id,
            readOnly: input.readOnly,
          },
        });
        return { id: created.id, key, prefix, expiresAt };
      });
      dispatchWebhook(ctx.db, 'api_key.created', {
        id: issued.id,
        organizationId: orgId,
        name: input.name,
        prefix: issued.prefix,
        scopes: [MCP_SCOPE],
      });
      return issued;
    }),

  // Cross-organization emergency revocation is never available to a bearer or an MCP caller.
  adminRevoke: superadminProcedure
    .meta({ mcp: false })
    .input(
      z.strictObject({
        id: z.string().uuid(),
        organizationId: z.string().min(1).max(255),
        prefix: z.string().min(1).max(20),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { actor, sid } = operatorBrowser(ctx);
      const removed = await ctx.db.transaction(async (tx) => {
        await requireLiveOperator(tx, actor, sid);
        const [revoked] = await tx
          .update(saasApiKeys)
          .set({ status: 'revoked', updatedAt: new Date() })
          .where(
            and(
              eq(saasApiKeys.id, input.id),
              eq(saasApiKeys.organizationId, input.organizationId),
              eq(saasApiKeys.prefix, input.prefix),
              sql`${effectiveStatus(new Date())} in ('active','expiring')`
            )
          )
          .returning({
            id: saasApiKeys.id,
            name: saasApiKeys.name,
            prefix: saasApiKeys.prefix,
            organizationId: saasApiKeys.organizationId,
          });
        if (!revoked)
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Refresh the API key list before retrying',
          });
        await tx.insert(cmsAuditLog).values({
          userId: actor,
          action: 'api_key.admin_revoke',
          entityType: 'api_key',
          entityId: revoked.id,
          metadata: { organizationId: revoked.organizationId },
        });
        return revoked;
      });
      dispatchWebhook(ctx.db, 'api_key.revoked', removed);
      return { success: true };
    }),

  /** Admin: list all API keys across all orgs. */
  adminListKeys: apiAdminProcedure
    .input(
      z.object({
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
        status: z.enum(['active', 'expiring', 'revoked', 'expired']).optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const { page, pageSize, offset } = parsePagination(input);
      const conditions = [];
      const status = effectiveStatus(new Date());
      if (input.status) {
        conditions.push(eq(status, input.status));
      }

      const where = conditions.length > 0 ? and(...conditions) : undefined;

      const [[countRow], keys] = await Promise.all([
        ctx.db.select({ total: count() }).from(saasApiKeys).where(where),
        ctx.db
          .select({
            id: saasApiKeys.id,
            organizationId: saasApiKeys.organizationId,
            createdBy: saasApiKeys.createdBy,
            ownerEmail: user.email,
            ownerRole: user.role,
            approved: sql<boolean>`${saasApiKeys.approvedAt} IS NOT NULL`,
            readOnly: saasApiKeys.readOnly,
            name: saasApiKeys.name,
            prefix: saasApiKeys.prefix,
            scopes: saasApiKeys.scopes,
            fullAccess: sql<boolean>`${saasApiKeys.scopes} IS NULL`,
            status,
            lastUsedAt: saasApiKeys.lastUsedAt,
            expiresAt: saasApiKeys.expiresAt,
            createdAt: saasApiKeys.createdAt,
          })
          .from(saasApiKeys)
          .leftJoin(user, eq(user.id, saasApiKeys.createdBy))
          .where(where)
          .orderBy(desc(saasApiKeys.createdAt), desc(saasApiKeys.id))
          .limit(pageSize)
          .offset(offset),
      ]);

      return {
        ...paginatedResult(
          keys.map(displayKey),
          countRow?.total ?? 0,
          page,
          pageSize
        ),
        canRevoke:
          isSuperAdmin(ctx.session.user.role) &&
          Boolean(ctx.session.session?.id) &&
          !ctx.headers.has('authorization') &&
          !ctx.headers.has('x-api-key'),
      };
    }),
});
