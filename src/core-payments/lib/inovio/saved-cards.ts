import {
  type CardPayment,
  type CardState,
  readCardPayment,
  sameMode,
} from './card-state';
import { INOVIO } from './config';
import {
  blockStoredCard,
  findStoredCards,
  readStoredCard,
} from './stored-card';
import { TRPCError } from '@trpc/server';
import { type SQL, and, desc, eq, inArray, or, sql } from 'drizzle-orm';

import { saasPaymentTransactions as payments } from '@/core-payments/schema/payments';
import { withUserWrite } from '@/core/lib/analytics/user-write-fence';
import { type DbClient, db } from '@/server/db';

/**
 * A saved card is the card of an earlier payment. The payment row already holds the
 * two references which Inovio gave for it, so nothing else about a card is stored.
 */
interface Card {
  customerId: string;
  cardId: string;
  brand: string | null;
  last4: string | null;
}
/** No card is the default while renewals still use a sealed card of the former site. */
export interface SavedCard {
  /** The payment which brought the card. The references stay on the server. */
  id: string;
  brand: string | null;
  last4: string | null;
  isDefault: boolean;
}
type Group = Card & {
  id: string;
  /** Every payment with this card. An open page may still name an older one. */
  ids: string[];
  defaultAt: string;
  cards: Card[];
  membership: boolean;
};

const usable = (payment: CardPayment | null): payment is CardPayment =>
  !!payment?.state.cardId &&
  !!payment.state.customerId &&
  !payment.state.cardRemoved &&
  sameMode(payment);

/** Newest first. Inovio gives one card new references with every new purchase. */
async function groups(client: DbClient, owner: Owner) {
  const rows = await client
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.organizationId, owner.organizationId),
        owner.userId ? eq(payments.userId, owner.userId) : undefined,
        eq(payments.providerId, INOVIO),
        eq(payments.status, 'successful'),
        sql`${payments.rawResponse}->>'cardId' IS NOT NULL`
      )
    )
    .orderBy(desc(payments.createdAt))
    .limit(200);
  const found = new Map<string, Group>();
  for (const row of rows) {
    const payment = readCardPayment(row);
    if (!usable(payment)) continue;
    const { customerId, cardId, brand, last4, cardDefaultAt } = payment.state;
    if (!customerId || !cardId) continue;
    const card = {
      customerId,
      cardId,
      brand: brand ?? null,
      last4: last4 ?? null,
    };
    const key = last4 ? brand + ':' + last4 : cardId;
    const known = found.get(key);
    const group = known ?? {
      ...card,
      id: payment.id,
      ids: [],
      defaultAt: '',
      cards: [],
      membership: false,
    };
    group.ids.push(payment.id);
    group.cards.push(card);
    group.membership ||= payment.request.mode === 'subscription';
    if (cardDefaultAt && cardDefaultAt > group.defaultAt)
      group.defaultAt = cardDefaultAt;
    found.set(key, group);
  }
  return Array.from(found.values());
}
interface Owner {
  organizationId: string;
  userId?: string;
}

const chosen = (list: Group[]) =>
  list
    .filter((group) => group.defaultAt)
    .sort((a, b) => b.defaultAt.localeCompare(a.defaultAt))[0];

/** The card the member chose for renewals. */
export async function defaultCard(client: DbClient, organizationId: string) {
  return chosen(await groups(client, { organizationId }));
}

/** What is left after the member removed the card of the membership. */
export async function newestCard(client: DbClient, organizationId: string) {
  return (await groups(client, { organizationId }))[0];
}

/** `membership` is the provider reference of the current one. Same order as in `renewals.ts`. */
export async function savedCards(
  owner: Required<Owner>,
  membership?: string | null
): Promise<SavedCard[]> {
  const list = await groups(db, owner);
  const picked = chosen(list);
  const sealed =
    !picked && list.length && membership
      ? await readStoredCard(db, membership)
      : null;
  const used = sealed
    ? list.find((group) =>
        group.cards.some((card) => card.cardId === sealed.cardId)
      )
    : (picked ?? list.find((card) => card.membership) ?? list[0]);
  return list
    .map(({ id, brand, last4 }) => ({
      id,
      brand,
      last4,
      isDefault: id === used?.id,
    }))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

/** Somebody else's card and an unknown one look the same. */
async function ownCard(client: DbClient, owner: Required<Owner>, id: string) {
  const card = (await groups(client, owner)).find((item) =>
    item.ids.includes(id)
  );
  if (!card)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Card not found' });
  return card;
}
export const savedCard = (owner: Required<Owner>, id: string) =>
  ownCard(db, owner, id);

export async function setDefaultCard(owner: Required<Owner>, id: string) {
  await withUserWrite(db, owner.userId, async (tx) => {
    await ownCard(tx, owner, id);
    const change = JSON.stringify({ cardDefaultAt: new Date().toISOString() });
    await tx
      .update(payments)
      .set({ rawResponse: sql`${payments.rawResponse} || ${change}::jsonb` })
      .where(eq(payments.id, id));
  });
}

const REMOVED = {
  customerId: null,
  cardId: null,
  cardDefaultAt: null,
  cardRemoved: true,
};
export async function eraseCard(client: DbClient, rows: SQL | undefined) {
  await client
    .update(payments)
    .set({
      paymentMethodId: null,
      rawResponse: sql`${payments.rawResponse} || ${JSON.stringify(REMOVED)}::jsonb`,
    })
    .where(and(eq(payments.providerId, INOVIO), rows));
}

/** The references are erased, so neither a purchase nor a renewal can use the card again. */
export async function removeCard(owner: Required<Owner>, id: string) {
  await withUserWrite(db, owner.userId, async (tx) => {
    const { cards, brand, last4 } = await ownCard(tx, owner, id);
    const rows = (stages: CardState['stage'][]) =>
      and(
        eq(payments.organizationId, owner.organizationId),
        eq(payments.providerId, INOVIO),
        inArray(sql`${payments.rawResponse}->>'stage'`, stages),
        or(
          inArray(
            sql`${payments.rawResponse}->>'cardId'`,
            cards.map((card) => card.cardId)
          ),
          // A running charge may already hold new references of the same card.
          last4
            ? sql`${payments.rawResponse}->>'last4'=${last4} AND ${payments.rawResponse}->>'brand' IS NOT DISTINCT FROM ${brand}::text`
            : undefined
        )
      );
    // A running charge still needs its references. Settling it erases them. It is marked
    // first: a charge that settles between the two updates is then erased by the second.
    await tx
      .update(payments)
      .set({
        rawResponse: sql`${payments.rawResponse} || '{"cardRemoved":true}'::jsonb`,
      })
      .where(
        rows(['submitted', 'challenge', 'finalizing', 'declined', 'review'])
      );
    // `created` is a renewal which was reserved with this card and not sent yet.
    await eraseCard(tx, rows(['settled', 'created']));
    for (const card of cards)
      for (const { membership, organizationId } of await findStoredCards(
        tx,
        card.customerId
      ))
        if (
          organizationId === owner.organizationId &&
          (await readStoredCard(tx, membership))?.cardId === card.cardId
        )
          await blockStoredCard(tx, membership);
  });
}
