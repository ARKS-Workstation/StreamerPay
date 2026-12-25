import {
  PAYMENT_CURRENCY,
  type CheckoutFacts,
  type NewRefund,
  type PaymentFacts,
  type PaymentRef,
  type RefundFacts,
} from '@sp/domain';
import type postgres from 'postgres';

import { openQueueItem } from './founder-queue';
import { queueMessage, type TransactionalQueue } from './messages';
import { followRefunds, refundByItself, refundToSend } from './refunds';
import type { ORDER_STATUSES } from './schema/commerce';

/**
 * What a payment does to its order (plan 6.1 step 6, 6.4, 6.5). A webhook only says that something
 * happened to a payment. This asks Stripe how the payment stands now and brings the order there, so
 * events that come late, twice or in any order all end the same, and so does whatever asks without
 * one: the sweep for orders that nobody told us about.
 *
 * It goes the other way for refunds that we decided on: what Stripe does not have yet, it gets here.
 */

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** What is asked of Stripe here; `stripeClient` in @sp/integrations answers it. */
export interface PaymentSource {
  /** Everything about a payment as it stands now; null when it did not come from our checkout. */
  payment(ref: PaymentRef): Promise<PaymentFacts | null>;
  /** Closes a payment page, so nobody can pay there any more. */
  expireCheckout(id: string): Promise<CheckoutFacts>;
  /** Gives back all that is left of a payment, once for each row of ours. */
  refund(refund: NewRefund): Promise<RefundFacts>;
}

export interface PaymentDeps {
  /** Never held while Stripe is asked. */
  sql: postgres.Sql;
  stripe: PaymentSource;
  /** Takes the emails to the buyer. */
  queue: TransactionalQueue;
  clock?: () => Date;
}

/** The template of the receipt, and its message's key is `receipt:<order_id>`. */
export const RECEIPT_TEMPLATE = 'receipt';

export type PaymentChange =
  /** The money is there: the buyer has the game and a receipt on its way. */
  | 'paid'
  /** Nobody paid before the page closed. */
  | 'expired'
  /** The buyer chose a method that takes days, and the money never came. */
  | 'failed'
  /** Money for a game that the buyer had already paid for with another order (or with this one). */
  | 'paid_twice'
  /** A card network says that the card was probably stolen, so the money goes back (13). */
  | 'warned';

export type PaymentOutcome =
  /** Not a payment from our checkout: one that somebody made by hand at Stripe. */
  | { result: 'not_ours' }
  /** Our checkout made it for an order that we do not have. */
  | { result: 'unknown_order'; orderId: string }
  | {
      result: 'synced';
      orderId: string;
      /** What this did; empty when the order already stood where the payment does. */
      changes: PaymentChange[];
      /** Payment pages that should be closed now and could not be. */
      leftOpen: string[];
      /** Why Stripe did not take a refund that was decided on, which waits for the next try. */
      refundWaits: string | null;
    };

/** The statuses of which a buyer has one order per game (`orders_one_open_per_buyer_and_game`). */
const OPEN: ReadonlySet<OrderStatus> = new Set([
  'created',
  'paid',
  'partially_refunded',
  'disputed',
]);

interface OrderRow {
  id: string;
  status: OrderStatus;
  checkoutId: string | null;
  paymentIntentId: string | null;
  paidAt: Date | null;
  duplicateOf: string | null;
  syncSeq: number;
}

/** An order and how often Stripe's news had been applied to it when it was read. */
interface Known {
  id: string;
  syncSeq: number;
}

/** How often the news may have moved on under us before the job is left to try again later. */
const TRIES = 6;

/**
 * Brings the order of a payment to where the payment stands. Safe to run at any time, any number of
 * times and at once. It throws when Stripe gives no answer, or one that cannot be; then nothing has
 * changed, and the caller tries again later.
 */
export async function syncPayment(
  deps: PaymentDeps,
  ref: PaymentRef,
  requestId: string,
): Promise<PaymentOutcome> {
  return (await syncWithFacts(deps, ref, requestId)).outcome;
}

/**
 * `syncPayment`, with what Stripe said of the payment: its settlement needs the card fee. The two
 * stay apart because an outcome goes into the log, and Stripe's facts never do.
 */
export async function syncWithFacts(
  deps: PaymentDeps,
  ref: PaymentRef,
  requestId: string,
): Promise<{ outcome: PaymentOutcome; facts: PaymentFacts | null }> {
  const { sql, stripe } = deps;
  const changes: PaymentChange[] = [];
  const leftOpen: string[] = [];
  let known = await orderOf(sql, ref);
  for (let attempt = 0; attempt < TRIES; attempt += 1) {
    // Asked only once `known` has been read, so that what comes back is newer than everything that
    // was applied up to `known.syncSeq`. `apply` sees whether something was applied since.
    const facts = await stripe.payment(ref);
    const orderId = facts?.checkout.orderId;
    if (!facts || !orderId) return { outcome: { result: 'not_ours' }, facts };
    if (known?.id !== orderId) {
      known = await orderById(sql, orderId);
      if (!known) return { outcome: { result: 'unknown_order', orderId }, facts };
      continue;
    }
    const applied = await apply(deps, known, facts, requestId);
    if (applied) {
      changes.push(...applied.changes);
      leftOpen.push(...(await closePages(stripe, applied.pages)));
      const refundWaits = applied.refund && (await sendRefund(deps, applied.refund));
      if (!applied.refund || refundWaits !== null) {
        return { outcome: { result: 'synced', orderId, changes, leftOpen, refundWaits }, facts };
      }
      // Stripe has it. What became of it is in the next answer.
    }
    known = await orderById(sql, orderId);
    if (!known) return { outcome: { result: 'unknown_order', orderId }, facts };
  }
  throw new Error('an order kept changing while its payment was looked at');
}

/** The order that has this payment's ID, if one has it yet. */
async function orderOf(sql: postgres.Sql, ref: PaymentRef): Promise<Known | null> {
  const [order] =
    'checkoutId' in ref
      ? await sql<Known[]>`
          SELECT id, sync_seq AS "syncSeq" FROM orders
          WHERE stripe_checkout_session_id = ${ref.checkoutId}
        `
      : 'paymentIntentId' in ref
        ? await sql<Known[]>`
            SELECT id, sync_seq AS "syncSeq" FROM orders
            WHERE stripe_payment_intent_id = ${ref.paymentIntentId}
          `
        : await sql<Known[]>`
            SELECT id, sync_seq AS "syncSeq" FROM orders WHERE stripe_charge_id = ${ref.chargeId}
          `;
  return order ?? null;
}

async function orderById(sql: postgres.Sql, id: string): Promise<Known | null> {
  const [order] = await sql<Known[]>`
    SELECT id, sync_seq AS "syncSeq" FROM orders WHERE id = ${id}
  `;
  return order ?? null;
}

interface Applied {
  changes: PaymentChange[];
  /** Payment pages that nobody should pay on any more. */
  pages: string[];
  /** A refund that Stripe should have now. */
  refund: NewRefund | null;
}

/**
 * Applies the news in one transaction. Null when others were applied since `known` was read, or a
 * new order got in between: what we hold may be out of date then, and Stripe is asked again.
 */
async function apply(
  { sql, queue, clock = () => new Date() }: PaymentDeps,
  known: Known,
  facts: PaymentFacts,
  requestId: string,
): Promise<Applied | null> {
  try {
    return await sql.begin(async (tx) => {
      // Every order of this buyer for this game, always in the same order: two payments of theirs at
      // one moment are looked at one after the other, and the second sees what became of the first.
      const orders = await tx<OrderRow[]>`
        SELECT o.id, o.status, o.stripe_checkout_session_id AS "checkoutId",
               o.stripe_payment_intent_id AS "paymentIntentId", o.paid_at AS "paidAt",
               o.duplicate_of AS "duplicateOf", o.sync_seq AS "syncSeq"
        FROM orders o JOIN orders mine ON mine.id = ${known.id}
        WHERE o.buyer_user_id = mine.buyer_user_id AND o.game_id = mine.game_id
        ORDER BY o.id FOR NO KEY UPDATE OF o
      `;
      const order = orders.find(({ id }) => id === known.id);
      if (!order || order.syncSeq !== known.syncSeq) return null;
      await tx`UPDATE orders SET sync_seq = sync_seq + 1 WHERE id = ${order.id}`;
      const others = orders.filter(({ id }) => id !== order.id);
      return applyFacts({ tx, queue, requestId, now: clock() }, order, others, facts);
    });
  } catch (error) {
    if (isSecondOpenOrder(error)) return null;
    throw error;
  }
}

/** Another order of this buyer for this game was opened, or paid, while ours was being confirmed. */
const isSecondOpenOrder = (error: unknown): boolean => {
  const { code, constraint_name: constraint } = error as postgres.PostgresError;
  return code === '23505' && constraint === 'orders_one_open_per_buyer_and_game';
};

interface Applying {
  tx: postgres.TransactionSql;
  queue: TransactionalQueue;
  requestId: string;
  now: Date;
}

async function applyFacts(
  applying: Applying,
  order: OrderRow,
  others: OrderRow[],
  facts: PaymentFacts,
): Promise<Applied> {
  const { tx } = applying;
  const { checkout } = facts;
  const nothing: Applied = { changes: [], pages: [], refund: null };

  if (checkout.paymentStatus === 'paid') {
    const { changes, pages } = await arrive(applying, order, others, facts);
    const after = await goBack(applying, order, facts);
    return { changes: [...changes, ...after.changes], pages, refund: after.refund };
  }

  // Nobody paid on this page. That ends the order only while it is the order's own page: an earlier
  // one was closed by us, to make way for the page the buyer is on now.
  if (order.status !== 'created' || order.checkoutId !== checkout.id) return nothing;
  const status = checkout.status === 'expired' ? 'expired' : facts.failed ? 'failed' : null;
  if (!status) return nothing;
  await tx`UPDATE orders SET status = ${status} WHERE id = ${order.id}`;
  return { ...nothing, changes: [status] };
}

type Arrived = Omit<Applied, 'refund'>;

/** The money of a payment is there. An order has one payment: another one is money too much. */
async function arrive(
  applying: Applying,
  order: OrderRow,
  others: OrderRow[],
  facts: PaymentFacts,
): Promise<Arrived> {
  if (order.paidAt || order.duplicateOf) {
    return order.paymentIntentId === facts.checkout.paymentIntentId
      ? { changes: [], pages: [] }
      : paidTwice(applying, order, order.duplicateOf ?? order.id, facts);
  }
  const open = others.find(({ status }) => OPEN.has(status));
  if (open && open.status !== 'created') return paidTwice(applying, order, open.id, facts);
  return confirm(applying, order, open ?? null, facts);
}

/**
 * What became of the money since it arrived: refunds, and a card network's word that the card was
 * probably stolen. Then it goes back at once, before the bank asks for it with a fee (plan 13).
 */
async function goBack(
  { tx, now }: Applying,
  order: OrderRow,
  facts: PaymentFacts,
): Promise<Pick<Applied, 'changes' | 'refund'>> {
  const { paymentIntentId } = received(facts);
  // An order that had no payment until now has this one.
  const own = (order.paymentIntentId ?? paymentIntentId) === paymentIntentId;
  const payment = { orderId: order.id, secondPaymentId: own ? null : paymentIntentId };
  const left = await followRefunds(tx, payment, facts, now);

  const changes: PaymentChange[] = [];
  const [warned] = facts.warnings.map(({ createdAt }) => createdAt).sort((a, b) => +a - +b);
  if (warned && own) {
    await tx`
      UPDATE orders SET fraud_warned_at = ${warned} WHERE id = ${order.id} AND fraud_warned_at IS NULL
    `;
  }
  if (facts.warnings.some(({ actionable }) => actionable)) {
    const decided = await refundByItself(tx, payment, { reason: 'fraud_warning', left, now });
    if (decided) changes.push('warned');
  }
  return { changes, refund: await refundToSend(tx, payment, paymentIntentId) };
}

/** What Stripe says about money that arrived, checked for everything an order needs to keep. */
function received(facts: PaymentFacts) {
  const { checkout, charge } = facts;
  const { paymentIntentId, totalCents, taxCents } = checkout;
  if (!paymentIntentId || !charge || totalCents === null || taxCents === null) {
    throw new Error(`Stripe calls ${checkout.id} paid and does not say what with`);
  }
  if (checkout.currency !== PAYMENT_CURRENCY) {
    throw new Error(`${checkout.id} was paid in another currency than our prices are in`);
  }
  return {
    paymentIntentId,
    paidAt: charge.createdAt,
    columns: {
      stripe_checkout_session_id: checkout.id,
      stripe_payment_intent_id: paymentIntentId,
      stripe_charge_id: charge.id,
      total_cents: totalCents.toString(),
      tax_cents: taxCents.toString(),
      tax_country: checkout.taxCountry,
      tax_state: checkout.taxState,
      card_fingerprint: charge.cardFingerprint,
      radar_risk_level: charge.riskLevel,
    },
  };
}

/**
 * The money is there. In one transaction the order is paid, the buyer has the game and their receipt
 * is queued (6.5). What the sale pays to whom comes after, and never holds this up.
 */
async function confirm(
  { tx, queue, requestId }: Applying,
  order: OrderRow,
  /** Another order the same buyer has open for this game, which nobody paid for. */
  open: OrderRow | null,
  facts: PaymentFacts,
): Promise<Arrived> {
  const { paidAt, columns } = received(facts);
  if (open) await tx`UPDATE orders SET status = 'expired' WHERE id = ${open.id}`;
  const [buyer] = await tx<{ email: string | null }[]>`
    UPDATE orders o SET ${tx(columns)}, status = 'paid', paid_at = ${paidAt}
    FROM users u
    WHERE o.id = ${order.id} AND u.id = o.buyer_user_id
    RETURNING u.email
  `;
  await tx`
    INSERT INTO entitlements (user_id, game_id, kind, order_id)
    SELECT buyer_user_id, game_id, 'purchase', id FROM orders WHERE id = ${order.id}
  `;
  // Whoever deleted their account in between gets it too: their address stays until this is settled.
  if (buyer?.email) {
    await queueMessage(tx, queue, {
      kind: 'receipt',
      recipient: buyer.email,
      templateId: RECEIPT_TEMPLATE,
      idempotencyKey: `receipt:${order.id}`,
      orderId: order.id,
      requestId,
    });
  }
  return {
    changes: ['paid'],
    // The buyer is done: no other page of theirs for this game may take money.
    pages: [order.checkoutId, open?.checkoutId ?? null].filter(
      (page): page is string => page !== null && page !== facts.checkout.id,
    ),
  };
}

/**
 * The buyer had paid for this game already, with another order or on another page of this one. The
 * payment gives no licence and is no sale, and the money goes back (6.4, Refund Policy 13.1).
 *
 * M2.8 refunds it by itself, with `refundByItself` where a stolen card is (`goBack`). Until then a
 * founder does, from the queue.
 */
async function paidTwice(
  { tx, now }: Applying,
  order: OrderRow,
  /** The order whose payment stands. */
  standingId: string,
  facts: PaymentFacts,
): Promise<Arrived> {
  const { paidAt, paymentIntentId, columns } = received(facts);
  // An order keeps the first payment it got, whether that one stands or not.
  if (!order.paidAt && !order.duplicateOf) {
    await tx`UPDATE orders SET ${tx(columns)}, duplicate_of = ${standingId} WHERE id = ${order.id}`;
  }
  const { opened } = await openQueueItem(tx, {
    kind: 'reconciliation',
    subject: `stripe:${paymentIntentId}`,
    evidence: {
      side: 'stripe',
      summary: 'A buyer paid twice for the same game. Refund this payment in full at Stripe.',
      facts: [
        { label: 'Payment to refund', value: { code: paymentIntentId } },
        { label: 'Amount', value: { cents: Number(columns.total_cents) } },
        { label: 'Paid', value: { at: paidAt.toISOString() } },
        { label: 'Its order', value: { code: order.id } },
        { label: 'The order that stands', value: { code: standingId } },
      ],
    },
    now,
  });
  return { changes: opened ? ['paid_twice'] : [], pages: [] };
}

/** Closes the pages, and says which could not be. A second payment there would go back (6.4). */
async function closePages(stripe: PaymentSource, pages: string[]): Promise<string[]> {
  const left: string[] = [];
  for (const page of pages) {
    try {
      await stripe.expireCheckout(page);
    } catch {
      left.push(page);
    }
  }
  return left;
}

/**
 * Asks Stripe for a refund, and says why if it did not take it. The row waits then: the next look at
 * the payment tries again, and by then may know that the money is gone already.
 */
async function sendRefund({ sql, stripe }: PaymentDeps, refund: NewRefund): Promise<string | null> {
  let made: RefundFacts;
  try {
    made = await stripe.refund(refund);
  } catch (error) {
    return error instanceof Error ? error.message : 'no reason given';
  }
  await sql`
    UPDATE refunds SET stripe_refund_id = ${made.id}
    WHERE id = ${refund.refundId} AND stripe_refund_id IS NULL
  `;
  return null;
}

/** After this an order without a payment page is given up. */
const ABANDONED_AFTER_HOURS = 24;

/**
 * The payment pages of the orders that are older than `before` and still wait for their money. What
 * has been looked at least comes first: a payment that takes days must not keep others waiting.
 */
export async function unpaidPages(
  sql: postgres.Sql,
  before: Date,
  limit: number,
): Promise<{ orderId: string; checkoutId: string }[]> {
  return sql<{ orderId: string; checkoutId: string }[]>`
    SELECT id AS "orderId", stripe_checkout_session_id AS "checkoutId" FROM orders
    WHERE status = 'created' AND created_at < ${before} AND stripe_checkout_session_id IS NOT NULL
    ORDER BY sync_seq, created_at LIMIT ${limit}
  `;
}

/**
 * The payment pages of the orders that were paid before `before` and have no N: Stripe has not said
 * the card fee yet, or whoever was to settle them stopped half way. The longest paid comes first.
 */
export async function unsettledPages(
  sql: postgres.Sql,
  before: Date,
  limit: number,
): Promise<{ orderId: string; checkoutId: string }[]> {
  return sql<{ orderId: string; checkoutId: string }[]>`
    SELECT id AS "orderId", stripe_checkout_session_id AS "checkoutId" FROM orders
    WHERE paid_at < ${before} AND n_cents IS NULL AND stripe_checkout_session_id IS NOT NULL
    ORDER BY paid_at LIMIT ${limit}
  `;
}

/** The page a paid order was paid on, as long as it has no N; null once it is settled. */
export async function unsettledPage(sql: postgres.Sql, orderId: string): Promise<string | null> {
  const [order] = await sql<{ checkoutId: string | null }[]>`
    SELECT stripe_checkout_session_id AS "checkoutId" FROM orders
    WHERE id = ${orderId} AND paid_at IS NOT NULL AND n_cents IS NULL
  `;
  return order?.checkoutId ?? null;
}

/**
 * Ends the orders that nobody can pay for any more: those that never got a payment page, because
 * something broke between the two and the buyer did not come back within a day, and those on one of
 * `unknownPages`, which Stripe does not know. How many there were.
 */
export async function expireAbandonedOrders(
  sql: postgres.Sql,
  now: Date,
  unknownPages: readonly string[] = [],
): Promise<number> {
  const before = new Date(now.getTime() - ABANDONED_AFTER_HOURS * 3_600_000);
  const expired = await sql`
    UPDATE orders SET status = 'expired'
    WHERE status = 'created' AND created_at < ${before}
      AND (stripe_checkout_session_id IS NULL
           OR stripe_checkout_session_id = ANY (${[...unknownPages]}::text[]))
  `;
  return expired.count;
}
