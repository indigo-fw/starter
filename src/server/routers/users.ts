import {
  createTRPCRouter,
  protectedProcedure,
  sectionProcedure,
} from '../trpc';
import { TRPCError } from '@trpc/server';
import {
  type SQL,
  and,
  count,
  desc,
  eq,
  ilike,
  inArray,
  or,
  sql,
} from 'drizzle-orm';
import { z } from 'zod';

import {
  fetchOrNotFound,
  paginatedResult,
  parsePagination,
} from '@/core/crud/admin-crud';
import { MAX_PAGE } from '@/core/crud/router-schemas';
import { anonymizeUser, readPendingErasures } from '@/core/lib/analytics/gdpr';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { invalidateUserSessions } from '@/core/lib/auth/session-invalidation';
import { requireRecentSession } from '@/core/lib/auth/session-policy';
import { logAudit } from '@/core/lib/infra/audit';
import { registerHook, runHook } from '@/core/lib/module/module-hooks';
import { patchUserPrefs } from '@/core/lib/preferences';
import { Policy, ROLES, Role, isSuperAdmin } from '@/core/policy';
import { db } from '@/server/db';
import { cmsUserPreferences, session, user } from '@/server/db/schema';
import { cmsAuditLog } from '@/server/db/schema/audit';
import { verification } from '@/server/db/schema/auth';

// A staff change of an address keeps the previous one in the audit log until the account is erased.
registerHook(
  'user.anonymize',
  async (userId) => {
    await db
      .update(cmsAuditLog)
      .set({ metadata: sql`${cmsAuditLog.metadata} - 'previousEmail'` })
      .where(
        and(
          eq(cmsAuditLog.entityType, 'user'),
          eq(cmsAuditLog.entityId, userId),
          sql`${cmsAuditLog.metadata} ? 'previousEmail'`
        )
      );
  },
  { id: 'core.users.previous-email' }
);

function staffBrowser(
  ctx: {
    headers: Headers;
    session: {
      user: { id: string };
      session?: { id: string; userId: string; token: string } | null;
    };
  },
  browserId: string,
  resume: boolean
) {
  const browser = ctx.session.session;
  if (
    !browser?.id ||
    browser.id !== browserId ||
    !browser.token ||
    browser.userId !== ctx.session.user.id ||
    isImpersonation(browser) ||
    ctx.headers.has('authorization') ||
    ctx.headers.has('x-api-key')
  )
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Current staff browser required',
    });

  return {
    id: browser.id,
    userId: browser.userId,
    token: browser.token,
    resume,
  };
}

const usersProcedure = sectionProcedure('users');

/** Limited staff look after members. Roles and staff accounts belong to those who manage roles. */
function assertAccountControl(actor: string, target: string, change?: string) {
  if (Policy.for(actor).can('privilege.manage_roles')) return;
  if (Policy.for(target).canAccessAdmin() || (change && change !== target))
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Only an administrator can change staff accounts and roles',
    });
}
// Dashboard patches must never replace consent or undo a signed one-click unsubscribe.
const displayPreferenceKey = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (key) =>
      ![
        'emailChannels',
        'emailChannelRevisions',
        'pushChannelRevisions',
        'newsletterConsent',
        'pushChannels',
        'chatReachOut',
        'chatWinBack',
        'retentionMail',
        'chatLevelVisibility',
        'chatClock',
        '__proto__',
        'constructor',
        'prototype',
      ].includes(key)
  );

export const usersRouter = createTRPCRouter({
  /** List users with search, filters and pagination */
  list: usersProcedure
    .input(
      z.object({
        search: z.string().max(100).optional(),
        role: z.string().max(20).optional(),
        state: z.enum(['registered', 'guest', 'banned']).optional(),
        /** Filters of the project, see the hook user.list.filter. */
        filters: z
          .record(z.string().max(30), z.string().max(100))
          .refine((value) => Object.keys(value).length <= 10)
          .optional(),
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
      })
    )
    .query(async ({ ctx, input }) => {
      const { page, pageSize, offset } = parsePagination(input);

      const conditions: SQL[] = [];
      const search = input.search?.trim();
      if (search) {
        const ids = new Set([search]);
        await runHook('user.list.search', search, ids);
        const match = or(
          ilike(user.name, `%${search}%`),
          ilike(user.email, `%${search}%`),
          inArray(user.id, [...ids].slice(0, 100))
        );
        if (match) conditions.push(match);
      }
      if (input.role) {
        conditions.push(eq(user.role, input.role));
      }
      if (input.state === 'banned') conditions.push(eq(user.banned, true));
      else if (input.state)
        conditions.push(
          input.state === 'guest'
            ? sql`${user.isAnonymous} IS TRUE`
            : sql`${user.isAnonymous} IS NOT TRUE`
        );

      if (input.filters)
        await runHook('user.list.filter', input.filters, conditions);

      const where = conditions.length > 0 ? and(...conditions) : undefined;

      const [items, [countRow]] = await Promise.all([
        ctx.db
          .select({
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            banned: user.banned,
            banReason: user.banReason,
            guest: user.isAnonymous,
            createdAt: user.createdAt,
            image: user.image,
          })
          .from(user)
          .where(where)
          .orderBy(desc(user.createdAt), desc(user.id))
          .offset(offset)
          .limit(pageSize),
        ctx.db.select({ count: count() }).from(user).where(where),
      ]);

      const activity: { lastMessageAt?: ReadonlyMap<string, Date> } = {};
      const current = ctx.session.session;
      if (items.length && current?.id && !isImpersonation(current)) {
        const { id, role } = ctx.session.user;
        await runHook(
          'user.list.activity',
          {
            headers: ctx.headers,
            session: { user: { id, role }, session: { id: current.id } },
          },
          items.map((row) => row.id),
          activity
        );
      }
      const facts = new Map<string, { plan: string | null; tokens: number }>();
      await runHook(
        'user.list.facts',
        items.map((row) => row.id),
        facts
      );
      const result = paginatedResult(
        items.map((row) => ({ ...row, facts: facts.get(row.id) ?? null })),
        countRow?.count ?? 0,
        page,
        pageSize
      );
      const dates = activity.lastMessageAt;
      if (!dates) return { ...result, activity: undefined };
      return {
        ...result,
        activity: items.map(({ id }) => ({
          id,
          lastMessageAt: dates.get(id) ?? null,
        })),
      };
    }),

  /** Get single user */
  get: usersProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      return fetchOrNotFound<typeof user.$inferSelect>(
        ctx.db,
        user,
        input.id,
        'User'
      );
    }),

  /** Update user role */
  updateRole: usersProcedure
    .meta({ mcp: false })
    .input(
      z.object({
        id: z.string(),
        role: z.enum(ROLES),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const actorRole = ctx.session.user.role as string;

      await requireRecentSession(ctx.session.user.id, ctx.session.session?.id);
      // Only superadmin can promote to/demote from superadmin
      const [target] = await ctx.db
        .select({ role: user.role })
        .from(user)
        .where(eq(user.id, input.id))
        .limit(1);

      if (!target) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }
      assertAccountControl(actorRole, target.role, input.role);

      if (
        (target.role === Role.SUPERADMIN || input.role === Role.SUPERADMIN) &&
        !isSuperAdmin(actorRole)
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only superadmin can promote to or demote from superadmin',
        });
      }

      await ctx.db
        .update(user)
        .set({ role: input.role, updatedAt: new Date() })
        .where(eq(user.id, input.id));

      // The role rides in the cookie-cached session for up to 5 min, so a
      // demotion (or promotion) would otherwise not bite until then.
      void invalidateUserSessions(input.id);

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'user.updateRole',
        entityType: 'user',
        entityId: input.id,
        metadata: { from: target.role, to: input.role },
      });

      return { success: true };
    }),

  /** Ban a user */
  ban: usersProcedure
    .input(
      z.object({
        id: z.string(),
        reason: z.string().trim().min(3).max(500),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const [target] = await ctx.db
        .select({ role: user.role })
        .from(user)
        .where(eq(user.id, input.id))
        .limit(1);

      if (!target) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }
      assertAccountControl(ctx.session.user.role as string, target.role);

      if (isSuperAdmin(target.role)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Cannot ban a superadmin',
        });
      }

      await ctx.db
        .update(user)
        .set({
          banned: true,
          banReason: input.reason,
          updatedAt: new Date(),
        })
        .where(eq(user.id, input.id));

      // A ban must bite now, not at the next DB lookup: drop the user's
      // sessions AND void the cookie-cached ones (see session-invalidation.ts).
      await ctx.db.delete(session).where(eq(session.userId, input.id));
      void invalidateUserSessions(input.id);

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'user.ban',
        entityType: 'user',
        entityId: input.id,
        metadata: { reason: input.reason },
      });
      await runHook('user.banned', {
        userId: input.id,
        actorId: ctx.session.user.id,
        reason: input.reason,
      });

      return { success: true };
    }),

  /** Unban a user */
  unban: usersProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const [target] = await ctx.db
        .select({ role: user.role, banned: user.banned })
        .from(user)
        .where(eq(user.id, input.id))
        .limit(1);
      if (!target)
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      assertAccountControl(ctx.session.user.role as string, target.role);
      await ctx.db
        .update(user)
        .set({
          banned: false,
          banReason: null,
          banExpires: null,
          updatedAt: new Date(),
        })
        .where(eq(user.id, input.id));

      logAudit({
        db: ctx.db,
        userId: ctx.session.user.id,
        action: 'user.unban',
        entityType: 'user',
        entityId: input.id,
      });
      if (target.banned)
        await runHook('user.unbanned', {
          userId: input.id,
          actorId: ctx.session.user.id,
        });

      return { success: true };
    }),

  pendingErasures: usersProcedure
    .input(
      z.object({
        browserId: z.string().min(1).max(200),
        after: z.string().uuid().optional(),
      })
    )
    // Explicit, uncached staff read. A list of pending accounts must not live in the query cache.
    .mutation(async ({ ctx, input }) => {
      const browser = staffBrowser(ctx, input.browserId, false);
      return readPendingErasures(ctx.db, browser, input.after);
    }),
  /** GDPR: anonymize a user (delete PII, ban account) */
  gdprAnonymize: usersProcedure
    .meta({ mcp: false })
    .input(
      z.object({
        id: z.string().uuid(),
        browserId: z.string().min(1).max(200),
        mode: z.enum(['full', 'pseudonymize']).default('full'),
        resume: z.boolean().default(false),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (!Policy.for(ctx.session.user.role).can('privilege.manage_roles'))
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Ask an administrator to erase this account.',
        });
      try {
        const browser = staffBrowser(ctx, input.browserId, input.resume);
        await anonymizeUser(
          ctx.db,
          input.id,
          ctx.session.user.id,
          input.mode,
          browser
        );
        return { success: true };
      } catch (err) {
        // anonymizeUser's refusals are TRPCErrors with the right code. Anything
        // else is an infrastructure failure: generic message to the client, the
        // real one reaches the logging middleware via `cause`.
        if (err instanceof TRPCError) throw err;
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Anonymization failed',
          cause: err,
        });
      }
    }),

  /** Update user profile fields */
  update: usersProcedure
    .input(
      z.object({
        id: z.string(),
        name: z.string().max(100).optional(),
        email: z.string().email().max(255).optional(),
        role: z.enum(ROLES).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const [target] = await ctx.db
        .select({ role: user.role, email: user.email })
        .from(user)
        .where(eq(user.id, input.id))
        .limit(1);

      if (!target) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }
      assertAccountControl(
        ctx.session.user.role as string,
        target.role,
        input.role
      );

      // Only a superadmin may modify a superadmin — guards email/name/role alike.
      // Without this, a non-superadmin could set a superadmin's email to their own
      // and trigger a password-reset takeover.
      if (
        isSuperAdmin(target.role) &&
        !isSuperAdmin(ctx.session.user.role as string)
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only superadmin can modify a superadmin',
        });
      }

      // Role change RBAC — same as updateRole
      if (input.role && input.role !== target.role) {
        const actorRole = ctx.session.user.role as string;
        if (
          (target.role === Role.SUPERADMIN || input.role === Role.SUPERADMIN) &&
          !isSuperAdmin(actorRole)
        ) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only superadmin can promote to or demote from superadmin',
          });
        }
      }

      const changeEmail =
        input.email !== undefined && input.email !== target.email;
      const changeRole = input.role !== undefined && input.role !== target.role;
      if (changeEmail || changeRole)
        await requireRecentSession(
          ctx.session.user.id,
          ctx.session.session?.id
        );

      // The form also posts unchanged values. Never replay a stale role or email
      // when another operator has changed them since this read.
      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (input.name !== undefined) updates.name = input.name;
      if (changeEmail) updates.email = input.email;
      if (changeRole) updates.role = input.role;

      await ctx.db.transaction(async (tx) => {
        const [updated] = await tx
          .update(user)
          .set(updates)
          .where(
            and(
              eq(user.id, input.id),
              eq(user.role, target.role),
              eq(user.email, target.email)
            )
          )
          .returning({ id: user.id });
        if (!updated)
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'User changed, reload before saving',
          });
        if (changeEmail) {
          // Whoever still holds the former address must not get in with it.
          await tx.delete(session).where(eq(session.userId, input.id));
          await tx
            .delete(verification)
            .where(
              and(
                eq(verification.value, input.id),
                sql`${verification.identifier} like 'reset-password:%'`
              )
            );
        }
        // Only the settings section reads metadata, so limited staff never see the former address.
        await tx.insert(cmsAuditLog).values({
          userId: ctx.session.user.id,
          action: 'user.update',
          entityType: 'user',
          entityId: input.id,
          metadata: {
            fields: Object.keys(updates).filter((k) => k !== 'updatedAt'),
            ...(changeEmail ? { previousEmail: target.email } : {}),
          },
        });
      });
      if (changeEmail || changeRole) void invalidateUserSessions(input.id);
      if (changeEmail)
        await runHook('user.emailChanged', input.id, target.email);

      return { success: true };
    }),

  /** Login history (sessions) for a user */
  loginHistory: usersProcedure
    .input(
      z.object({
        userId: z.string(),
        page: z.number().int().min(1).max(MAX_PAGE).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
      })
    )
    .query(async ({ ctx, input }) => {
      const { page, pageSize, offset } = parsePagination(input);

      const [items, [countRow]] = await Promise.all([
        ctx.db
          .select({
            id: session.id,
            ipAddress: session.ipAddress,
            userAgent: session.userAgent,
            createdAt: session.createdAt,
            expiresAt: session.expiresAt,
          })
          .from(session)
          .where(eq(session.userId, input.userId))
          .orderBy(desc(session.createdAt))
          .offset(offset)
          .limit(pageSize),
        ctx.db
          .select({ count: count() })
          .from(session)
          .where(eq(session.userId, input.userId)),
      ]);

      const activity: { lastMessageAt?: ReadonlyMap<string, Date> } = {};
      const current = ctx.session.session;
      if (items.length && current?.id && !isImpersonation(current)) {
        const { id, role } = ctx.session.user;
        await runHook(
          'user.list.activity',
          {
            headers: ctx.headers,
            session: { user: { id, role }, session: { id: current.id } },
          },
          items.map((row) => row.id),
          activity
        );
      }
      const facts = new Map<string, { plan: string | null; tokens: number }>();
      await runHook(
        'user.list.facts',
        items.map((row) => row.id),
        facts
      );
      const result = paginatedResult(
        items.map((row) => ({ ...row, facts: facts.get(row.id) ?? null })),
        countRow?.count ?? 0,
        page,
        pageSize
      );
      const dates = activity.lastMessageAt;
      if (!dates) return { ...result, activity: undefined };
      return {
        ...result,
        activity: items.map(({ id }) => ({
          id,
          lastMessageAt: dates.get(id) ?? null,
        })),
      };
    }),

  /** Count users by role */
  counts: usersProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db
      .select({
        role: user.role,
        count: count(),
      })
      .from(user)
      .groupBy(user.role);

    const result: Record<string, number> = { all: 0 };
    for (const row of rows) {
      result[row.role] = row.count;
      result.all += row.count;
    }
    return result;
  }),

  // ─── User Preferences ──────────────────────────────────────────────────────
  // Every authenticated user can read/write their own preferences (not section-gated).

  /** Get current user's preferences */
  getPreferences: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id;
    const [row] = await ctx.db
      .select({ data: cmsUserPreferences.data })
      .from(cmsUserPreferences)
      .where(eq(cmsUserPreferences.userId, userId))
      .limit(1);

    // The dashboard never needs chat turn IDs, leases or consent bindings.
    const data: Record<string, unknown> = { ...(row?.data ?? {}) };
    delete data.chatReachOut;
    delete data.chatWinBack;
    delete data.retentionMail;
    delete data.chatLevelVisibility;
    delete data.chatClock;
    delete data.emailChannelRevisions;
    delete data.pushChannelRevisions;
    return data;
  }),

  /** Set a single preference key */
  setPreference: protectedProcedure
    .input(
      z.object({
        key: displayPreferenceKey,
        value: z.unknown(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;

      await patchUserPrefs(userId, { [input.key]: input.value }, ctx.db);

      return { success: true };
    }),

  /** Batch update multiple preference keys */
  updatePreferences: protectedProcedure
    .input(
      z.object({
        preferences: z
          .record(displayPreferenceKey, z.unknown())
          .refine((obj) => Object.keys(obj).length <= 30, {
            message: 'Max 30 keys per batch',
          }),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;

      await patchUserPrefs(userId, input.preferences, ctx.db);

      return { success: true };
    }),
});
