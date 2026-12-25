import type { GuestProvider } from './guest-social';
import type { GenericEndpointContext } from '@better-auth/core';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { z } from 'zod';

/** The configured client of a provider, or null when guests may not register with it here. */
export function guestClient(
  ctx: GenericEndpointContext,
  provider: GuestProvider,
  origin: string,
  available: (host: string | null) => GuestProvider[]
) {
  const host = ctx.request?.headers.get('host') ?? null;
  if (!available(host).includes(provider)) return null;
  const adapter = ctx.context.socialProviders.find(
    (item) => item.id === provider
  );
  const clientId =
    provider === 'google'
      ? process.env.GOOGLE_CLIENT_ID
      : process.env.DISCORD_CLIENT_ID;
  const clientSecret =
    provider === 'google'
      ? process.env.GOOGLE_CLIENT_SECRET
      : process.env.DISCORD_CLIENT_SECRET;
  if (!adapter || !clientId || !clientSecret || adapter.disableSignUp)
    return null;
  const redirectURI = origin + '/api/auth/guest-register/callback/' + provider;
  return { provider, adapter, clientId, clientSecret, redirectURI };
}
type Client = NonNullable<ReturnType<typeof guestClient>>;

export function guestAuthorizationURL(
  client: Client,
  proof: { state: string; codeChallenge: string; nonce: string }
) {
  const google = client.provider === 'google';
  const url = new URL(
    google
      ? 'https://accounts.google.com/o/oauth2/v2/auth'
      : 'https://discord.com/api/oauth2/authorize'
  );
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: client.clientId,
    redirect_uri: client.redirectURI,
    scope: google ? 'openid email profile' : 'identify email',
    prompt: google ? 'select_account' : 'consent',
    state: proof.state,
    code_challenge_method: 'S256',
    code_challenge: proof.codeChallenge,
    ...(google ? { nonce: proof.nonce } : {}),
  }).toString();
  return url.href;
}

const verifiedProfile = z.object({
  subject: z.string().regex(/^[A-Za-z0-9._-]{1,255}$/),
  name: z.string().trim().min(1).max(255),
  email: z
    .email()
    .max(254)
    .transform((v) => v.toLowerCase()),
  verified: z.literal(true),
});

async function requestJSON(url: string, options: RequestInit) {
  const result = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(10000),
    cache: 'no-store',
    redirect: 'error',
  });
  if (!result.ok) throw Error('Social registration unavailable');
  return (await result.json()) as unknown;
}

export async function exchangeGuestCode(
  client: Client,
  code: string,
  proof: { codeVerifier: string; nonce: string }
) {
  // The installed Discord adapter omits PKCE. Send the verifier explicitly for both providers.
  const google = client.provider === 'google';
  const token = await requestJSON(
    google
      ? 'https://oauth2.googleapis.com/token'
      : 'https://discord.com/api/oauth2/token',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: proof.codeVerifier,
        redirect_uri: client.redirectURI,
        client_id: client.clientId,
        client_secret: client.clientSecret,
      }),
    }
  );
  if (google) {
    const { id_token: idToken } = z
      .object({ id_token: z.string().min(1).max(16384) })
      .parse(token);
    // getUserInfo decodes without validating. Require signed issuer, audience and browser nonce first.
    if (
      decodeProtectedHeader(idToken).alg !== 'RS256' ||
      !(await client.adapter.verifyIdToken?.(idToken, proof.nonce))
    )
      return null;
    const claims = decodeJwt(idToken);
    if (
      claims.aud !== client.clientId ||
      (claims.azp !== undefined && claims.azp !== client.clientId) ||
      !claims.exp ||
      !claims.iat ||
      claims.iat > Math.floor(Date.now() / 1000) + 30 ||
      claims.nonce !== proof.nonce
    )
      return null;
    return verifiedProfile.parse({
      subject: claims.sub,
      name: claims.name,
      email: claims.email,
      verified: claims.email_verified,
    });
  }
  const access = z
    .object({
      access_token: z.string().min(1).max(4096),
      token_type: z.string().regex(/^Bearer$/i),
    })
    .parse(token);
  const data = await requestJSON('https://discord.com/api/users/@me', {
    headers: { authorization: 'Bearer ' + access.access_token },
  });
  const profile = z
    .object({
      id: z.string().regex(/^[1-9][0-9]{0,19}$/),
      username: z.string().min(1).max(255),
      email: z.string().max(254),
      verified: z.literal(true),
    })
    .parse(data);
  return verifiedProfile.parse({
    ...profile,
    subject: profile.id,
    name: profile.username,
  });
}
