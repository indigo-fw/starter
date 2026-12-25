/** UI partition only. The API still verifies the actual request and permissions. */
export type BrowserViewIdentity = {
  user: {
    id: string;
    role?: string | null;
    emailVerified?: boolean;
    banned?: boolean | null;
  };
  session: {
    id: string;
    userId: string;
    activeOrganizationId?: string | null;
    impersonatedBy?: string | null;
  };
} | null;

export function browserViewIdentity(data: BrowserViewIdentity) {
  if (data === null) return null;
  if (
    !data?.user?.id ||
    !data.session?.id ||
    data.session.userId !== data.user.id ||
    data.user.banned
  )
    throw Error('Browser identity unavailable');
  return JSON.stringify([
    data.user.id,
    data.session.id,
    data.session.activeOrganizationId ?? null,
    data.session.impersonatedBy ?? null,
    data.user.role ?? null,
    data.user.emailVerified === true,
    'isAnonymous' in data.user && data.user.isAnonymous === true,
  ]);
}

export async function browserViewDigest(identity: string | null) {
  if (identity === null) return null;
  const bytes = new TextEncoder().encode('indigo.browser-view.v1\0' + identity);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}
