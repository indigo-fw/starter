/**
 * The switches a member sees for bulk mail and browser alerts.
 *
 * Each switch is submitted with the binding it was shown with. The binding covers the
 * session, the account, its address and the stored choice, so a page left open, another
 * browser session or an unsubscribe in between is refused instead of overwriting the newer
 * choice. A repeated unsubscribe changes the binding as well.
 *
 * channels.ts keeps the opt-out default. The newsletter has an explicit receipt on top,
 * bound to the address it was given for; `bulkConsentRevision` of the project decides what
 * each channel needs before mail goes out.
 */
import { setChannelEnabled } from './channels';
import { newsletterReceipt, newsletterTarget } from './newsletter-receipt';
import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import {
  userWritableCondition,
  withUserWrite,
} from '@/core/lib/analytics/user-write-fence';
import { isSessionInvalidated } from '@/core/lib/auth/session-invalidation';
import { readUserLifecycle } from '@/core/lib/auth/user-lifecycle';
import { patchUserPrefs, patchUserPrefsObject } from '@/core/lib/preferences';
import { type DrizzleDBOrTx, db } from '@/server/db';
import { session, user } from '@/server/db/schema/auth';
import { cmsUserPreferences as preferences } from '@/server/db/schema/user-preferences';

const fingerprint = (...parts: string[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');
function deny(): never {
  throw new TRPCError({ code: 'PRECONDITION_FAILED' });
}

// The per-channel version changes even when a signed unsubscribe repeats the same value.
// Malformed versions cannot resurrect an earlier binding or prevent a fresh unsubscribe.
function preferenceVersion(record: unknown, channel: string) {
  if (record === undefined) return '';
  if (!record || typeof record !== 'object' || Array.isArray(record))
    return 'invalid';
  if (!Object.hasOwn(record, channel)) return '';
  const value = (record as Record<string, unknown>)[channel];
  return typeof value === 'string' && z.string().uuid().safeParse(value).success
    ? value
    : 'invalid';
}

/**
 * The session row stays locked, but its expiry and process invalidation can change while a
 * preference write or another lookup waits. Call it again before the transaction ends.
 */
export async function requirePreferenceSession(
  tx: DrizzleDBOrTx,
  uid: string,
  sid: string
) {
  const [account] = await tx
    .select({
      email: user.email,
      verified: user.emailVerified,
      created: session.createdAt,
    })
    .from(user)
    .innerJoin(session, eq(session.userId, user.id))
    .where(
      and(
        eq(user.id, uid),
        eq(user.banned, false),
        eq(user.isAnonymous, false),
        userWritableCondition(uid),
        eq(session.id, sid),
        sql`${session.expiresAt}>clock_timestamp() AT TIME ZONE 'UTC'`
      )
    )
    .limit(1)
    .for('share');
  if (!account || isSessionInvalidated(uid, account.created)) deny();
  return account;
}

/** The account or its session no longer allows this. Every other error is a real failure. */
export function preferenceUnavailable(error: unknown): boolean {
  return (
    error instanceof TRPCError &&
    (error.code === 'FORBIDDEN' || error.code === 'PRECONDITION_FAILED')
  );
}

/** Runs one save under the account write fence. False means refused or out of date. */
export async function submitPreference(
  userId: string,
  save: (tx: DrizzleDBOrTx) => Promise<void>
): Promise<boolean> {
  try {
    await withUserWrite(db, userId, save);
    return true;
  } catch (error) {
    if (!preferenceUnavailable(error)) throw error;
    return false;
  }
}

/**
 * `emailChannels` are the bulk channels with their own switch, besides the newsletter and
 * the global `marketing` one. `pushTopics` are the keys of the preference `pushChannels`.
 */
export function createPreferenceForms<
  Email extends string,
  Push extends string,
>(options: { emailChannels: readonly Email[]; pushTopics: readonly Push[] }) {
  const { emailChannels, pushTopics } = options;
  const stored = z.object({
    emailChannels: z
      .object(
        Object.fromEntries(
          ['newsletter', 'marketing', ...emailChannels].map((channel) => [
            channel,
            z.boolean().optional(),
          ])
        )
      )
      .optional(),
    newsletterConsent: z.unknown().optional(),
    emailChannelRevisions: z.unknown().optional(),
    pushChannelRevisions: z.unknown().optional(),
    pushChannels: z.unknown().optional(),
  });

  /** The current choices and their bindings. `write` locks them for a save. */
  async function read(
    tx: DrizzleDBOrTx,
    uid: string,
    sid: string,
    write = false
  ) {
    const lifecycle = await readUserLifecycle(tx, uid);
    if (lifecycle.anonymous || !sid) deny();
    const account = await requirePreferenceSession(tx, uid, sid);
    if (write)
      await tx
        .insert(preferences)
        .values({ userId: uid, data: {} })
        .onConflictDoNothing();
    const query = tx
      .select({ data: preferences.data })
      .from(preferences)
      .where(eq(preferences.userId, uid))
      .limit(1);
    const [row] = await (write ? query.for('update') : query);
    const result = stored.safeParse(row ? row.data : {});
    if (!result.success) deny();
    const { data } = result;
    const channels = data.emailChannels;
    const receipt = newsletterReceipt.safeParse(data.newsletterConsent);
    const target = newsletterTarget(
      uid,
      lifecycle.registrationId,
      account.email
    );
    const emailVersion = (channel: string) =>
      preferenceVersion(data.emailChannelRevisions, channel);
    const eligible =
      account.verified &&
      !!lifecycle.registrationId &&
      channels?.marketing !== false;
    // Bind each form independently so unrelated preference saves can proceed in parallel.
    const email = Object.fromEntries(
      emailChannels.map((channel) => [
        channel,
        {
          /** Null when the member never chose. */
          choice: channels?.[channel] ?? null,
          binding: fingerprint(
            'email-form-v1',
            channel,
            sid,
            target,
            String(channels?.[channel]),
            String(channels?.marketing),
            String(account.verified),
            emailVersion(channel),
            emailVersion('marketing')
          ),
        },
      ])
    ) as Record<Email, { choice: boolean | null; binding: string }>;
    const topics = z
      .record(z.string(), z.unknown())
      .safeParse(data.pushChannels === undefined ? {} : data.pushChannels);
    const push = topics.success
      ? pushTopics.map((channel) => {
          const value = topics.data[channel];
          const version = preferenceVersion(data.pushChannelRevisions, channel);
          return {
            channel,
            enabled: value === true,
            /** The member has never answered, also not with no. */
            undecided: !Object.hasOwn(topics.data, channel) && version === '',
            binding: fingerprint(
              'push-form-v1',
              channel,
              sid,
              target,
              String(value === true),
              String(value === false),
              version
            ),
          };
        })
      : [];
    return {
      address: account.email,
      verified: account.verified,
      registrationId: lifecycle.registrationId,
      target,
      /** May switch bulk mail on. Switching off is always allowed. */
      eligible,
      /** False after the global opt-out. */
      marketing: channels?.marketing ?? null,
      newsletter: {
        choice: channels?.newsletter ?? null,
        /** Chosen explicitly, for the current address. */
        requested:
          channels?.newsletter === true &&
          receipt.success &&
          receipt.data.target === target,
        binding: fingerprint(
          'newsletter-form',
          sid,
          target,
          String(eligible),
          String(channels?.newsletter),
          receipt.success ? receipt.data.revision : '',
          emailVersion('newsletter'),
          emailVersion('marketing')
        ),
      },
      email,
      push,
      /** The checked preferences, for the consent policy of the project. */
      preferences: data,
    };
  }

  return {
    read,
    async saveNewsletter(
      tx: DrizzleDBOrTx,
      uid: string,
      sid: string,
      binding: unknown,
      enabled: boolean
    ): Promise<void> {
      const { newsletter, eligible, target } = await read(tx, uid, sid, true);
      if (newsletter.binding !== binding || (enabled && !eligible)) deny();
      await setChannelEnabled(uid, 'newsletter', enabled, tx);
      const receipt: z.infer<typeof newsletterReceipt> = {
        version: 1,
        revision: crypto.randomUUID(),
        target,
        at: Date.now(),
      };
      await patchUserPrefs(
        uid,
        { newsletterConsent: enabled ? receipt : null },
        tx
      );
      await requirePreferenceSession(tx, uid, sid);
    },
    async saveEmail(
      tx: DrizzleDBOrTx,
      uid: string,
      sid: string,
      channel: Email,
      binding: unknown,
      enabled: boolean
    ): Promise<void> {
      const { email, eligible } = await read(tx, uid, sid, true);
      if (email[channel]?.binding !== binding || (enabled && !eligible)) deny();
      await setChannelEnabled(uid, channel, enabled, tx);
      await requirePreferenceSession(tx, uid, sid);
    },
    async savePush(
      tx: DrizzleDBOrTx,
      uid: string,
      sid: string,
      topic: Push,
      binding: unknown,
      enabled: boolean
    ): Promise<void> {
      const { push } = await read(tx, uid, sid, true);
      const item = push.find(({ channel }) => channel === topic);
      if (!item || item.binding !== binding || item.enabled === enabled) deny();
      await patchUserPrefsObject(uid, 'pushChannels', { [topic]: enabled }, tx);
      await requirePreferenceSession(tx, uid, sid);
    },
  };
}
