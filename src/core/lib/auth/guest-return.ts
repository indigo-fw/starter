import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { createHmac } from 'node:crypto';
import { z } from 'zod';

/** Where a new member continues. The owner binds it to the guest who asked for it. */
export type GuestResume = { owner: string; locale?: string };

const nonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

// The provider only gets the original random state. Keep the optional destination
// inside the HttpOnly proof and bind it to that exact state and browser owner.
function returnKey(
  prefix: string,
  secret: string,
  state: string,
  owner: string
) {
  return createHmac('sha256', secret)
    .update(JSON.stringify([prefix + '-guest-return-v1', state, owner]))
    .digest('hex');
}

export async function sealGuestReturn(
  prefix: string,
  secret: string,
  proof: { state: string; browser: string },
  resume?: GuestResume
) {
  if (!resume) return proof.browser;
  return (
    'v1.' +
    (await symmetricEncrypt({
      key: returnKey(prefix, secret, proof.state, resume.owner),
      data: JSON.stringify({ browser: proof.browser, resume }),
    }))
  );
}

export async function openGuestReturn<Resume extends GuestResume>(
  prefix: string,
  secret: string,
  input: { state: string; owner: string; cookie: string },
  schema: z.ZodType<Resume>
): Promise<{ browser: string; resume?: Resume }> {
  const { state, owner, cookie } = input;
  if (nonce.safeParse(cookie).success) return { browser: cookie };
  if (
    !nonce.safeParse(state).success ||
    cookie.length > 2048 ||
    !/^v1\.(?:[0-9a-f]{2})+$/.test(cookie)
  )
    throw Error('Invalid guest proof');
  const plain = await symmetricDecrypt({
    key: returnKey(prefix, secret, state, owner),
    data: cookie.slice(3),
  });
  const value = z
    .strictObject({ browser: nonce, resume: schema })
    .parse(JSON.parse(plain));
  if (value.resume.owner !== owner) throw Error('Invalid guest proof');
  return value;
}
