/**
 * Auto-discovery of MCP tools from a tRPC router.
 *
 * Walks `router._def.procedures` (a flat map keyed by dotted path) and emits one
 * resolved tool per procedure. A procedure opts out by setting
 * `.meta({ mcp: false })`. Everything else is included by default — the
 * convention is that writing a tRPC procedure ALSO makes it agent-callable.
 * A permanent delete is never a tool: an agent can use the trash, and a person
 * empties it. `src/config/mcp-tools.ts` hides and promotes further tools.
 *
 * Authorisation is enforced at tRPC time (the procedure's own middleware
 * chain runs), so an under-privileged agent simply sees FORBIDDEN at call
 * time. We don't filter the catalog by role to keep the agent's tool list
 * stable across users.
 */
import type {
  McpInvocationContext,
  McpMeta,
  ProjectMcpTools,
  ResolvedMcpTool,
} from './types';
import { type AnyRouter, TRPCError } from '@trpc/server';
import { type ZodTypeAny, z } from 'zod';

import { withActionOrigin } from '@/core/lib/infra/action-origin';
import { createLogger } from '@/core/lib/infra/logger';
import { ensureSiteMembership } from '@/core/lib/site/membership';
import { requireRequestSite } from '@/core/lib/site/request';
import { PROCEDURE_DOCS } from '@/generated/procedure-docs';
import { db } from '@/server/db';
import { appRouter } from '@/server/routers/_app';
import { type Context, createCallerFactory } from '@/server/trpc';

const logger = createLogger('mcp:discover');

interface ProcedureDef {
  meta?: { mcp?: McpMeta };
  inputs?: unknown[];
  type?: 'query' | 'mutation' | 'subscription';
}

interface MaybeProcedure {
  _def?: ProcedureDef;
}

/**
 * Walk a tRPC caller proxy by dotted path to reach a leaf procedure.
 *
 * The caller is a recursive Proxy without a `has` trap, so `part in cursor`
 * always fails — access properties directly and null-check instead. Paths
 * come from the router's own procedure map, so they're always valid.
 */
function callerProcByPath(
  caller: Record<string, unknown>,
  path: string
): ((input: unknown) => Promise<unknown>) | null {
  const parts = path.split('.');
  let cursor: unknown = caller;
  for (const part of parts) {
    if (cursor == null) return null;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return typeof cursor === 'function'
    ? (cursor as (input: unknown) => Promise<unknown>)
    : null;
}

const PERMANENT = /permanentdelete$/i;
/** Verbs that end or take something away. Clients show them as such and ask first. */
const DESTRUCTIVE =
  /delete|remove|withdraw|revoke|reject|cancel|discard|dismiss|dispose|reset|refund|^ban|^leave$|^close/i;

const EMPTY_INPUT = z.object({}).optional();

/** Extract the declared Zod input schema. Chained `.input()` objects are joined, as in tRPC. */
function getProcedureInput(proc: MaybeProcedure): ZodTypeAny {
  const inputs = proc._def?.inputs;
  if (!inputs || inputs.length === 0) return EMPTY_INPUT;
  const first = inputs[0];
  if (
    inputs.length > 1 &&
    inputs.every((input) => input instanceof z.ZodObject)
  )
    return inputs.reduce(
      (all: z.ZodObject, next) => all.safeExtend(next.shape),
      z.object({})
    );
  if (first && typeof (first as ZodTypeAny).safeParse === 'function') {
    return first as ZodTypeAny;
  }
  return EMPTY_INPUT;
}

/**
 * Build a tRPC `Context` matching what `createTRPCContext()` would produce for
 * a real HTTP request, but seeded from the MCP API key instead of the cookie
 * session. The auth middleware reads `ctx.session.user` — we hand it a synthetic
 * session that mirrors the `customSession` plugin's shape.
 *
 * There is no browser behind it, so `session.id`, `token` and `userId` stay
 * absent on purpose: a rule about a recent sign-in or the current browser must
 * refuse an agent. Set `.meta({ mcp: false })` on a procedure that needs them.
 */
async function buildTrpcContext(
  invocation: McpInvocationContext
): Promise<Context> {
  // Anonymous invocation (dev-only) — null session, exactly like a logged-out
  // HTTP request. protectedProcedure fails with UNAUTHORIZED as it should.
  const session = invocation.user
    ? ({
        user: invocation.user,
        // The session-shaped half is consulted by org-aware procedures.
        session: {
          activeOrganizationId: invocation.organizationId,
        },
        // Tag so downstream code (audit logs, rate limit) can recognise an MCP origin.
        __mcp: true,
      } as unknown as Context['session'])
    : null;

  const site = requireRequestSite(invocation.headers);
  if (site && invocation.user)
    await ensureSiteMembership(invocation.user.id, site.id);
  return {
    session,
    db,
    headers: invocation.headers,
    activeOrganizationId: invocation.organizationId,
    ...(site ? { site } : {}),
  };
}

/**
 * Discover all MCP tools auto-derivable from the root tRPC router.
 *
 * @param router   Defaults to the project's `appRouter`. Injectable for tests.
 * @param project  Tools the project hides or lists first.
 */
export function discoverProcedureTools(
  router: AnyRouter = appRouter as unknown as AnyRouter,
  project: ProjectMcpTools = { hidden: () => false, promoted: {} }
): ResolvedMcpTool[] {
  const procedures =
    (router._def as { procedures?: Record<string, MaybeProcedure> })
      .procedures ?? {};
  const createCaller = createCallerFactory(router);

  const tools: ResolvedMcpTool[] = [];

  for (const [path, proc] of Object.entries(procedures)) {
    const meta = proc._def?.meta?.mcp;
    if (meta === false) continue;
    if (proc._def?.type === 'subscription') continue;
    if (PERMANENT.test(path) || project.hidden(path)) continue;

    const metaObj = meta && typeof meta === 'object' ? meta : null;
    // Description precedence: explicit meta (promotes) → extracted JSDoc
    // (search corpus, no promotion) → generated stub.
    const promotion = metaObj?.description ?? project.promoted[path];
    const description =
      promotion ??
      PROCEDURE_DOCS[path] ??
      defaultDescription(path, proc._def?.type);
    const inputSchema = getProcedureInput(proc);

    tools.push({
      name: path,
      description,
      inputSchema,
      readOnly: metaObj?.readOnly ?? proc._def?.type === 'query',
      destructive:
        proc._def?.type === 'mutation' &&
        DESTRUCTIVE.test(path.split('.').pop()!),
      // An explicit description promotes the tool to the flat tools/list.
      promoted: Boolean(promotion),
      invoke: async (input, invocationCtx) => {
        // `meta.mcp.readOnly` is only a hint for clients, so the type of the procedure decides.
        if (invocationCtx.readOnly && proc._def?.type !== 'query') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'This key can only read',
          });
        }
        const caller = createCaller(
          await buildTrpcContext(invocationCtx)
        ) as Record<string, unknown>;
        const fn = callerProcByPath(caller, path);
        if (!fn) {
          throw new Error(`MCP: failed to resolve tRPC procedure '${path}'`);
        }
        const { via } = invocationCtx;
        return withActionOrigin(
          via && { agent: via.method, credentialId: via.credentialId },
          () => fn(input)
        );
      },
    });
  }

  logger.info('Discovered MCP tools from tRPC', { count: tools.length });
  return tools;
}

function defaultDescription(path: string, type: ProcedureDef['type']): string {
  return `${type === 'mutation' ? 'Mutation' : 'Query'} ${path}`;
}
