import { saasTickets } from '../schema/support-tickets';
import { TRPCError } from '@trpc/server';
import { and, asc, eq, exists, inArray, isNull, ne, sql } from 'drizzle-orm';

import { userWritableCondition } from '@/core/lib/analytics/user-write-fence';
import { Policy, Role } from '@/core/policy';
import type { DbClient } from '@/server/db';
import { user } from '@/server/db/schema/auth';

const roles = Object.values(Role).filter((role) =>
  Policy.for(role).can('section.support')
);
export function eligibleSupportStaff() {
  return and(
    inArray(user.role, roles),
    eq(user.banned, false),
    sql`${user.isAnonymous} IS NOT TRUE`,
    userWritableCondition(sql`${user.id}`)
  );
}
export async function isSupportStaff(db: DbClient, actor: string) {
  const [staff] = await db
    .select({ id: user.id })
    .from(user)
    .where(and(eligibleSupportStaff(), eq(user.id, actor)))
    .limit(1);
  return !!staff;
}
export function supportStaff(db: DbClient, customer: string) {
  return db
    .select({ id: user.id, name: user.name })
    .from(user)
    .where(and(eligibleSupportStaff(), ne(user.id, customer)))
    .orderBy(asc(user.name), asc(user.id))
    .limit(100);
}
export async function activeAssignee(
  db: DbClient,
  ticket: { id: string; userId: string; assignedTo: string | null }
) {
  if (!ticket.assignedTo || ticket.assignedTo === ticket.userId) return null;
  const [recipient] = await db
    .select({ id: user.id })
    .from(user)
    .where(
      and(
        eligibleSupportStaff(),
        eq(user.id, ticket.assignedTo),
        exists(
          db
            .select({ id: saasTickets.id })
            .from(saasTickets)
            .where(
              and(
                eq(saasTickets.id, ticket.id),
                eq(saasTickets.userId, ticket.userId),
                eq(saasTickets.assignedTo, user.id)
              )
            )
            .limit(1)
        )
      )
    )
    .limit(1);
  return recipient?.id ?? null;
}
// Current actor, new assignee and the expected previous assignment are predicates of one write.
export async function changeAssignee(
  db: DbClient,
  actor: string,
  input: {
    ticketId: string;
    assignedTo: string | null;
    expectedAssignedTo: string | null;
  }
) {
  const staff = (id: string) =>
    exists(
      db
        .select({ id: user.id })
        .from(user)
        .where(and(eligibleSupportStaff(), eq(user.id, id)))
        .limit(1)
    );
  const [changed] = await db
    .update(saasTickets)
    .set({ assignedTo: input.assignedTo, updatedAt: new Date() })
    .where(
      and(
        eq(saasTickets.id, input.ticketId),
        staff(actor),
        input.expectedAssignedTo === null
          ? isNull(saasTickets.assignedTo)
          : eq(saasTickets.assignedTo, input.expectedAssignedTo),
        input.assignedTo === null
          ? undefined
          : and(
              ne(saasTickets.userId, input.assignedTo),
              staff(input.assignedTo)
            )
      )
    )
    .returning({ id: saasTickets.id });
  if (!changed)
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Ticket or staff availability changed. Refresh the ticket.',
    });
}
