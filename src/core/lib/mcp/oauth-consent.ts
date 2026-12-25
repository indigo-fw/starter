import { readGrant } from './oauth-guard';

import { auth } from '@/lib/auth';

export type ConsentRequest = {
  code: string;
  state: string | null;
  /** Chosen by the application, so never a proof of who it is. */
  name: string;
  /** Where the answer goes, in a form a person can judge. */
  destination: string;
};

/** The open request behind a consent page. Null when it has ended or belongs to somebody else. */
export async function readConsentRequest(
  code: string,
  userId: string
): Promise<ConsentRequest | null> {
  const { adapter, internalAdapter } = await auth.$context;
  const grant = readGrant(await internalAdapter.findVerificationValue(code));
  if (!grant?.requireConsent || grant.userId !== userId) return null;
  const client = await adapter.findOne<{ name: string; disabled?: boolean }>({
    model: 'oauthApplication',
    where: [{ field: 'clientId', value: grant.clientId }],
  });
  if (!client || client.disabled) return null;
  const url = new URL(grant.redirectURI);
  return {
    code,
    state: grant.state ?? null,
    name: client.name,
    destination: url.host || url.protocol,
  };
}
