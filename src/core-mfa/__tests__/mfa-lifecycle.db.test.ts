import {
  type Browser,
  access,
  allowAutomation,
  signedIn,
  perform as submit,
} from '../lib/service';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { sql } from 'drizzle-orm';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import { Role } from '@/core/policy';
import { db } from '@/server/db';

function perform(client: typeof db, browser: Browser, input: object) {
  return submit(client, browser, { ...input, browserId: browser.sessionId });
}
const users: string[] = [];
async function another(c: Browser) {
  const sessionId = randomUUID();
  await db.execute(
    sql`INSERT INTO session(id,user_id,token,expires_at) VALUES(${sessionId},${c.userId},${randomUUID()},now()+interval '60 days')`
  );
  return { ...c, sessionId };
}
async function owner(staff = false, imported = false) {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    !url.pathname.includes('test')
  )
    throw new Error('Local test database required');
  const userId = randomUUID();
  users.push(userId);
  await db.execute(sql`INSERT INTO "user"(id,email,name,role,identity_origin,is_anonymous)
 VALUES(${userId},${userId + '@example.test'},'Member',${staff ? Role.ADMIN : Role.USER},${imported ? 'imported' : null},${imported ? false : null})`);
  return another({
    userId,
    sessionId: '',
    key: 'synthetic test key only long enough for encryption',
    issuer: 'Demo',
    origin: 'https://demo.example.test',
  });
}
afterEach(async () => {
  for (const id of users.splice(0))
    await db.execute(sql`DELETE FROM "user" WHERE id=${id}`);
});
async function setup(c: Browser) {
  const result = await perform(db, c, { action: 'setup' });
  if (!('manualKey' in result) || !result.manualKey)
    throw new Error('Missing setup');
  const otp = createOTP(
    new TextDecoder().decode(base32.decode(result.manualKey))
  );
  const step = Math.floor(Date.now() / 30000);
  const code = await otp.hotp(step);
  const enrolled = await perform(db, c, { action: 'enroll', code });
  if (!('codes' in enrolled) || !enrolled.codes)
    throw new Error('Missing codes');
  return { code, next: await otp.hotp(step + 1), codes: enrolled.codes };
}
async function enroll(c: Browser) {
  await signedIn(db, c);
  return setup(c);
}
describe('MFA ownership and access', () => {
  it('cancels only the current setup, never a parallel session or newer tab', async () => {
    const c = await owner(true);
    const original = await enroll(c);
    const other = await another(c);
    async function begin() {
      const r = await perform(db, c, { action: 'setup' });
      if (!('setupId' in r) || !r.manualKey) throw new Error('Missing setup');
      const otp = createOTP(
        new TextDecoder().decode(base32.decode(r.manualKey))
      );
      return {
        id: r.setupId,
        code: await otp.hotp(Math.floor(Date.now() / 30000)),
      };
    }
    const stale = await begin();
    const current = await begin();
    const cancel = (session: Browser, id: string) =>
      perform(db, session, { action: 'cancelSetup', id });
    await cancel(c, stale.id);
    await cancel(other, current.id);
    await cancel({ ...c, origin: 'https://other.example.test' }, current.id);
    const count = async () =>
      (
        await db.execute(
          sql`SELECT 1 FROM indigo_mfa_pending WHERE user_id=${c.userId} AND purpose='setup'`
        )
      ).length;
    expect(await count()).toBe(1);
    await cancel(c, current.id);
    expect(await count()).toBe(0);
    expect(
      (await perform(db, c, { action: 'enroll', code: current.code })).ok
    ).toBe(false);
    await begin();
    expect(
      (
        await perform(db, c, {
          action: 'verify',
          code: original.next,
          remember: false,
        })
      ).ok
    ).toBe(true);
    expect(await count()).toBe(0);
    expect(await access(db, c)).toBeTruthy();
  });
  it('requires fresh primary proof to enroll staff and rejects a different browser or expired proof', async () => {
    const c = await owner(true);
    expect(await access(db, c)).toBeNull();
    expect(await allowAutomation(db, c.userId)).toBe(false);
    expect((await perform(db, c, { action: 'setup' })).ok).toBe(false);
    await signedIn(db, c);
    expect((await perform(db, c, { action: 'setup' })).ok).toBe(true);
    expect((await perform(db, await another(c), { action: 'setup' })).ok).toBe(
      false
    );
    await db.execute(
      sql`UPDATE indigo_mfa_grant SET issued_at=now()-interval '6 minutes' WHERE user_id=${c.userId}`
    );
    expect(
      (await perform(db, c, { action: 'enroll', code: '000000' })).ok
    ).toBe(false);
    await enroll(c);
    expect((await perform(db, c, { action: 'disable' })).ok).toBe(false);
    await db.execute(
      sql`UPDATE indigo_mfa_grant SET issued_at=now()-interval '23 hours' WHERE user_id=${c.userId}`
    );
    expect(await access(db, c, true)).toBeTruthy();
    await db.execute(
      sql`UPDATE indigo_mfa_grant SET issued_at=now()-interval '25 hours' WHERE user_id=${c.userId}`
    );
    expect(await access(db, c)).toBeNull();
  });
  it('keeps an imported guest and a staged UUIDv5 locked until reviewed', async () => {
    for (const imported of [false, true]) {
      const userId = crypto.randomUUID().replace(/^(.{14})./, '$15');
      users.push(userId);
      await db.execute(sql`INSERT INTO "user"(id,email,name,identity_origin,is_anonymous)
 VALUES(${userId},${userId + '@example.test'},'Member',${imported ? 'imported' : null},${imported ? true : null})`);
      const c = await another({
        userId,
        key: 'synthetic test key only long enough for encryption',
        issuer: 'Demo',
        origin: 'https://demo.example.test',
        sessionId: '',
      });
      expect(await access(db, c)).toBeNull();
      expect(await allowAutomation(db, userId)).toBe(false);
    }
  });
  it('holds unknown imported memberships without granting a new primary proof', async () => {
    const c = await owner(false, true);
    await signedIn(db, c);
    expect(await access(db, c)).toBeNull();
    await db.execute(
      sql`INSERT INTO indigo_mfa_import VALUES(${c.userId},'hold')`
    );
    expect(await access(db, c)).toBeNull();
    expect(await allowAutomation(db, c.userId)).toBe(false);
    const during = await another(c);
    await signedIn(db, during);
    expect(await access(db, during)).toBeNull();
    await db.execute(
      sql`UPDATE indigo_mfa_import SET disposition='clear' WHERE user_id=${c.userId}`
    );
    expect(await access(db, c)).toBeNull();
    expect(await access(db, during)).toBeNull();
    expect((await perform(db, c, { action: 'setup' })).ok).toBe(false);
    const fresh = await another(c);
    await signedIn(db, fresh);
    expect(await access(db, fresh)).toBeTruthy();
    await db.execute(
      sql`UPDATE indigo_mfa_import SET disposition='clear' WHERE user_id=${c.userId}`
    );
    expect(await access(db, fresh)).toBeTruthy();
    expect((await perform(db, fresh, { action: 'setup' })).ok).toBe(true);
  });
  it('serializes competing codes, limits ordinary access and binds explicit trust to its account', async () => {
    const c = await owner();
    expect(await allowAutomation(db, c.userId)).toBe(true);
    const { code, next } = await enroll(c);
    expect(await allowAutomation(db, c.userId)).toBe(false);
    const b = await another(c);
    const attempt = (value: string) =>
      perform(db, b, { action: 'verify', code: value, remember: true });
    expect((await attempt(code)).ok).toBe(false);
    const results = await Promise.all([attempt(next), attempt(next)]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    const good = results.find((x) => 'device' in x);
    if (!good || !('device' in good) || !good.device)
      throw new Error('Missing trust');
    const other = { ...(await another(c)), device: good.device };
    expect(await access(db, other)).toBeTruthy();
    expect(await access(db, other, true)).toBeNull();
    expect(
      await access(db, { ...(await owner(true)), device: good.device })
    ).toBeNull();
    await db.execute(
      sql`UPDATE indigo_mfa_grant SET issued_at=now()-interval '6 minutes' WHERE user_id=${c.userId}`
    );
    expect(await access(db, b)).toBeTruthy();
    expect(await access(db, b, true)).toBeNull();
    await db.execute(
      sql`UPDATE indigo_mfa_grant SET issued_at=now()-interval '13 hours' WHERE user_id=${c.userId}`
    );
    expect(await access(db, b)).toBeNull();
    await db.execute(
      sql`UPDATE indigo_mfa_device SET expires_at=now()-interval '1 second' WHERE user_id=${c.userId}`
    );
    expect(await access(db, other)).toBeNull();
  });
  it('consumes recovery once with replacement-only permission and replaces old codes', async () => {
    const c = await owner();
    const { codes, next } = await enroll(c);
    const b = await another(c);
    const recover = (code: string) =>
      perform(db, b, { action: 'recover', code });
    const results = await Promise.all([recover(codes[0]), recover(codes[0])]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect(await access(db, b)).toBeNull();
    expect(await access(db, c)).toBeNull();
    expect(
      (await perform(db, c, { action: 'verify', code: next, remember: true }))
        .ok
    ).toBe(false);
    expect((await perform(db, c, { action: 'setup' })).ok).toBe(false);
    const midRecovery = await another(c);
    await setup(b);
    expect(await access(db, b)).toBeTruthy();
    expect(await access(db, c)).toBeNull();
    expect((await recover(codes[1])).ok).toBe(false);
    const unverified = await another(c);
    expect((await perform(db, b, { action: 'disable' })).ok).toBe(true);
    expect(await access(db, b)).toBeTruthy();
    for (const old of [c, midRecovery, unverified]) {
      expect(await access(db, old)).toBeNull();
      expect(
        await db.execute(sql`SELECT id FROM session WHERE id=${old.sessionId}`)
      ).toHaveLength(0);
    }
    expect(await access(db, await another(c))).toBeTruthy();
  });
  it.each([true, false])(
    'transfers only after a recent proof, preserving the old factor until confirmation (staff %s)',
    async (staff) => {
      const c = await owner(staff);
      const { codes, next } = await enroll(c);
      const b = await another(c);
      expect((await perform(db, b, { action: 'setup' })).ok).toBe(false);
      expect((await perform(db, c, { action: 'setup' })).ok).toBe(true);
      await db.execute(
        sql`UPDATE indigo_mfa_grant SET issued_at=now()-interval '6 minutes' WHERE user_id=${c.userId}`
      );
      expect((await perform(db, c, { action: 'setup' })).ok).toBe(false);
      expect(
        await perform(db, c, { action: 'enroll', code: '000000' })
      ).toMatchObject({ error: 'denied' });
      expect(
        (
          await perform(db, c, {
            action: 'verify',
            code: next,
            remember: false,
          })
        ).ok
      ).toBe(true);
      await setup(c);
      expect(await access(db, c, true)).toBeTruthy();
      expect((await perform(db, b, { action: 'status' })).ok).toBe(false);
      expect(
        (await perform(db, c, { action: 'recover', code: codes[0] })).ok
      ).toBe(false);
    }
  );
  it('retains failed attempts across transactions, expires the limit and invalidates on logout', async () => {
    const c = await owner();
    const { next } = await enroll(c);
    const b = await another(c);
    const attempt = () =>
      perform(db, b, { action: 'recover', code: '0'.repeat(24) });
    for (let i = 0; i < 9; i++)
      expect(await attempt()).toMatchObject({ error: 'invalid' });
    expect(await attempt()).toMatchObject({ error: 'limited' });
    await db.execute(
      sql`UPDATE indigo_mfa_factor SET window_start=now()-interval '16 minutes' WHERE user_id=${c.userId}`
    );
    expect(
      (await perform(db, b, { action: 'verify', code: next, remember: false }))
        .ok
    ).toBe(true);
    await db.execute(sql`DELETE FROM session WHERE id=${b.sessionId}`);
    expect(await access(db, b)).toBeNull();
  });
  it.each(['password', 'role', 'email', 'ban'])(
    'revokes session and trust permanently on %s change',
    async (kind) => {
      const c = await owner();
      const uid = c.userId;
      await db.execute(
        sql`INSERT INTO account(id,user_id,account_id,provider_id,password) VALUES(${randomUUID()},${uid},${uid},'credential','a')`
      );
      const { next } = await enroll(c);
      const r = await perform(db, c, {
        action: 'verify',
        code: next,
        remember: true,
      });
      if (!('device' in r)) throw new Error('Missing browser');
      const browser = { ...c, device: r.device };
      for (const change of [true, false]) {
        if (kind === 'password')
          await db.execute(
            sql`UPDATE account SET password=${change ? 'b' : 'a'} WHERE user_id=${uid}`
          );
        if (kind === 'role')
          await db.execute(
            sql`UPDATE "user" SET role=${change ? Role.ADMIN : Role.USER} WHERE id=${uid}`
          );
        if (kind === 'email')
          await db.execute(
            sql`UPDATE "user" SET email=${uid + (change ? '@other.test' : '@example.test')} WHERE id=${uid}`
          );
        if (kind === 'ban')
          await db.execute(
            sql`UPDATE "user" SET banned=${change} WHERE id=${uid}`
          );
      }
      expect(await access(db, browser)).toBeNull();
    }
  );
  it('checks a real ES256 credential, origin, verification flag, challenge replay and counter', async () => {
    const c = await owner();
    await enroll(c);
    const { publicKey, privateKey } = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    const jwk = publicKey.export({ format: 'jwk' });
    const hash = (value: string | Buffer) =>
      createHash('sha256').update(value).digest();
    const rp = hash(new URL(c.origin).hostname);
    const bytes = randomBytes(32);
    const id = bytes.toString('base64url');
    const credential = {
      id,
      rawId: id,
      type: 'public-key',
      clientExtensionResults: {},
    };
    const cose = isoCBOR.encode(
      new Map<number, number | Buffer>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x ?? '', 'base64url')],
        [-3, Buffer.from(jwk.y ?? '', 'base64url')],
      ])
    );
    const auth = Buffer.concat([
      rp,
      Buffer.from([69, 0, 0, 0, 0]),
      Buffer.alloc(16),
      Buffer.from([0, 32]),
      bytes,
      cose,
    ]);
    const attestationObject = Buffer.from(
      isoCBOR.encode(
        new Map<string, string | Buffer | Map<string, string>>([
          ['fmt', 'none'],
          ['authData', auth],
          ['attStmt', new Map()],
        ])
      )
    ).toString('base64url');
    const client = async (
      browser: Browser,
      register = false,
      origin = c.origin
    ) => {
      const result = await perform(db, browser, {
        action: register ? 'register' : 'authenticate',
      });
      if (!('options' in result) || !result.options)
        throw new Error('Missing challenge');
      return Buffer.from(
        JSON.stringify({
          type: register ? 'webauthn.create' : 'webauthn.get',
          challenge: result.options.challenge,
          origin,
          crossOrigin: false,
        })
      );
    };
    const response = {
      ...credential,
      response: {
        clientDataJSON: (await client(c, true)).toString('base64url'),
        attestationObject,
      },
    };
    expect(
      (await perform(db, c, { action: 'addKey', response, label: 'Device' })).ok
    ).toBe(true);
    const b = await another(c);
    const make = async (counter: number, flags = 5, origin = c.origin) => {
      const data = await client(b, false, origin);
      const authData = Buffer.concat([
        rp,
        Buffer.from([flags, 0, 0, 0, counter]),
      ]);
      const signature = sign(
        'sha256',
        Buffer.concat([authData, hash(data)]),
        privateKey
      );
      return {
        action: 'confirmKey',
        remember: false,
        response: {
          ...credential,
          response: {
            clientDataJSON: data.toString('base64url'),
            authenticatorData: authData.toString('base64url'),
            signature: signature.toString('base64url'),
          },
        },
      };
    };
    expect((await perform(db, b, await make(1, 1))).ok).toBe(false);
    expect(
      (await perform(db, b, await make(1, 5, 'https://other.example.test'))).ok
    ).toBe(false);
    const valid = await make(1);
    expect((await perform(db, c, valid)).ok).toBe(false);
    expect((await perform(db, b, valid)).ok).toBe(true);
    expect((await perform(db, b, valid)).ok).toBe(false);
    expect((await perform(db, b, await make(1))).ok).toBe(false);
    expect((await perform(db, b, await make(2))).ok).toBe(true);
    expect((await perform(db, b, { action: 'removeKey', id })).ok).toBe(true);
    expect(await access(db, b)).toBeNull();
  });
});

it('revokes both grants and invalidates the prior codes when recovery codes change', async () => {
  const a = await owner(true);
  const old = await enroll(a);
  const b = await another(a);
  const proof = await perform(db, b, {
    action: 'verify',
    code: old.next,
    remember: true,
  });
  if (!('device' in proof) || !proof.device)
    throw Error('Missing remembered device');
  const device = { ...b, device: proof.device };
  expect(await access(db, device)).toBeTruthy();
  const result = await perform(db, a, { action: 'rotate' });
  if (!('codes' in result) || !result.codes)
    throw Error('Missing rotated codes');
  expect(await access(db, device)).toBeNull();
  expect(await access(db, a)).toBeNull();
  expect(await perform(db, a, { action: 'rotate' })).toMatchObject({
    ok: false,
  });
  expect(
    await perform(db, a, { action: 'recover', code: old.codes[0] })
  ).toMatchObject({ ok: false });
  expect(
    await perform(db, a, { action: 'recover', code: result.codes[0] })
  ).toMatchObject({ ok: true });
  expect(await access(db, a)).toBeNull();
  expect(await perform(db, a, { action: 'status' })).toMatchObject({
    status: { recovering: true, canSetup: true },
  });
});

it('requires the displayed browser for factor changes and rejects unbound proofs before consuming an attempt', async () => {
  const c = await owner(true);
  await signedIn(db, c);
  const initial = await submit(db, c, { action: 'status' });
  expect(initial).toMatchObject({
    ok: true,
    status: { browserId: c.sessionId },
  });
  for (const action of [
    'setup',
    'rotate',
    'forget',
    'disable',
    'register',
    'authenticate',
  ]) {
    expect(await submit(db, c, { action })).toEqual({
      ok: false,
      error: 'signin',
    });
  }
  const { next } = await setup(c);
  const b = await another(c);
  const command = { action: 'verify', code: next, remember: false };
  for (let attempt = 0; attempt < 11; attempt++) {
    expect(await submit(db, b, command)).toEqual({
      ok: false,
      error: 'signin',
    });
  }
  expect(await submit(db, b, { ...command, browserId: c.sessionId })).toEqual({
    ok: false,
    error: 'signin',
  });
  expect(
    await submit(db, b, { ...command, browserId: b.sessionId })
  ).toMatchObject({ ok: true });
});
