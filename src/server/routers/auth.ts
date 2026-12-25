import {
  appealProcedure,
  createTRPCRouter,
  protectedProcedure,
  publicProcedure,
} from '../trpc';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, gt, ne, sql } from 'drizzle-orm';
import { z } from 'zod';

import { syncUserGeo } from '@/core/lib/analytics/user-geo';
import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { changeInbox, inboxInput } from '@/core/lib/auth/inbox-change';
import { requireRecentSession } from '@/core/lib/auth/session-policy';
import { hasRequestMarketingConsent } from '@/core/lib/consent/storage';
import {
  listAgentAccess,
  revokeAgent,
  revokeAgentTokens,
} from '@/core/lib/mcp/oauth-tokens';
import { hasHook, runGuard } from '@/core/lib/module/module-hooks';
import { auth } from '@/lib/auth';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { session, user } from '@/server/db/schema/auth';

type BrowserSession = { id: string; token: string; userId: string };

function currentBrowser(owner: string, browser?: BrowserSession) {
  if (
    !browser?.id ||
    !browser.token ||
    browser.userId !== owner ||
    isImpersonation(browser)
  )
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Current browser session required',
    });
  return browser;
}

// The session cookie can change while a settings form or dialog is open.
// The client id is only a precondition. Identity always comes from the session.
const browserInput = z.string().min(1).max(200);
function settingsBrowser(
  owner: string,
  browser: BrowserSession | undefined,
  expected: string
) {
  const current = currentBrowser(owner, browser);
  if (expected !== current.id)
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Current browser session changed',
    });
  return current;
}

function unexpired() {
  return gt(session.expiresAt, sql`(clock_timestamp() AT TIME ZONE 'UTC')`);
}

async function lockCurrentBrowser(
  tx: DrizzleDBOrTx,
  owner: string,
  browser: BrowserSession,
  action: 'settings' | 'erasure' = 'settings'
) {
  // Serialize competing browser revocations and factor changes in the same lock order.
  const [account] = await tx
    .select({ id: user.id, banned: user.banned })
    .from(user)
    .where(eq(user.id, owner))
    .limit(1)
    .for('update');
  const [active] = await tx
    .select({ id: session.id })
    .from(session)
    .where(
      and(
        eq(session.id, browser.id),
        eq(session.userId, owner),
        eq(session.token, browser.token),
        unexpired()
      )
    )
    .limit(1)
    .for('share');
  if (!account || !active)
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Current session ended',
    });
  if (account.banned && action !== 'erasure')
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Account unavailable' });
  return { ...active, banned: account.banned };
}
async function endOtherSessions(
  db: DrizzleDB,
  owner: string,
  browser: BrowserSession,
  target?: string
) {
  if (target === browser.id)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Use sign out for the current browser',
    });
  return withUserWrite(db, owner, async (tx) => {
    const active = await lockCurrentBrowser(tx, owner, browser);
    await requireRecentSession(owner, active.id, tx);
    const removal = tx
      .delete(session)
      .where(
        and(
          eq(session.userId, owner),
          ne(session.id, active.id),
          target ? and(eq(session.id, target), unexpired()) : undefined
        )
      );
    if (!target) {
      await removal;
      await revokeAgentTokens(tx, owner);
      return { success: true };
    }
    const removed = await removal.returning({ id: session.id });
    if (!removed.length)
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
    return { success: true };
  });
}

// Account settings belong to the browser that shows them, so agents never see those actions.
export const authRouter = createTRPCRouter({
  getSession: publicProcedure.meta({ mcp: false }).query(({ ctx }) => {
    if (!ctx.session) return null;
    const { user, session: browser } = ctx.session;
    return {
      user,
      session: {
        id: browser.id,
        createdAt: browser.createdAt,
        expiresAt: browser.expiresAt,
        activeOrganizationId: ctx.activeOrganizationId,
      },
    };
  }),

  me: protectedProcedure
    .meta({
      mcp: {
        description:
          'Get the currently authenticated user (id, email, role). Call this first to confirm who you are acting as.',
        readOnly: true,
      },
    })
    .query(({ ctx }) => {
      return ctx.session.user;
    }),

  /**
   * Sync geo data (country, state, timezone, currency, IP) to the user record.
   * Called once per session from the client. Updates only if IP changed or fields are empty.
   */
  syncGeo: protectedProcedure.meta({ mcp: false }).mutation(async ({ ctx }) => {
    if (isImpersonation(ctx.session.session)) return { synced: false };
    const { synced } = await syncUserGeo(ctx.session.user.id, ctx.headers);
    return { synced };
  }),

  updateProfile: protectedProcedure
    .meta({ mcp: false })
    .input(
      z.object({
        browserId: browserInput,
        name: z.string().trim().min(1).max(100),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const owner = ctx.session.user.id,
        browser = settingsBrowser(owner, ctx.session.session, input.browserId);
      return withUserWrite(ctx.db, owner, async (tx) => {
        await lockCurrentBrowser(tx, owner, browser);
        await tx
          .update(user)
          .set({ name: input.name, updatedAt: new Date() })
          .where(eq(user.id, owner));
        return { success: true };
      });
    }),

  /** Save user's preferred UI locale. Called by LanguageSwitcher (fire-and-forget). */
  setPreferredLocale: protectedProcedure
    .input(z.object({ locale: z.string().max(5) }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .update(user)
        .set({ lang: input.locale || null, updatedAt: new Date() })
        .where(eq(user.id, ctx.session.user.id));
    }),

  changeEmail: protectedProcedure
    .meta({ mcp: false })
    .input(inboxInput)
    .mutation(async ({ ctx, input }) => {
      const owner = ctx.session.user.id;
      const browser = settingsBrowser(
        owner,
        ctx.session.session,
        input.browserId
      );
      const { password } = await auth.$context;
      return changeInbox(ctx.db, owner, input, {
        async lock(tx) {
          await lockCurrentBrowser(tx, owner, browser);
        },
        verify: (args) => password.verify(args),
        async deliver(job) {
          const { enqueueInboxCode } = await import('@/core/lib/email/queue');
          await enqueueInboxCode(job);
        },
      });
    }),

  changePassword: protectedProcedure
    .meta({ mcp: false })
    .input(
      z.object({
        browserId: browserInput,
        currentPassword: z.string().min(1).max(200),
        newPassword: z.string().min(6).max(200),
      })
    )
    .mutation(async ({ ctx, input }) => {
      settingsBrowser(
        ctx.session.user.id,
        ctx.session.session,
        input.browserId
      );
      try {
        await auth.api.changePassword({
          headers: ctx.headers,
          body: {
            currentPassword: input.currentPassword,
            newPassword: input.newPassword,
          },
        });
        await revokeAgentTokens(ctx.db, ctx.session.user.id);
        return { success: true };
      } catch {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Current password is incorrect',
        });
      }
    }),

  // appealProcedure, not protectedProcedure: a ban must not remove the user's
  // GDPR Art. 17 erasure path. Scoped to the caller's own id as always.
  deleteAccount: appealProcedure
    .meta({ mcp: false })
    .input(z.object({ browserId: browserInput }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const browser = settingsBrowser(
        userId,
        ctx.session.session,
        input.browserId
      );
      if (!ctx.session.user.banned)
        await requireRecentSession(userId, ctx.session.session?.id);
      const { anonymizeUser } = await import('@/core/lib/analytics/gdpr');

      try {
        await anonymizeUser(ctx.db, userId, undefined, 'full', async (tx) => {
          const active = await lockCurrentBrowser(
            tx,
            userId,
            browser,
            'erasure'
          );
          // Both the request and locked account must still qualify for the ban exception.
          if (!ctx.session.user.banned || !active.banned)
            await requireRecentSession(userId, active.id, tx);
        });
      } catch (err) {
        // anonymizeUser's refusals are TRPCErrors with the right code. Anything
        // else is an infrastructure failure: the client gets a generic message,
        // the logging middleware gets the real one via `cause`.
        if (err instanceof TRPCError) throw err;
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Account deletion failed',
          cause: err,
        });
      }

      return { success: true };
    }),

  activeSessions: protectedProcedure
    .meta({ mcp: false })
    .input(z.object({ browserId: browserInput }))
    .query(async ({ ctx, input }) => {
      const owner = ctx.session.user.id;
      const browser = settingsBrowser(
        owner,
        ctx.session.session,
        input.browserId
      );
      const isCurrent = sql<boolean>`${session.id} = ${browser.id}`;
      return ctx.db
        .select({
          id: session.id,
          ipAddress: session.ipAddress,
          userAgent: session.userAgent,
          createdAt: session.createdAt,
          isCurrent,
        })
        .from(session)
        .where(
          and(
            eq(session.userId, owner),
            unexpired(),
            sql`exists(select 1 from ${session} as live where live.user_id=${owner} and live.id=${browser.id} and live.token=${browser.token} and live.expires_at>(clock_timestamp() AT TIME ZONE 'UTC'))`
          )
        )
        .orderBy(desc(isCurrent), desc(session.createdAt), session.id)
        .limit(50);
    }),

  revokeSession: protectedProcedure
    .meta({ mcp: false })
    .input(
      z.object({
        sessionId: z.string().min(1).max(200),
        browserId: browserInput,
      })
    )
    .mutation(async ({ ctx, input }) => {
      const owner = ctx.session.user.id;
      return endOtherSessions(
        ctx.db,
        owner,
        settingsBrowser(owner, ctx.session.session, input.browserId),
        input.sessionId
      );
    }),

  /** Applications the owner allowed to act for the account. */
  connectedApplications: protectedProcedure
    .meta({ mcp: false })
    .input(z.object({ browserId: browserInput }))
    .query(async ({ ctx, input }) => {
      const owner = ctx.session.user.id;
      settingsBrowser(owner, ctx.session.session, input.browserId);
      return listAgentAccess(ctx.db, owner);
    }),

  disconnectApplication: protectedProcedure
    .meta({ mcp: false })
    .input(
      z.object({
        clientId: z.string().min(1).max(200),
        browserId: browserInput,
      })
    )
    .mutation(async ({ ctx, input }) => {
      const owner = ctx.session.user.id;
      settingsBrowser(owner, ctx.session.session, input.browserId);
      if (!(await revokeAgent(ctx.db, owner, input.clientId)))
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Application not found',
        });
      return { success: true };
    }),

  /** Capture marketing attribution after registration (ref code, UTM params, referrer, etc.)
   *  Uses module hooks — no-ops if core-affiliates is not installed. */
  captureAttribution: protectedProcedure
    .meta({ mcp: false })
    .input(
      z.object({
        owner: z.string().min(1).max(200),
        refCode: z.string().max(255).optional(),
        utmSource: z.string().max(255).optional(),
        utmMedium: z.string().max(255).optional(),
        utmCampaign: z.string().max(500).optional(),
        extra: z.record(z.string(), z.string().max(2000)).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { owner, ...data } = input;
      if (
        owner !== ctx.session.user.id ||
        !ctx.session.session?.id ||
        isImpersonation(ctx.session.session) ||
        ctx.headers.has('authorization') ||
        ctx.headers.has('x-api-key') ||
        !hasRequestMarketingConsent(ctx.headers)
      )
        throw new TRPCError({ code: 'FORBIDDEN' });
      if (!hasHook('attribution.capture')) return { success: false };
      try {
        await runGuard('attribution.capture', ctx.session.user.id, data, {
          sessionId: ctx.session.session.id,
          activeOrganizationId: ctx.activeOrganizationId ?? null,
        });
      } catch {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Attribution unavailable',
        });
      }
      return { success: true };
    }),

  revokeAllSessions: protectedProcedure
    .meta({ mcp: false })
    .input(z.object({ browserId: browserInput }))
    .mutation(async ({ ctx, input }) => {
      const owner = ctx.session.user.id;
      return endOtherSessions(
        ctx.db,
        owner,
        settingsBrowser(owner, ctx.session.session, input.browserId)
      );
    }),
});
