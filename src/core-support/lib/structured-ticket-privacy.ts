import { saasTicketMessages, saasTickets } from '../schema/support-tickets';
import { visibleReply } from './reply-receipt';
import { displayStructuredTicketMessage } from './structured-ticket';
import { structuredTicketSourceSchema } from './structured-ticket-contract';
import { ticketTopic, topicsInstalled } from './ticket-topics';
import { TRPCError } from '@trpc/server';
import { and, asc, eq, getTableColumns, gt } from 'drizzle-orm';
import { z } from 'zod';

import { withUserErasureWrite } from '@/core/lib/analytics/user-write-fence';
import { registerMemoryStat } from '@/core/lib/infra/memory-stats';
import { registerHook } from '@/core/lib/module/module-hooks';
import type { DrizzleDB } from '@/server/db';

export interface StructuredTicketPrivacyRegistration {
  (): void;
  isCurrent: () => boolean;
}
type Entry = {
  mode: 'bridge' | 'persistent';
  registration?: StructuredTicketPrivacyRegistration;
};
const key = Symbol.for('indigo.support.structured-ticket-privacy');
const holder = globalThis as typeof globalThis & { [key]?: Map<string, Entry> };
const registrations = (holder[key] ??= new Map<string, Entry>());
registerMemoryStat('support.structuredTicketPrivacy', () => registrations.size);

function install(
  db: DrizzleDB,
  source: string,
  mode: Entry['mode']
): StructuredTicketPrivacyRegistration {
  if (!registrations.has(source) && registrations.size >= 64)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Structured support privacy source limit reached',
    });
  const entry: Entry = { mode };
  const removeExport = registerHook(
    'user.export',
    async (value, bundle) => {
      const userId = z.string().uuid().parse(value);
      const tickets = [];
      const topics = await topicsInstalled(db);
      let after: string | undefined;
      for (;;) {
        const page = await db
          .select({
            ...getTableColumns(saasTickets),
            topic: ticketTopic(topics),
          })
          .from(saasTickets)
          .where(
            and(
              eq(saasTickets.userId, userId),
              eq(saasTickets.source, source),
              after ? gt(saasTickets.id, after) : undefined
            )
          )
          .orderBy(asc(saasTickets.id))
          .limit(100);
        for (const ticket of page) {
          const messages = [];
          let messageAfter: string | undefined;
          for (;;) {
            const rows = await db
              .select()
              .from(saasTicketMessages)
              .where(
                and(
                  eq(saasTicketMessages.ticketId, ticket.id),
                  messageAfter
                    ? gt(saasTicketMessages.id, messageAfter)
                    : undefined
                )
              )
              .orderBy(asc(saasTicketMessages.id))
              .limit(100);
            messages.push(
              ...rows.map((row) =>
                displayStructuredTicketMessage(ticket, visibleReply(row))
              )
            );
            if (rows.length < 100) break;
            messageAfter = rows.at(-1)?.id;
          }
          tickets.push({ ...ticket, messages });
        }
        if (page.length < 100) break;
        after = page.at(-1)?.id;
      }
      bundle['supportIntakes:' + source] = tickets;
    },
    { id: 'core-support.intake.' + source + '.export' }
  );
  let removeErase: () => void;
  try {
    removeErase = registerHook(
      'user.anonymize.prepare',
      async (value) => {
        const userId = z.string().uuid().parse(value);
        await withUserErasureWrite(db, userId, async (tx) => {
          await tx
            .delete(saasTickets)
            .where(
              and(
                eq(saasTickets.userId, userId),
                eq(saasTickets.source, source)
              )
            );
        });
      },
      { id: 'core-support.intake.' + source + '.anonymize.prepare' }
    );
  } catch (error) {
    removeExport();
    throw error;
  }
  registrations.set(source, entry);
  const registration = Object.assign(
    () => {
      removeErase();
      removeExport();
      if (registrations.get(source) === entry) registrations.delete(source);
    },
    { isCurrent: () => registrations.get(source) === entry }
  );
  entry.registration = registration;
  return registration;
}

/** Declare at support startup even when the matching intake bridge is disabled. Only explicit process shutdown removes this durable pair. */
export function registerStructuredTicketPersistence(
  db: DrizzleDB,
  sourceValue: string
): StructuredTicketPrivacyRegistration {
  const source = structuredTicketSourceSchema.parse(sourceValue),
    current = registrations.get(source);
  // Separate server and Next.js module graphs declare the same deployment source. Reuse its privacy lifetime.
  if (current?.mode === 'persistent' && current.registration)
    return current.registration;
  return install(db, source, 'persistent');
}

/** Optional bridges borrow durable privacy when declared; otherwise they own a temporary named pair. Disposal never removes an independent persistence declaration. */
export function registerStructuredTicketPrivacy(
  db: DrizzleDB,
  sourceValue: string
): StructuredTicketPrivacyRegistration {
  const source = structuredTicketSourceSchema.parse(sourceValue),
    current = registrations.get(source);
  if (current?.mode === 'persistent')
    return Object.assign(() => {}, {
      isCurrent: () => registrations.get(source) === current,
    });
  return install(db, source, 'bridge');
}
