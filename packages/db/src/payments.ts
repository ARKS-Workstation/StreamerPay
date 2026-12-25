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
import { followDisputes } from './disputes';
import { followOrder, OPEN, type FollowedOrder, type OrderStatus } from './order-state';
import { RECEIPT_TEMPLATE } from './receipts';
import {
  followRefunds,
  readRefund,
  refundByItself,
  refundToSend,
  type FollowedRefunds,
  type PaymentOfOrder,
} from './refunds';
import { recordSecondPayment } from './second-payments';

/**
 * What a payment does to its order (plan 6.1 step 6, 6.4, 6.5). A webhook only says that something
 * happened to a payment. This asks Stripe how the payment stands now and brings the order there, so
 * events that come late, twice or in any order all end the same, and so does whatever asks without
 * one: the sweep for orders that nobody told us about.
 *
 * It goes the other way for refunds that we decided on: what Stripe does not have yet, it gets here.
 */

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

/** The template that confirms a refund. Its message's key is `refund:<our ID of the refund>`. */
export const REFUND_TEMPLATE = 'refund';
/** The template for one that the bank sent back; the key is `refund_failed:<our ID of the refund>`. */
export const REFUND_FAILED_TEMPLATE = 'refund-failed';

export type PaymentChange =
  /** The money is there: the buyer has the game and a receipt on its way. */
  | 'paid'
  /** Nobody paid before the page closed. */
  | 'expired'
  /** The buyer chose a method that takes days, and the money never came. */
  | 'failed'
  /** Money for a game that the buyer had already paid for with another order (or with this one). */
  | 'paid_twice'
  /** The same, but this payment was made first: it stands, and the one that stood goes back. */
  | 'took_over'
  /** A card network says that the card was probably stolen, so the money goes back (13). */
  | 'warned'
  /** The bank could not accept a refund, and the money is with us again. */
  | 'refund_failed'
  /** What the buyer has of the order changed with where the money is. */
  | NonNullable<FollowedOrder['change']>;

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

interface OrderRow {
  id: string;
  status: OrderStatus;
  checkoutId: string | null;
  paymentIntentId: string | null;
  paidAt: Date | null;
  /** All of its money goes back, so it stands in nobody's way (`orders.given_back_at`). */
  gaveWay: boolean;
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
               o.given_back_at IS NOT NULL AS "gaveWay", o.duplicate_of AS "duplicateOf",
               o.sync_seq AS "syncSeq"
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
  if (checkout.paymentStatus === 'paid') return applyPaid(applying, order, others, facts);

  // Nobody paid on this page. That ends the order only while it is the order's own page: an earlier
  // one was closed by us, to make way for the page the buyer is on now.
  if (order.status !== 'created' || order.checkoutId !== checkout.id) return nothing;
  const status = checkout.status === 'expired' ? 'expired' : facts.failed ? 'failed' : null;
  if (!status) return nothing;
  await tx`UPDATE orders SET status = ${status} WHERE id = ${order.id}`;
  return { ...nothing, changes: [status] };
}

/** The money was there. It may have gone back since, and all of that is news in one transaction. */
async function applyPaid(
  applying: Applying,
  order: OrderRow,
  others: OrderRow[],
  facts: PaymentFacts,
): Promise<Applied> {
  const { tx, now } = applying;
  const arrived = await arrive(applying, order, others, facts);
  const { changes, pages, sale, tooLate = false } = arrived;
  const { paymentIntentId } = received(facts);
  const payment = { orderId: order.id, secondPaymentId: sale ? null : paymentIntentId };
  const back = await goBack(applying, payment, facts, tooLate);
  changes.push(...back.changes);
  const { hasGame, change, pages: closing } = await followOrder(tx, order.id, now);
  if (change) changes.push(change);
  pages.push(...closing);

  const mails = back.arrived.map((id) => ({ templateId: REFUND_TEMPLATE, key: `refund:${id}` }));
  for (const failed of back.failed) {
    if (await tellSentBack(applying, failed)) {
      mails.push({ templateId: REFUND_FAILED_TEMPLATE, key: `refund_failed:${failed.id}` });
    }
  }
  // Whoever had their money back before we heard of the payment has no receipt until the game is theirs.
  if (hasGame && (changes.includes('paid') || change === 'restored')) {
    mails.unshift({ templateId: RECEIPT_TEMPLATE, key: `receipt:${order.id}` });
  }
  await mailBuyer(applying, order.id, mails);
  if (changes.length > 0 || back.changed) {
    // The ledger does not know yet: `settleOrder` comes next, or the sweep if it does not.
    await tx`
      UPDATE orders SET unsettled_since = coalesce(unsettled_since, ${now}) WHERE id = ${order.id}
    `;
  }
  const refund = await refundToSend(tx, payment, paymentIntentId);
  return { changes, pages, refund: refund ?? arrived.laterGoesBack ?? null };
}

interface Arrived extends Omit<Applied, 'refund'> {
  /** Whether this is the payment that the order's sale is of, and no second one. */
  sale: boolean;
  /** The buyer had deleted their account by now, so there is nobody to have the game. */
  tooLate?: boolean;
  /** The refund of a payment that stood until now, and was made after this one. */
  laterGoesBack?: NewRefund | null;
}

/** The money of a payment is there. An order has one payment: another one is money too much. */
async function arrive(
  applying: Applying,
  order: OrderRow,
  others: OrderRow[],
  facts: PaymentFacts,
): Promise<Arrived> {
  if (order.paidAt && order.paymentIntentId === facts.checkout.paymentIntentId) {
    return { changes: [], pages: [], sale: true };
  }
  if (order.paidAt || order.duplicateOf) {
    return paidTwice(applying, order, order.duplicateOf ?? order.id, facts);
  }
  const open = others.find(({ status, gaveWay }) => OPEN.has(status) && !gaveWay);
  if (!open || open.status === 'created') return confirm(applying, order, open ?? null, facts);
  return (await makesWay(applying.tx, open, facts))
    ? takeOver(applying, order, open, facts)
    : paidTwice(applying, order, open.id, facts);
}

/**
 * Whether the payment that stands was made after this one, of which we only hear now. The one that was
 * made first is the buyer's (Buyer Terms 7.10, Refund Policy 13.1), as long as nothing has come of
 * either but the game itself: a refund, a dispute, a founder's stop or a sale that has cleared is about
 * the order that it happened to. A free copy is no payment, and theirs to keep.
 */
async function makesWay(
  tx: postgres.TransactionSql,
  later: OrderRow,
  facts: PaymentFacts,
): Promise<boolean> {
  if (!later.paidAt || later.paidAt <= received(facts).paidAt) return false;
  if (facts.refunds.length + facts.disputes.length + facts.warnings.length > 0) return false;
  const [untouched] = await tx`
    SELECT FROM orders o JOIN entitlements e ON e.order_id = o.id
    WHERE o.id = ${later.id} AND o.status = 'paid' AND o.total_cents > 0
      AND o.cleared_at IS NULL AND o.fraud_warned_at IS NULL
      AND e.status = 'active' AND e.stopped IS NULL
      AND NOT EXISTS (SELECT FROM refunds WHERE order_id = o.id AND second_payment_id IS NULL)
      AND NOT EXISTS (SELECT FROM disputes WHERE order_id = o.id AND second_payment_id IS NULL)
  `;
  return untouched !== undefined;
}

/**
 * This payment was made first, so its order is the buyer's. The licence changes over to it, with the
 * devices and the playtime that it has by now, and the later payment goes back by itself, as a refund
 * of its own order: that one was a sale until now, and the ledger takes it back like any other.
 */
async function takeOver(
  { tx, now }: Applying,
  order: OrderRow,
  later: OrderRow,
  facts: PaymentFacts,
): Promise<Arrived> {
  const { paidAt, columns } = received(facts);
  const [paid] = await tx<{ cents: string; taxCents: string }[]>`
    UPDATE orders SET given_back_at = ${now}, unsettled_since = coalesce(unsettled_since, ${now}),
      -- Whoever holds older news of that payment asks Stripe once more.
      sync_seq = sync_seq + 1
    WHERE id = ${later.id} RETURNING total_cents AS cents, tax_cents AS "taxCents"
  `;
  const payment = { orderId: later.id, secondPaymentId: null };
  const left = { leftCents: BigInt(paid?.cents ?? 0), leftTaxCents: BigInt(paid?.taxCents ?? 0) };
  await refundByItself(tx, payment, { reason: 'paid_twice', left, now });
  await tx`
    UPDATE orders SET ${tx(columns)}, status = 'paid', paid_at = ${paidAt} WHERE id = ${order.id}
  `;
  await tx`UPDATE entitlements SET order_id = ${order.id} WHERE order_id = ${later.id}`;
  return {
    changes: ['paid', 'took_over'],
    sale: true,
    pages: [order.checkoutId].filter(
      (page): page is string => page !== null && page !== facts.checkout.id,
    ),
    laterGoesBack: await refundToSend(tx, payment, later.paymentIntentId ?? ''),
  };
}

/**
 * What became of the money since it arrived: refunds, disputes, and a card network's word that the
 * card was probably stolen. Then it goes back at once, before the bank asks for it with a fee (13).
 * So does what came `tooLate` for somebody who has deleted their account (Buyer Terms 21.2).
 */
async function goBack(
  { tx, now }: Applying,
  payment: PaymentOfOrder,
  facts: PaymentFacts,
  tooLate: boolean,
): Promise<Pick<FollowedRefunds, 'changed' | 'arrived' | 'failed'> & Pick<Applied, 'changes'>> {
  const { arrived, failed, ...left } = await followRefunds(tx, payment, facts, now);
  const changed = (await followDisputes(tx, payment, facts.disputes, now)) || left.changed;

  const changes: PaymentChange[] = [];
  const [warned] = facts.warnings.map(({ createdAt }) => createdAt).sort((a, b) => +a - +b);
  if (warned && payment.secondPaymentId === null) {
    await tx`
      UPDATE orders SET fraud_warned_at = ${warned}
      WHERE id = ${payment.orderId} AND fraud_warned_at IS NULL
    `;
  }
  if (facts.warnings.some(({ actionable }) => actionable)) {
    const decided = await refundByItself(tx, payment, { reason: 'fraud_warning', left, now });
    if (decided) changes.push('warned');
  }
  // The game was paid for already, so all of this payment goes back, once.
  const tooMuch =
    payment.secondPaymentId !== null &&
    (await refundByItself(tx, payment, { reason: 'paid_twice', left, now }));
  if (tooLate) await refundByItself(tx, payment, { reason: 'account_deleted', left, now });
  // One that failed matters while its money is still with us, and does not go back some other way.
  const stuck = left.leftCents > 0n && changes.length === 0 && !tooMuch ? failed : [];
  if (stuck.length > 0) changes.push('refund_failed');
  return { changes, changed, arrived, failed: stuck };
}

/**
 * A refund came back to us (Refund Policy 9.6). A founder agrees with the buyer on another way, and the
 * buyer is asked for one by email. Nobody is written to when a card network had called the card stolen:
 * whoever paid with it may not be its owner. Says whether to write.
 */
async function tellSentBack(
  { tx, now }: Applying,
  { id: refundId, why, at }: FollowedRefunds['failed'][number],
): Promise<boolean> {
  const refund = await readRefund(tx, refundId);
  if (!refund) throw new Error(`no refund ${refundId}`);
  const { orderId, game, cause } = refund;
  await openQueueItem(tx, {
    kind: 'failed_refund',
    subject: `refund:${refundId}`,
    evidence: {
      ...{ order_id: orderId, game, cause, why, failed_at: at.toISOString() },
      ...{ amount_cents: Number(refund.amountCents), total_cents: Number(refund.totalCents) },
    },
    now,
  });
  return cause !== 'fraud_warning';
}

/** Queues emails to the buyer of an order, each once, for as long as we have their address. */
async function mailBuyer(
  { tx, queue, requestId }: Applying,
  orderId: string,
  mails: { templateId: string; key: string }[],
): Promise<void> {
  if (mails.length === 0) return;
  // Whoever deleted their account in between gets them too: their address stays until all is settled.
  const [buyer] = await tx<{ email: string | null; had: string[] }[]>`
    SELECT u.email, ARRAY (
      SELECT m.idempotency_key FROM messages m
      WHERE m.idempotency_key = ANY (${mails.map(({ key }) => key)}::text[])
    ) AS had
    FROM orders o JOIN users u ON u.id = o.buyer_user_id WHERE o.id = ${orderId}
  `;
  if (!buyer?.email) return;
  for (const { templateId, key } of mails) {
    // They may have another address by now than when they got it.
    if (buyer.had.includes(key)) continue;
    await queueMessage(tx, queue, {
      ...{ kind: 'receipt', recipient: buyer.email, templateId },
      ...{ idempotencyKey: key, orderId, requestId },
    });
  }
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
    chargeId: charge.id,
    paidAt: charge.createdAt,
    totalCents,
    taxCents,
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
 *
 * Whoever deleted their account on the way from the payment page gets no game with it, since nobody
 * could ever open that library, and their money goes back (`goBack`). Deleting an account holds its
 * orders, as this does: it comes first and is seen here, or finds the game and ends it.
 */
async function confirm(
  { tx, now }: Applying,
  order: OrderRow,
  /** Another order the same buyer has open for this game, which nobody paid for. */
  open: OrderRow | null,
  facts: PaymentFacts,
): Promise<Arrived> {
  const { paidAt, columns } = received(facts);
  if (open) await tx`UPDATE orders SET status = 'expired' WHERE id = ${open.id}`;
  await tx`
    UPDATE orders SET ${tx(columns)}, status = 'paid', paid_at = ${paidAt} WHERE id = ${order.id}
  `;
  const [buyer] = await tx<{ gone: boolean }[]>`
    SELECT u.deleted_at IS NOT NULL AS gone FROM users u JOIN orders o ON o.buyer_user_id = u.id
    WHERE o.id = ${order.id}
  `;
  const tooLate = buyer?.gone ?? false;
  await tx`
    INSERT INTO entitlements (user_id, game_id, kind, order_id, status, revoked_at)
    SELECT buyer_user_id, game_id, 'purchase', id, ${tooLate ? 'revoked' : 'active'},
      CASE WHEN ${tooLate} THEN GREATEST(${now}, now()) END
    FROM orders WHERE id = ${order.id}
  `;
  return {
    changes: ['paid'],
    sale: true,
    tooLate,
    // The buyer is done: no other page of theirs for this game may take money.
    pages: [order.checkoutId, open?.checkoutId ?? null].filter(
      (page): page is string => page !== null && page !== facts.checkout.id,
    ),
  };
}

/**
 * The buyer had paid for this game already, with another order or on another page of this one. The
 * payment gives no licence and is no sale, and the money goes back by itself (6.4, AT-12, Refund
 * Policy 13.1): `goBack` decides that, for every payment with a `secondPaymentId`.
 */
async function paidTwice(
  { tx }: Applying,
  order: OrderRow,
  /** The order whose payment stands. */
  standingId: string,
  facts: PaymentFacts,
): Promise<Arrived> {
  const { columns, ...payment } = received(facts);
  // An order keeps the first payment it got, whether that one stands or not.
  if (!order.paidAt && !order.duplicateOf) {
    await tx`UPDATE orders SET ${tx(columns)}, duplicate_of = ${standingId} WHERE id = ${order.id}`;
  }
  const first = await recordSecondPayment(tx, { orderId: order.id, ...payment });
  return { changes: first ? ['paid_twice'] : [], pages: [], sale: false };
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

/** What Stripe answers while it is busy with the very same request, or with too many. */
const BUSY: readonly unknown[] = [409, 429];

/**
 * Asks Stripe for a refund, and says why if it did not take it. The row waits then: the next look at
 * the payment tries again, and by then may know that the money is gone already.
 *
 * Stripe repeats its answer to the same request for a day. So once it has said no, the next try is a
 * request of its own. That gives nothing back twice: each comes after a look at what went back, and is
 * for all that is left. Without an answer it stays the same request, since the first may have been done.
 */
async function sendRefund({ sql, stripe }: PaymentDeps, refund: NewRefund): Promise<string | null> {
  let made: RefundFacts;
  try {
    made = await stripe.refund(refund);
  } catch (error) {
    const { status } = error as { status?: unknown };
    if (typeof status === 'number' && !BUSY.includes(status)) {
      await sql`
        UPDATE refunds SET tries = tries + 1
        WHERE id = ${refund.refundId} AND tries = ${refund.tries} AND stripe_refund_id IS NULL
      `;
    }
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
 * The payment pages that are still open for somebody who has deleted their account (Buyer Terms 21.2).
 * The order waits for what Stripe says when the page is closed, since it may be paid by then.
 */
export async function pagesOfDeleted(
  sql: postgres.Sql,
  limit: number,
): Promise<{ orderId: string; checkoutId: string }[]> {
  return sql<{ orderId: string; checkoutId: string }[]>`
    SELECT o.id AS "orderId", o.stripe_checkout_session_id AS "checkoutId"
    FROM orders o JOIN users u ON u.id = o.buyer_user_id
    WHERE o.status = 'created' AND u.deleted_at IS NOT NULL
      AND o.stripe_checkout_session_id IS NOT NULL
    ORDER BY o.sync_seq, o.created_at LIMIT ${limit}
  `;
}

/**
 * The payments of the orders of which the ledger has lacked something since before `before`: Stripe
 * has not said a card fee yet, or whoever was to settle the order stopped half way. The order that has
 * waited longest comes first, with each of its payments.
 */
export async function unsettledPayments(
  sql: postgres.Sql,
  before: Date,
  limit: number,
): Promise<{ orderId: string; paymentIntentId: string }[]> {
  return sql<{ orderId: string; paymentIntentId: string }[]>`
    SELECT o.id AS "orderId", p.id AS "paymentIntentId"
    FROM orders o CROSS JOIN LATERAL (
      SELECT o.stripe_payment_intent_id AS id, o.paid_at AS at WHERE o.paid_at IS NOT NULL
      UNION ALL
      SELECT s.payment_intent_id, s.paid_at FROM second_payments s WHERE s.order_id = o.id
    ) p
    WHERE o.unsettled_since < ${before}
    ORDER BY o.unsettled_since, o.id, p.at LIMIT ${limit}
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
