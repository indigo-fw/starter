/**
 * Keeps members in step with outside mailing services (contacts.ts).
 *
 * The account is the truth. A sweep compares each changed member with the last state sent
 * and queues a job without an address; the job reads the member again when it runs. So a
 * change is never lost, sent twice or sent about somebody who left meanwhile. The product
 * says who its members are and what a service may know about them. Nothing is queued or
 * sent while `outboundHold` answers.
 */
import {
  type ContactList,
  type ContactState,
  type ContactType,
  brevoContacts,
  emailOctopusContacts,
} from './contacts';
import { type SQL, and, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { registerCronJob } from '@/core/lib/infra/cron';
import {
  enqueueTask,
  enqueueTaskOnce,
  startDbQueueWorker,
} from '@/core/lib/infra/db-queue';
import { createLogger } from '@/core/lib/infra/logger';
import { outboundHold, reportHold } from '@/core/lib/infra/outbound';
import { registerHook } from '@/core/lib/module/module-hooks';
import type { DrizzleDB } from '@/server/db';
import { user } from '@/server/db/schema/auth';
import { saasTaskQueue as tasks } from '@/server/db/schema/task-queue';

const PAGE = 200;
const log = createLogger('contacts');

export interface Contact extends Omit<ContactState, 'list'> {
  /** The account id. */
  id: string;
  /** The member allows this mail. */
  wanted: boolean;
  /**
   * A new member may be put on the list without a known earlier state. Everybody else is
   * only updated until they allow mail again.
   */
  isNew: boolean;
}
export interface ContactEvent {
  /** Queued once per key, for example the id of a payment. */
  key: string;
  userId: string;
  name: string;
}
export interface ContactSyncOptions {
  /** Names the task queue, the two schedules and the hooks. Keep it once jobs exist. */
  name: string;
  /** The services in use now. Empty while the feature is off. */
  lists: () => ContactList[];
  /** Reads the current state of these accounts. Leaves out who must not be sent. */
  read: (db: DrizzleDB, ids: string[]) => Promise<Contact[]>;
  /** SELECT with one column `id`: members changed since the last run minutes ago. */
  changed: () => SQL;
  /** The same for the daily run: whoever was active, paid or ended a term. */
  active: () => SQL;
  /** What a service starts an automation on, sent after the attributes of the same change. */
  events?: (db: DrizzleDB) => Promise<ContactEvent[]>;
  /** Refuses more addresses than `isMailbox` does. */
  accepts?: (email: string) => boolean;
}

/** A real mailbox. Erased accounts and sign-ups without an address have placeholders. */
export function isMailbox(email: string): boolean {
  return (
    z.email().safeParse(email).success &&
    !/@(gdpr\.invalid|deleted\.local)$/i.test(email) &&
    !/^-{2,}deleted/i.test(email) &&
    !/\.(invalid|local|localhost|test|example)$/i.test(email)
  );
}

/**
 * The services with credentials: BREVO_API_KEY with BREVO_LIST_ID, EMAILOCTOPUS_API_KEY
 * with EMAILOCTOPUS_LIST_ID. `schema` names every attribute `read` returns.
 */
export function configuredContactLists(
  schema: Readonly<Record<string, ContactType>>
): ContactList[] {
  const env = process.env;
  const listId = Number(env.BREVO_LIST_ID);
  return [
    ...(env.BREVO_API_KEY && Number.isSafeInteger(listId) && listId > 0
      ? [brevoContacts({ apiKey: env.BREVO_API_KEY, listId }, schema)]
      : []),
    ...(env.EMAILOCTOPUS_API_KEY && env.EMAILOCTOPUS_LIST_ID
      ? [
          emailOctopusContacts({
            apiKey: env.EMAILOCTOPUS_API_KEY,
            listId: env.EMAILOCTOPUS_LIST_ID,
          }),
        ]
      : []),
  ];
}

const digest = (contact: Contact) =>
  createHash('sha256')
    .update(JSON.stringify([contact.email, contact.wanted, contact.attributes]))
    .digest('hex');

const jobSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('save'),
    id: z.uuid(),
    digest: z.string(),
    wanted: z.boolean(),
    join: z.boolean(),
  }),
  z.object({ op: z.literal('event'), userId: z.uuid(), name: z.string() }),
  z.object({ op: z.literal('forget'), email: z.string().optional() }),
  z.object({
    op: z.literal('move'),
    userId: z.uuid(),
    email: z.string().optional(),
  }),
]);

async function pages(
  db: DrizzleDB,
  from: SQL,
  run: (ids: string[]) => Promise<unknown>
) {
  for (let after = ''; ;) {
    const rows = await db.execute<{ id: string }>(
      sql`SELECT id FROM (${from}) AS found WHERE id>${after} ORDER BY id LIMIT ${PAGE}`
    );
    const last = rows.at(-1);
    if (!last) return;
    await run(rows.map(({ id }) => id));
    if (rows.length < PAGE) return;
    after = last.id;
  }
}

/** One engine per product. Call `installErasure` in every process, `register` in the server. */
export function createContactSync(options: ContactSyncOptions) {
  const { name } = options;
  const mailable = (email: string) =>
    isMailbox(email) && (options.accepts?.(email) ?? true);

  /** The services to write to now. Empty when switched off, without credentials or on a copy. */
  function openLists(): ContactList[] {
    const lists = options.lists();
    if (!lists.length) return [];
    const hold = outboundHold();
    if (!hold) return lists;
    reportHold(name, hold);
    return [];
  }
  async function read(db: DrizzleDB, ids: string[]) {
    if (!ids.length) return [];
    return (await options.read(db, ids)).filter(({ email }) => mailable(email));
  }

  /** Queues every listed member whose state differs from the last one queued. */
  async function queueContacts(db: DrizzleDB, ids: string[]): Promise<number> {
    let queued = 0;
    for (const contact of await read(db, ids)) {
      const state = digest(contact);
      queued += await db.transaction(async (tx) => {
        // Two servers sweep at once: the second one sees the job of the first.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${'contact:' + contact.id},0))`
        );
        const [last] = await tx
          .select({ payload: tasks.payload, status: tasks.status })
          .from(tasks)
          .where(
            and(
              eq(tasks.queue, name),
              sql`md5(${tasks.payload}->>'id')=md5(${contact.id})`,
              sql`${tasks.payload}->>'id'=${contact.id}`
            )
          )
          .orderBy(sql`${tasks.createdAt} DESC`)
          .limit(1);
        const before = jobSchema.safeParse(last?.payload).data;
        const known = before?.op === 'save' ? before : null;
        if (known?.digest === state) return 0;
        // Only a new member, or one who allows mail again, is put on the list. Everybody else
        // is only updated, so a person who left in the service itself stays out.
        const join =
          contact.wanted &&
          (known
            ? !known.wanted || (known.join && last?.status !== 'completed')
            : contact.isNew);
        await enqueueTask(
          name,
          {
            op: 'save',
            id: contact.id,
            digest: state,
            wanted: contact.wanted,
            join,
          },
          { maxAttempts: 5, tx }
        );
        return 1;
      });
    }
    return queued;
  }

  /** New members, edits, preferences and payments of the last minutes. */
  async function sweepChanges(db: DrizzleDB): Promise<void> {
    if (!openLists().length) return;
    await pages(db, options.changed(), (ids) => queueContacts(db, ids));
    for (const { key, userId, name: event } of (await options.events?.(db)) ??
      [])
      await enqueueTaskOnce(
        name,
        key,
        { op: 'event', userId, name: event },
        // After the attributes of the same change.
        { maxAttempts: 5, runAfter: new Date(Date.now() + 60_000) }
      );
  }

  /** Once a day everybody who was active, paid or ended a term, and new members missed above. */
  async function sweepActive(db: DrizzleDB): Promise<void> {
    if (!openLists().length) return;
    await pages(db, options.active(), (ids) => queueContacts(db, ids));
  }

  async function processJob(
    db: DrizzleDB,
    payload: unknown,
    taskId?: string
  ): Promise<void> {
    const job = jobSchema.parse(payload);
    // Asked again: a copied database brings the open jobs of the original installation.
    const lists = openLists();
    if (!lists.length) return;
    if (job.op === 'forget' || job.op === 'move') {
      if (!job.email) return;
      const [owner] =
        job.op === 'move'
          ? await db
              .select({ email: user.email })
              .from(user)
              .where(
                and(eq(user.id, job.userId), userWritableCondition(job.userId))
              )
              .limit(1)
          : [];
      // The account is gone: erase. The member changed back: nothing to do.
      if (owner?.email.toLowerCase() !== job.email.toLowerCase())
        for (const list of lists)
          await (owner && mailable(owner.email)
            ? list.move(job.email, owner.email)
            : list.forget(job.email));
      // The queue must not keep a former address or one of an erased account.
      if (taskId)
        await db
          .update(tasks)
          .set({ payload: sql`${tasks.payload}-'email'` })
          .where(eq(tasks.id, taskId));
      return;
    }
    const [contact] = await read(db, [job.op === 'save' ? job.id : job.userId]);
    if (!contact) return;
    if (job.op === 'event') {
      if (contact.wanted)
        for (const list of lists) await list.event?.(contact.email, job.name);
      return;
    }
    const state: ContactState = {
      email: contact.email,
      attributes: contact.attributes,
      tags: contact.tags,
      list: !contact.wanted ? 'leave' : job.join ? 'join' : 'keep',
    };
    for (const list of lists) await list.save(state);
  }

  /** An erased account disappears from the services too. The address is still readable here. */
  async function forgetContact(db: DrizzleDB, userId: string): Promise<void> {
    if (!openLists().length) return;
    const [row] = await db
      .select({ email: user.email, anonymous: user.isAnonymous })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1);
    if (!row || row.anonymous || !mailable(row.email)) return;
    await enqueueTaskOnce(
      name,
      `forget:${userId}`,
      { op: 'forget', email: row.email },
      { maxAttempts: 8 }
    );
  }

  /** The services keep the choice of the member, only the address is replaced. */
  async function moveContact(
    db: DrizzleDB,
    userId: string,
    previous: string
  ): Promise<void> {
    if (!openLists().length || !mailable(previous)) return;
    await enqueueTask(
      name,
      { op: 'move', userId, email: previous },
      { maxAttempts: 8 }
    );
  }

  return {
    queue: name,
    sweepChanges,
    sweepActive,
    processJob,
    /** Every server process: an erasure or a new address can be confirmed in any of them. */
    installErasure(db: DrizzleDB): void {
      registerHook(
        'user.emailChanged',
        (userId, previous) => moveContact(db, userId, previous),
        { id: name + '.move' }
      );
      for (const event of [
        'user.anonymize.prepare',
        'user.beforeDelete',
      ] as const)
        registerHook(event, (userId) => forgetContact(db, userId), {
          id: name + '.forget',
        });
    },
    /** The schedules, and the worker that calls the services. */
    register(db: DrizzleDB, worker: boolean): void {
      registerCronJob({
        name,
        pattern: '*/5 * * * *',
        handler: () => sweepChanges(db),
      });
      registerCronJob({
        name: name + '-daily',
        pattern: '0 6 * * *',
        handler: () => sweepActive(db),
      });
      if (!worker) return;
      startDbQueueWorker(
        name,
        (payload, { taskId }) => processJob(db, payload, taskId),
        5_000
      );
      log.info('Contact lists ready', { services: openLists().length });
    },
  };
}
