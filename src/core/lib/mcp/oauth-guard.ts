import { isSafeRedirect } from './redirect-uri';
import type { BetterAuthPlugin } from 'better-auth';
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
} from 'better-auth/api';
import { z } from 'zod';

import { isImpersonation } from '@/core/lib/auth/guest-history';
import { allowsAutomation } from '@/core/lib/auth/session-policy';

/**
 * Closes the gaps of the Better Auth `mcp` plugin. Register it right before that plugin.
 *
 * Anyone may register a client, so a link to the authorize endpoint must never be enough:
 * the plugin alone hands out a code to every signed-in visitor of such a link. This guard
 * sends every request through the consent page, ties the answer to the account that asked,
 * limits where a code may be sent and retires used refresh tokens.
 */

const MAX_REDIRECTS = 10;
const MAX_METADATA_LENGTH = 2000;
/** A client may lose the answer of a refresh, or two of its processes may refresh at once. */
const REFRESH_GRACE_MS = 60_000;

const grantSchema = z.object({
  clientId: z.string(),
  redirectURI: z.string(),
  userId: z.string(),
  requireConsent: z.boolean(),
  state: z.string().nullish(),
});
export type AgentGrant = z.infer<typeof grantSchema>;

/** What the plugin stored under an authorization code. Null for anything else. */
export function readGrant(
  row: { value: string; expiresAt: Date | string } | null | undefined
): AgentGrant | null {
  if (!row || new Date(row.expiresAt).getTime() <= Date.now()) return null;
  try {
    return grantSchema.parse(JSON.parse(row.value));
  } catch {
    return null;
  }
}

function refuse(
  error: string,
  error_description: string,
  status: 'BAD_REQUEST' | 'UNAUTHORIZED' | 'FORBIDDEN' = 'BAD_REQUEST'
): never {
  throw new APIError(status, { error, error_description });
}

function bodyOf(body: unknown): Record<string, unknown> {
  if (body instanceof FormData || body instanceof URLSearchParams)
    return Object.fromEntries(body.entries());
  return body && typeof body === 'object'
    ? (body as Record<string, unknown>)
    : {};
}

function basicCredentials(headers: Headers | undefined) {
  const value = headers?.get('authorization');
  if (!value?.startsWith('Basic ')) return null;
  const [id, secret] = Buffer.from(value.slice(6), 'base64')
    .toString('utf8')
    .split(':');
  return id && secret ? { id, secret } : null;
}

type StoredToken = {
  clientId: string;
  userId: string | null;
  refreshTokenExpiresAt: Date | string;
};
type StoredClient = {
  type: string;
  clientSecret: string | null;
  disabled: boolean | null;
};

export function mcpOAuthGuard(options: {
  loginPage: string;
  consentPage: string;
}) {
  return {
    id: 'mcp-oauth-guard',
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === '/mcp/register',
          handler: createAuthMiddleware(async (ctx) => {
            const body = bodyOf(ctx.body);
            const uris = body.redirect_uris;
            if (
              !Array.isArray(uris) ||
              !uris.length ||
              uris.length > MAX_REDIRECTS ||
              !uris.every(isSafeRedirect)
            )
              refuse(
                'invalid_redirect_uri',
                'Use HTTPS, a loopback address or the own scheme of an application'
              );
            if (
              JSON.stringify(body.metadata ?? null).length > MAX_METADATA_LENGTH
            )
              refuse('invalid_client_metadata', 'The metadata is too large');
            // The name is optional in the protocol and required in the database.
            const name =
              typeof body.client_name === 'string'
                ? body.client_name
                    .replace(/[\p{C}\s]+/gu, ' ')
                    .trim()
                    .slice(0, 100)
                : '';
            return {
              context: { body: { ...body, client_name: name || 'MCP client' } },
            };
          }),
        },
        {
          matcher: (ctx) => ctx.path === '/mcp/authorize',
          handler: createAuthMiddleware(async (ctx) => {
            const query: Record<string, string> = {};
            for (const [key, value] of Object.entries(ctx.query ?? {}))
              if (typeof value === 'string') query[key] = value;
            const session = await getSessionFromCtx(ctx);
            if (!session) {
              // The consent page is an ordinary page, so every way to sign in can return to it.
              const back = `${options.consentPage}?${new URLSearchParams(query)}`;
              throw ctx.redirect(
                `${options.loginPage}?${new URLSearchParams({ callbackUrl: back })}`
              );
            }
            // An agent would outlive the visit of a staff member who is signed in as the owner.
            if (
              isImpersonation(session.session) ||
              !(await allowsAutomation(session.user.id))
            )
              throw ctx.redirect(`${options.consentPage}?refused=1`);
            // Clients from before this guard may still hold an address it would refuse.
            if (!isSafeRedirect(query.redirect_uri))
              refuse('invalid_request', 'Invalid redirect address');
            // `prompt=consent` is the only case in which the plugin asks at all.
            return { context: { query: { ...query, prompt: 'consent' } } };
          }),
        },
        {
          matcher: (ctx) => ctx.path === '/oauth2/consent',
          handler: createAuthMiddleware(async (ctx) => {
            const session = await getSessionFromCtx(ctx);
            const code = bodyOf(ctx.body).consent_code;
            const grant =
              typeof code === 'string'
                ? readGrant(
                    await ctx.context.internalAdapter.findVerificationValue(
                      code
                    )
                  )
                : null;
            if (
              !session ||
              isImpersonation(session.session) ||
              !grant?.requireConsent ||
              grant.userId !== session.user.id ||
              !(await allowsAutomation(session.user.id))
            )
              refuse(
                'access_denied',
                'This request belongs to another sign-in or has expired',
                'FORBIDDEN'
              );
          }),
        },
        {
          matcher: (ctx) => ctx.path === '/mcp/token',
          handler: createAuthMiddleware(async (ctx) => {
            const body = bodyOf(ctx.body);
            if (body.grant_type !== 'refresh_token') {
              // The plugin never checks whether the owner has answered.
              const grant = readGrant(
                await ctx.context.internalAdapter.findVerificationValue(
                  String(body.code ?? '')
                )
              );
              if (grant?.requireConsent)
                refuse('invalid_grant', 'The owner has not allowed this yet');
              return;
            }
            const token = await ctx.context.adapter.findOne<StoredToken>({
              model: 'oauthAccessToken',
              where: [
                {
                  field: 'refreshToken',
                  value: String(body.refresh_token ?? ''),
                },
              ],
            });
            if (!token) return;
            const client = await ctx.context.adapter.findOne<StoredClient>({
              model: 'oauthApplication',
              where: [{ field: 'clientId', value: token.clientId }],
            });
            // The plugin compares only the public client id on a refresh.
            const secret =
              body.client_secret ?? basicCredentials(ctx.headers)?.secret;
            if (
              !client ||
              client.disabled ||
              (client.type !== 'public' && client.clientSecret !== secret)
            )
              refuse('invalid_client', 'Unknown application', 'UNAUTHORIZED');
            if (!token.userId || !(await allowsAutomation(token.userId)))
              refuse(
                'invalid_grant',
                'Agent access has ended for this account'
              );
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => ctx.path === '/mcp/token',
          handler: createAuthMiddleware(async (ctx) => {
            const body = bodyOf(ctx.body);
            if (
              body.grant_type !== 'refresh_token' ||
              ctx.context.returned instanceof Error
            )
              return;
            const where = [
              { field: 'refreshToken', value: String(body.refresh_token) },
            ];
            const used = await ctx.context.adapter.findOne<StoredToken>({
              model: 'oauthAccessToken',
              where,
            });
            const grace = new Date(Date.now() + REFRESH_GRACE_MS);
            if (used && new Date(used.refreshTokenExpiresAt) > grace)
              await ctx.context.adapter.update({
                model: 'oauthAccessToken',
                where,
                update: { refreshTokenExpiresAt: grace },
              });
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}
