import { getCurrentAuthContext } from '@better-auth/core/context';
import { APIError } from 'better-auth/api';
import { signJWT, verifyJWT } from 'better-auth/crypto';

type Recipient = { id: string; email: string };
type Claims = {
  email?: unknown;
  ownerId?: unknown;
  exp?: unknown;
  updateTo?: unknown;
  requestType?: unknown;
};
function invalid(): never {
  throw new APIError('UNAUTHORIZED', {
    message: 'Please request a new verification email.',
  });
}

// Standard verification tokens identify only a mailbox. Its next owner must
// never inherit a usable link (including auto sign-in) from a previous user.
export async function bindVerificationOwner(user: Recipient, link: string) {
  const url = new URL(link);
  const { context } = await getCurrentAuthContext();
  const token = url.searchParams.get('token');
  const claims = token && (await verifyJWT<Claims>(token, context.secret));
  if (
    !claims ||
    claims.email !== user.email.toLowerCase() ||
    claims.updateTo !== undefined ||
    claims.requestType !== undefined ||
    typeof claims.exp !== 'number'
  )
    invalid();
  const ttl = claims.exp - Math.floor(Date.now() / 1000);
  if (ttl <= 0) invalid();
  url.searchParams.set(
    'token',
    await signJWT(
      { email: claims.email, ownerId: user.id },
      context.secret,
      ttl
    )
  );
  return url.href;
}

export async function requireVerificationOwner(user: Recipient) {
  const { context, query } = await getCurrentAuthContext();
  const token: unknown = query?.token;
  if (typeof token !== 'string') invalid();
  const claims = await verifyJWT<Claims>(token, context.secret);
  if (
    !claims ||
    claims.ownerId !== user.id ||
    claims.email !== user.email.toLowerCase() ||
    claims.updateTo !== undefined ||
    claims.requestType !== undefined
  )
    invalid();
}
