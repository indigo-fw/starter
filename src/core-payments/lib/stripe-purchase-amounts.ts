import type {
  SubscriptionPaymentReceipt,
  VerifiedPaymentAmounts,
} from '../types/payment';
import type Stripe from 'stripe';

const cents = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= 2147483647;

type ShippingCost = Pick<
  Stripe.Checkout.Session.ShippingCost,
  'amount_subtotal' | 'amount_tax' | 'amount_total'
>;

function amounts(
  receipt: SubscriptionPaymentReceipt,
  tax: unknown,
  shipping: unknown,
  cost: ShippingCost | null | undefined
): VerifiedPaymentAmounts | undefined {
  if (!cents(tax) || !cents(shipping) || !cents(receipt.amountCents))
    return undefined;
  let netShipping = 0;
  if (cost != null) {
    if (
      !cents(cost.amount_subtotal) ||
      !cents(cost.amount_total) ||
      !cents(cost.amount_tax) ||
      cost.amount_tax > tax ||
      cost.amount_total < cost.amount_tax
    )
      return undefined;
    netShipping = cost.amount_total - cost.amount_tax;
    if (
      netShipping > cost.amount_subtotal ||
      ![netShipping, cost.amount_subtotal, cost.amount_total].includes(shipping)
    )
      return undefined;
  } else if (shipping !== 0) return undefined;
  if (tax + netShipping > receipt.amountCents) return undefined;
  return {
    reference: receipt.reference,
    currency: receipt.currency,
    amountCents: receipt.amountCents,
    taxCents: tax,
    shippingCents: netShipping,
  };
}

export function stripeCheckoutPurchaseAmounts(
  session: Stripe.Checkout.Session,
  receipt: SubscriptionPaymentReceipt
) {
  const intent = session.payment_intent;
  if (
    session.mode !== 'payment' ||
    session.payment_status !== 'paid' ||
    (typeof intent === 'string' ? intent : intent?.id) !== receipt.reference ||
    session.amount_total !== receipt.amountCents ||
    session.currency !== receipt.currency ||
    (session.automatic_tax?.enabled &&
      session.automatic_tax.status !== 'complete')
  )
    return undefined;
  return amounts(
    receipt,
    session.total_details?.amount_tax,
    session.total_details?.amount_shipping,
    session.shipping_cost
  );
}

/** Call only after original invoice payment, intent and captured charge agree. */
export function stripeInvoicePurchaseAmounts(
  invoice: Stripe.Invoice,
  receipt: SubscriptionPaymentReceipt
) {
  if (
    invoice.id !== receipt.reference ||
    invoice.status !== 'paid' ||
    invoice.currency !== receipt.currency ||
    invoice.amount_paid !== receipt.amountCents ||
    invoice.amount_due !== invoice.total ||
    invoice.total !== receipt.amountCents ||
    invoice.amount_remaining !== 0 ||
    invoice.amount_overpaid !== 0 ||
    invoice.starting_balance !== 0 ||
    invoice.ending_balance !== 0 ||
    invoice.pre_payment_credit_notes_amount !== 0 ||
    invoice.post_payment_credit_notes_amount !== 0 ||
    !cents(invoice.total_excluding_tax) ||
    !Array.isArray(invoice.total_taxes)
  )
    return undefined;
  let tax = 0;
  for (const item of invoice.total_taxes) {
    if (!cents(item?.amount)) return undefined;
    tax += item.amount;
  }
  if (tax !== invoice.total - invoice.total_excluding_tax) return undefined;
  return amounts(receipt, tax, invoice.amount_shipping, invoice.shipping_cost);
}
