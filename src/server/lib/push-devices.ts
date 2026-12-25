import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { ECDH, createECDH, createHash } from 'node:crypto';
import { z } from 'zod';

import { siteDefaults } from '@/config/site';
import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { isImpersonation } from '@/core/lib/auth/guest-history';
import { isSessionInvalidated } from '@/core/lib/auth/session-invalidation';
import { outboundHold } from '@/core/lib/infra/outbound';
import { getScope } from '@/core/lib/infra/scope';
import { patchUserPrefsObject } from '@/core/lib/preferences';
import { sitesEnabled } from '@/core/lib/site/registry';
import type { DbClient, DrizzleDB, DrizzleDBOrTx } from '@/server/db';
import { session, user } from '@/server/db/schema/auth';
import { saasPushSubscriptions as devices } from '@/server/db/schema/push-subscriptions';
import { cmsUserPreferences as preferences } from '@/server/db/schema/user-preferences';

const services = [
  'push.services.mozilla.com',
  'push.apple.com',
  'notify.windows.com',
];
function supported(value: string) {
  try {
    const url = new URL(value);
    const host = url.hostname;
    return (
      url.protocol === 'https:' &&
      url.href === value &&
      !url.port &&
      !url.username &&
      !url.password &&
      !value.includes('#') &&
      url.pathname.length > 1 &&
      (host === 'fcm.googleapis.com' ||
        host === 'android.googleapis.com' ||
        services.some(
          (service) => host === service || host.endsWith('.' + service)
        ))
    );
  } catch {
    return false;
  }
}
function canonical(value: string, bytes: number) {
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === bytes && decoded.toString('base64url') === value;
}
function curvePoint(value: string) {
  if (!canonical(value, 65)) return false;
  try {
    const key = Buffer.from(value, 'base64url');
    const point = ECDH.convertKey(key, 'prime256v1');
    return key[0] === 4 && Buffer.isBuffer(point) && point.equals(key);
  } catch {
    return false;
  }
}
const credentials = z.object({
  endpoint: z.string().max(2000).refine(supported),
  p256dh: z.string().length(87).refine(curvePoint),
  auth: z
    .string()
    .length(22)
    .refine((v) => canonical(v, 16)),
});
export const browserDevice = credentials
  .extend({ binding: z.string().length(64).optional() })
  .strict();
type Device = z.infer<typeof browserDevice>;
type Context = {
  db: DrizzleDB;
  headers: Headers;
  session: { user: { id: string }; session?: { id: string } | null };
};
function denied(): never {
  throw new TRPCError({ code: 'FORBIDDEN' });
}
function conflict(): never {
  throw new TRPCError({ code: 'CONFLICT' });
}
function bindingFor(ctx: Context) {
  const active = ctx.session.session;
  if (
    !active?.id ||
    isImpersonation(active) ||
    sitesEnabled() ||
    getScope() ||
    !ctx.headers ||
    ctx.headers.has('authorization') ||
    ctx.headers.has('x-api-key')
  )
    denied();
  return createHash('sha256')
    .update('device:v1:' + ctx.session.user.id + ':' + active.id)
    .digest('hex');
}

// Valid keys switch delivery on. INDIGO_DEVICE_PUSH=false, or an unclear value, switches it off.
function configuration() {
  const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey } =
    process.env;
  const choice = process.env.INDIGO_DEVICE_PUSH?.trim().toLowerCase();
  const subject =
    process.env.VAPID_SUBJECT?.trim() || `mailto:${siteDefaults.contactEmail}`;
  if (
    (choice && choice !== 'true') ||
    !publicKey ||
    !privateKey ||
    !/^mailto:[^\s@]+@[^\s@]+$/.test(subject) ||
    !curvePoint(publicKey) ||
    !canonical(privateKey, 32) ||
    sitesEnabled() ||
    getScope()
  )
    return null;
  try {
    const signing = createECDH('prime256v1');
    signing.setPrivateKey(Buffer.from(privateKey, 'base64url'));
    if (signing.getPublicKey().toString('base64url') !== publicKey) return null;
    return { publicKey, privateKey, subject };
  } catch {
    return null;
  }
}

export function devicePushEnabled() {
  return configuration() !== null;
}

async function checked<T>(
  ctx: Context,
  binding: string | undefined,
  run: (tx: DrizzleDBOrTx, uid: string) => Promise<T>
) {
  const uid = ctx.session.user.id;
  const sid = ctx.session.session?.id;
  if (!sid || bindingFor(ctx) !== binding) denied();
  return withUserWrite(ctx.db, uid, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'devices:' + uid},0))`
    );
    const checkSession = async () => {
      const [active] = await tx
        .select({ createdAt: session.createdAt })
        .from(session)
        .innerJoin(user, eq(user.id, session.userId))
        .where(
          and(
            eq(session.id, sid),
            eq(session.userId, uid),
            eq(user.banned, false),
            eq(user.isAnonymous, false),
            sql`${session.expiresAt}>clock_timestamp() AT TIME ZONE 'UTC'`
          )
        )
        .limit(1)
        .for('share');
      if (!active || isSessionInvalidated(uid, active.createdAt)) denied();
    };
    await checkSession();
    const result = await run(tx, uid);
    // Waiting on a registration can outlast the browser login.
    await checkSession();
    return result;
  });
}
export async function deviceConfig(ctx: Context) {
  const binding = bindingFor(ctx);
  return checked(ctx, binding, async (tx, uid) => {
    const publicKey = configuration()?.publicKey ?? null;
    const [row] = await tx
      .select({ id: devices.id })
      .from(devices)
      .where(eq(devices.userId, uid))
      .limit(1);
    return { binding, publicKey, available: !!publicKey || !!row };
  });
}
function same(uid: string, input: Device) {
  return and(
    eq(devices.userId, uid),
    eq(devices.endpoint, input.endpoint),
    eq(devices.p256dh, input.p256dh),
    eq(devices.auth, input.auth)
  );
}
export function inspectDevice(ctx: Context, input: Device) {
  return checked(ctx, input.binding, async (tx, uid) => {
    const [row] = await tx
      .select({ id: devices.id })
      .from(devices)
      .where(same(uid, input))
      .limit(1);
    return row
      ? { subscribed: true as const, registrationId: row.id }
      : { subscribed: false as const };
  });
}
/** Turning on browser alerts turns on every topic the member never decided about. */
async function chooseTopics(tx: DrizzleDBOrTx, uid: string) {
  const [row] = await tx
    .select({ chosen: sql<unknown>`${preferences.data}->'pushChannels'` })
    .from(preferences)
    .where(eq(preferences.userId, uid))
    .limit(1);
  const chosen = z.record(z.string(), z.unknown()).safeParse(row?.chosen ?? {});
  if (!chosen.success) return;
  const open = pushTopic.options.filter(
    (topic) => !Object.hasOwn(chosen.data, topic)
  );
  await patchUserPrefsObject(
    uid,
    'pushChannels',
    Object.fromEntries(open.map((topic) => [topic, true])),
    tx
  );
}
export function saveDevice(ctx: Context, input: Device) {
  return checked(ctx, input.binding, async (tx, uid) => {
    if (!configuration()) denied();
    const validated = credentials.parse(input);
    const [existing] = await tx
      .select({ id: devices.id })
      .from(devices)
      .where(same(uid, input))
      .limit(1);
    if (existing) return { success: true, registrationId: existing.id };
    const rows = await tx
      .select({ id: devices.id })
      .from(devices)
      .where(eq(devices.userId, uid))
      .limit(20);
    if (rows.length >= 20) conflict();
    const [saved] = await tx
      .insert(devices)
      .values({
        ...validated,
        userId: uid,
        createdAt: sql`clock_timestamp() AT TIME ZONE 'UTC'`,
        updatedAt: sql`clock_timestamp() AT TIME ZONE 'UTC'`,
      })
      .onConflictDoNothing()
      .returning({ id: devices.id });
    if (!saved) conflict();
    await chooseTopics(tx, uid);
    return { success: true, registrationId: saved.id };
  });
}
export const deviceRemoval = browserDevice.extend({
  registrationId: z.string().min(1).max(200),
});
export function removeDevice(
  ctx: Context,
  input: z.infer<typeof deviceRemoval>
) {
  return checked(ctx, input.binding, async (tx, uid) => {
    const [removed] = await tx
      .delete(devices)
      .where(and(same(uid, input), eq(devices.id, input.registrationId)))
      .returning({ id: devices.id });
    if (!removed) conflict();
    return { success: true };
  });
}

// Topics are stored choices. Enrolling a browser stores the open ones, and a missing one sends nothing.
export const pushTopic = z.enum([
  'calendar_push',
  'streak_push',
  'winback_push',
  'reply_push',
  'media_push',
  'community_push',
]);
export type PushTopic = z.infer<typeof pushTopic>;
/** Everything a member decides about alerts. The preview is off until chosen, so enrolling never stores it. */
export const pushChoice = z.enum([...pushTopic.options, 'push_preview']);
export type PushChoice = z.infer<typeof pushChoice>;

function topicCondition(uid: string, topic: PushTopic, createdAt?: Date) {
  return and(
    eq(preferences.userId, uid),
    sql`${preferences.data}->'pushChannels'->${topic}::text='true'::jsonb`,
    createdAt
      ? sql`${preferences.updatedAt} <= ${createdAt.toISOString()}::timestamptz AT TIME ZONE 'UTC'`
      : undefined
  );
}

/** Conservative cutoff also suppresses a late opt-in or edited preferences during a pending event. */
export async function deviceTopicEligible(
  tx: DbClient,
  uid: string,
  topic: PushTopic,
  createdAt: Date
) {
  if (
    !configuration() ||
    !pushTopic.safeParse(topic).success ||
    !Number.isFinite(createdAt.getTime())
  )
    return false;
  const [choice] = await tx
    .select({ id: preferences.userId })
    .from(preferences)
    .where(
      and(
        topicCondition(uid, topic, createdAt),
        sql`EXISTS(SELECT 1 FROM ${devices} WHERE ${devices.userId}=${uid} AND ${devices.createdAt} <= ${createdAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')`
      )
    )
    .limit(1);
  return !!choice;
}

/** The only pages an alert may open besides the home page. */
const pushPage = z.union([
  z.literal('/account/community'),
  z.string().regex(/^\/chat\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
]);
const words = z.object({ title: z.string().min(1), body: z.string() });
export type PushWords = z.infer<typeof words>;

// A lock screen is public. The words come from server code and never carry account details.
// `preview` is the only place for message text, and only a member who chose it gets it.
export async function notifyDevices(
  db: DrizzleDB,
  uid: string,
  topic?: PushTopic,
  event?: {
    createdAt: Date;
    stillCurrent: () => Promise<boolean>;
    page?: string;
    words?: PushWords;
    preview?: PushWords;
    /** A newer alert with the same tag replaces the older one. */
    tag?: string;
  }
) {
  const vapidDetails = configuration();
  // A copied database carries the devices of real members.
  if (
    !vapidDetails ||
    outboundHold() !== null ||
    (event && (!topic || !Number.isFinite(event.createdAt.getTime()))) ||
    (topic !== undefined && !pushTopic.safeParse(topic).success)
  )
    return;
  const permitted = and(
    eq(devices.userId, uid),
    eq(user.banned, false),
    eq(user.isAnonymous, false),
    userWritableCondition(uid),
    event
      ? sql`${devices.createdAt} <= ${event.createdAt.toISOString()}::timestamptz AT TIME ZONE 'UTC'`
      : undefined,
    topic === undefined
      ? undefined
      : sql`EXISTS (SELECT 1 FROM ${preferences} WHERE ${topicCondition(uid, topic, event?.createdAt)})`
  );
  // Compare the exact choice across the async eligibility check. The event
  // timestamp alone cannot distinguish rapid edits or clock skew.
  const revision =
    topic === undefined
      ? sql<null>`NULL`
      : sql<
          string | null
        >`(SELECT ${preferences.data}->'pushChannelRevisions'->>${topic}::text
      FROM ${preferences} WHERE ${preferences.userId}=${uid})`;
  const rows = await db
    .select({ id: devices.id, revision })
    .from(devices)
    .innerJoin(user, eq(devices.userId, user.id))
    .where(permitted)
    .limit(20);
  if (!rows.length) return;
  const { sendNotification } = await import('web-push');
  const message = (preview: boolean) =>
    JSON.stringify({
      ...((preview ? words.safeParse(event?.preview).data : undefined) ??
        words.safeParse(event?.words).data ?? {
          title: 'New notification',
          body: 'Open the app to view it.',
        }),
      actionUrl: pushPage.safeParse(event?.page).data ?? '/',
      tag: event?.tag,
    });
  await Promise.allSettled(
    rows.map(async ({ id, revision: observed }) => {
      if (event && !(await event.stillCurrent())) return;
      // Registration time, choice cutoff, owner and exact device must agree in the same snapshot.
      const [row] = await db
        .select({
          endpoint: devices.endpoint,
          p256dh: devices.p256dh,
          auth: devices.auth,
          revision,
          preview: sql<boolean>`EXISTS (SELECT 1 FROM ${preferences} WHERE ${preferences.userId}=${uid}
            AND ${preferences.data}->'pushChannels'->'push_preview'='true'::jsonb)`,
        })
        .from(devices)
        .innerJoin(user, eq(devices.userId, user.id))
        .where(and(permitted, eq(devices.id, id)))
        .limit(1);
      if (
        !row ||
        observed !== row.revision ||
        !credentials.safeParse(row).success ||
        configuration()?.publicKey !== vapidDetails.publicKey
      )
        return;
      try {
        await sendNotification(
          {
            endpoint: row.endpoint,
            keys: { auth: row.auth, p256dh: row.p256dh },
          },
          message(row.preview === true),
          { vapidDetails, TTL: 300, timeout: 10000 }
        );
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          'statusCode' in error &&
          (error.statusCode === 410 || error.statusCode === 404)
        ) {
          await db
            .delete(devices)
            .where(and(eq(devices.id, id), same(uid, row)));
        }
      }
    })
  );
}
