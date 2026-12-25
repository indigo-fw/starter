import {
  deviceConfig,
  devicePushEnabled,
  inspectDevice,
  notifyDevices,
  pushTopic,
  removeDevice,
  saveDevice,
} from '../push-devices';
import { eraseDevices, exportDevices } from '../push-privacy';
import { eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { createECDH, randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';

import { blockUserWrites } from '@/core/lib/analytics/user-write-fence';
import { nativeUserLifecycleFields } from '@/core/lib/auth/user-lifecycle';
import { createPostgresClient } from '@/core/lib/infra/postgres';
import { patchUserPrefs, patchUserPrefsObject } from '@/core/lib/preferences';
import * as schema from '@/server/db/schema';
import { session, user } from '@/server/db/schema/auth';
import { saasPushSubscriptions as devices } from '@/server/db/schema/push-subscriptions';
import { cmsUserPreferences } from '@/server/db/schema/user-preferences';
import { userWriteFences } from '@/server/db/schema/user-write-fences';

const send = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ sendNotification: send }));
function device() {
  return {
    endpoint: 'https://fcm.googleapis.com/push/' + crypto.randomUUID(),
    auth: randomBytes(16).toString('base64url'),
    p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
  };
}
it('isolates devices, rejects stale consent, bounds registration and removes only stale deliveries', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw Error('Isolated test DB only');
  const client = createPostgresClient(url.href, { max: 4, onnotice: () => {} });
  const db = drizzle(client, { schema });
  const ids: string[] = [];
  async function account(anonymous = false) {
    const id = crypto.randomUUID();
    const sid = crypto.randomUUID();
    await db.insert(user).values({
      id,
      name: 'Synthetic',
      email: id + '@example.test',
      ...nativeUserLifecycleFields(anonymous, Date.now() - 10000),
    });
    ids.push(id);
    await db.insert(session).values({
      id: sid,
      userId: id,
      token: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 3600000),
    });
    return {
      db,
      headers: new Headers(),
      session: { user: { id }, session: { id: sid } },
    };
  }
  try {
    const keys = createECDH('prime256v1');
    // Exercise the fixed-width encoding even for a scalar with leading zeroes.
    const scalar = Buffer.alloc(32);
    scalar[31] = 7;
    keys.setPrivateKey(scalar);
    const key = keys.getPublicKey().toString('base64url');
    vi.stubEnv('EMAIL_DRY_RUN', '');
    vi.stubEnv('MOCK_AI', '');
    vi.stubEnv('VAPID_PUBLIC_KEY', key);
    vi.stubEnv('VAPID_PRIVATE_KEY', scalar.toString('base64url'));
    vi.stubEnv('VAPID_SUBJECT', 'not a mail address');
    vi.stubEnv('INDIGO_DEVICE_PUSH', '');
    expect(devicePushEnabled()).toBe(false);
    vi.stubEnv('VAPID_SUBJECT', '');
    expect(devicePushEnabled()).toBe(true);
    vi.stubEnv('INDIGO_DEVICE_PUSH', 'maybe');
    expect(devicePushEnabled()).toBe(false);
    vi.stubEnv('INDIGO_DEVICE_PUSH', 'false');
    const a = await account(),
      b = await account(),
      guest = await account(true);
    const uid = a.session.user.id;
    expect((await deviceConfig(a)).available).toBe(false);
    await expect(deviceConfig(guest)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      deviceConfig({ ...a, headers: new Headers({ 'x-api-key': 'synthetic' }) })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const { binding } = await deviceConfig(a);
    const first = { ...device(), binding };
    await expect(saveDevice(a, first)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    vi.stubEnv('INDIGO_DEVICE_PUSH', '');
    const other = { ...first, binding: (await deviceConfig(b)).binding };
    expect((await deviceConfig(a)).publicKey).toBe(key);
    await expect(saveDevice(b, first)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      saveDevice(a, { ...first, binding: undefined })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const [created, duplicate] = await Promise.all([
      saveDevice(a, first),
      saveDevice(a, first),
    ]);
    expect(created.registrationId).toBeTruthy();
    expect(duplicate.registrationId).toBe(created.registrationId);
    expect(await inspectDevice(a, first)).toEqual({
      subscribed: true,
      registrationId: created.registrationId,
    });
    const chosen = async () => {
      const [row] = await db
        .select({ data: cmsUserPreferences.data })
        .from(cmsUserPreferences)
        .where(eq(cmsUserPreferences.userId, a.session.user.id))
        .limit(1);
      return (row?.data as Record<string, unknown> | undefined)?.pushChannels;
    };
    const everything = Object.fromEntries(
      pushTopic.options.map((topic) => [topic, true])
    );
    expect(await chosen()).toEqual(everything);
    await patchUserPrefsObject(
      a.session.user.id,
      'pushChannels',
      { winback_push: false },
      db
    );
    const oldChoice = { ...first, registrationId: created.registrationId };
    await removeDevice(a, oldChoice);
    const replacement = await saveDevice(a, first);
    // Enrolling again never turns a topic back on.
    expect(await chosen()).toEqual({ ...everything, winback_push: false });
    expect(replacement.registrationId).not.toBe(created.registrationId);
    await expect(removeDevice(a, oldChoice)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(await inspectDevice(a, first)).toEqual({
      subscribed: true,
      registrationId: replacement.registrationId,
    });
    expect(await inspectDevice(a, { ...device(), binding })).toEqual({
      subscribed: false,
    });
    expect(await inspectDevice(b, other)).toEqual({ subscribed: false });
    await expect(saveDevice(b, other)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(
      removeDevice(b, { ...other, registrationId: replacement.registrationId })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(
      saveDevice(a, { ...first, auth: device().auth })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const archive = await exportDevices(db, uid);
    expect(archive).toEqual([
      { createdAt: expect.any(Date), updatedAt: expect.any(Date) },
    ]);
    await expect(eraseDevices(db, uid)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await db.insert(devices).values({
      ...device(),
      userId: uid,
      endpoint: 'https://invalid.test/' + uid,
    });
    // Without a stored choice nothing is sent.
    await db
      .delete(cmsUserPreferences)
      .where(eq(cmsUserPreferences.userId, uid));
    await notifyDevices(db, uid, 'media_push');
    expect(send).not.toHaveBeenCalled();
    await db.insert(cmsUserPreferences).values({
      userId: uid,
      data: {
        pushChannels: {
          calendar_push: true,
          reply_push: false,
          media_push: 'true',
        },
      },
    });
    await notifyDevices(db, uid, 'reply_push');
    await notifyDevices(db, uid, 'media_push');
    expect(send).not.toHaveBeenCalled();
    const stillCurrent = vi.fn(async () => false);
    await notifyDevices(db, uid, 'calendar_push', {
      createdAt: new Date(0),
      stillCurrent,
    });
    expect(stillCurrent).not.toHaveBeenCalled();
    const event = { createdAt: new Date(Date.now() + 1000), stillCurrent };
    await notifyDevices(db, uid, 'calendar_push', event);
    expect(stillCurrent).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    stillCurrent.mockResolvedValue(true);
    await notifyDevices(db, uid, 'calendar_push', event);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1]).not.toContain('calendar');
    // Message text only for a member who chose it, and only a page of this product.
    const told = {
      ...event,
      page: `/chat/${uid}`,
      tag: `chat-${uid}`,
      words: { title: 'Mia sent you a message', body: '' },
      preview: { title: 'Mia', body: 'Her words' },
    };
    const last = () => JSON.parse(send.mock.calls.at(-1)?.[1]);
    await notifyDevices(db, uid, 'calendar_push', told);
    expect(last()).toEqual({
      title: 'Mia sent you a message',
      body: '',
      actionUrl: `/chat/${uid}`,
      tag: `chat-${uid}`,
    });
    const [choices] = await db
      .select()
      .from(cmsUserPreferences)
      .where(eq(cmsUserPreferences.userId, uid));
    await db
      .update(cmsUserPreferences)
      .set({
        data: { pushChannels: { calendar_push: true, push_preview: true } },
      })
      .where(eq(cmsUserPreferences.userId, uid));
    await notifyDevices(db, uid, 'calendar_push', {
      ...told,
      page: 'https://other.example/',
    });
    expect(last()).toMatchObject({
      title: 'Mia',
      body: 'Her words',
      actionUrl: '/',
    });
    // A copy of the customer database reaches nobody.
    vi.stubEnv('EMAIL_DRY_RUN', 'true');
    await notifyDevices(db, uid, 'calendar_push', told);
    vi.stubEnv('EMAIL_DRY_RUN', '');
    expect(send).toHaveBeenCalledTimes(3);
    await db
      .update(cmsUserPreferences)
      .set({ data: choices?.data })
      .where(eq(cmsUserPreferences.userId, uid));
    send.mockClear();
    await notifyDevices(db, uid, 'calendar_push', event);
    // Event and consent writes may share a timestamp or come from different machines.
    // Even when the cutoff permits both writes, a changed topic must cancel this attempt.
    let rotation: Promise<void> | undefined;
    await notifyDevices(db, uid, 'calendar_push', {
      createdAt: new Date(Date.now() + 60_000),
      stillCurrent: async () => {
        rotation ??= (async () => {
          await patchUserPrefsObject(
            uid,
            'pushChannels',
            { calendar_push: false },
            db
          );
          await patchUserPrefsObject(
            uid,
            'pushChannels',
            { calendar_push: true },
            db
          );
        })();
        await rotation;
        return true;
      },
    });
    expect(rotation).toBeDefined();
    expect(send).toHaveBeenCalledTimes(1);
    const changedDuringCheck = vi.fn(async () => {
      // The member opted out and back in while the event was waiting.
      await db
        .update(cmsUserPreferences)
        .set({ updatedAt: new Date(event.createdAt.getTime() + 1000) })
        .where(eq(cmsUserPreferences.userId, uid));
      return true;
    });
    await notifyDevices(db, uid, 'calendar_push', {
      ...event,
      stillCurrent: changedDuringCheck,
    });
    expect(changedDuringCheck).toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    // A later layout write from a slower host cannot move the preference cutoff backwards.
    await patchUserPrefs(uid, { layout: 'compact' }, db);
    stillCurrent.mockClear();
    await notifyDevices(db, uid, 'calendar_push', event);
    expect(stillCurrent).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    await db
      .update(cmsUserPreferences)
      .set({ data: { pushChannels: { calendar_push: false } } })
      .where(eq(cmsUserPreferences.userId, uid));
    await notifyDevices(db, uid, 'calendar_push');
    expect(send).toHaveBeenCalledTimes(1);
    send.mockClear();
    send.mockRejectedValueOnce({ statusCode: 503 });
    await notifyDevices(db, uid);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0]?.[1])).toEqual({
      title: 'New notification',
      body: 'Open the app to view it.',
      actionUrl: '/',
    });
    expect((await inspectDevice(a, first)).subscribed).toBe(true);
    send.mockImplementationOnce(async () => {
      await removeDevice(a, {
        ...first,
        registrationId: replacement.registrationId,
      });
      await saveDevice(a, first);
      throw { statusCode: 410 };
    });
    await notifyDevices(db, uid);
    expect((await inspectDevice(a, first)).subscribed).toBe(true);
    send.mockRejectedValueOnce({ statusCode: 404 });
    await notifyDevices(db, uid);
    expect((await inspectDevice(a, first)).subscribed).toBe(false);
    const latest = await saveDevice(a, first);
    vi.stubEnv('INDIGO_DEVICE_PUSH', 'false');
    await notifyDevices(db, uid);
    expect(send).toHaveBeenCalledTimes(3);
    await removeDevice(a, { ...first, registrationId: latest.registrationId });
    vi.stubEnv('INDIGO_DEVICE_PUSH', 'true');
    const results = await Promise.allSettled(
      Array.from({ length: 21 }, () => saveDevice(a, { ...device(), binding }))
    );
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(19);
    expect(await exportDevices(db, uid)).toHaveLength(20);
    await saveDevice(b, other);
    await db
      .update(session)
      .set({ expiresAt: new Date(0) })
      .where(eq(session.id, b.session.session.id));
    await expect(inspectDevice(b, other)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await blockUserWrites(db, uid);
    await expect(saveDevice(a, first)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await notifyDevices(db, uid);
    expect(send).toHaveBeenCalledTimes(3);
    await eraseDevices(db, uid);
    expect(await exportDevices(db, uid)).toHaveLength(0);
    expect(await exportDevices(db, b.session.user.id)).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
    await db.delete(user).where(inArray(user.id, ids));
    await db
      .delete(userWriteFences)
      .where(inArray(userWriteFences.userId, ids));
    await client.end();
  }
}, 30000);
