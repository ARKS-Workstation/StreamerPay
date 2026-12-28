import {
  allOfPayment,
  isUuid,
  takenCents,
  type NewRefund,
  type PaymentFacts,
  type RefundFacts,
} from '@sp/domain';
import { rhu } from '@sp/ledger';
import type postgres from 'postgres';

import { DecisionRefused } from './decision-refused';
import type { EvidenceSection } from './queue-kinds';

/**
 * Money that goes back to a buyer (plan 5.5, 6.4, 6.6, 13). A row in `refunds` says what was decided.
 * `syncPayment` carries it to Stripe and brings Stripe's answer back, so whoever decides on a refund
 * writes the row and nothing else. What the buyer keeps and what the ledger says follow from the rows.
 *
 * - `requested`: waits for a founder, or for more from the buyer.
 * - `pending`: decided. Stripe has it once `stripe_refund_id` is there.
 * - `succeeded`, `failed`, `canceled`: what became of it there. One that never went to Stripe ends as
 *   `canceled` too, when the money had gone some other way or the bank had it (`called_off`).
 * - `declined`: a founder said no.
 */

/** Why we give a payment back without being asked. */
export type AutomaticRefund =
  /** A card network says that the card was probably stolen (13, Refund Policy 13.3). */
  | 'fraud_warning'
  /** The buyer had paid for that game already (6.4, Refund Policy 13.1). */
  | 'paid_twice'
  /** They had deleted their account by the time we heard of it, so there is nobody to have the game. */
  | 'account_deleted';

/** A payment, by the order that it was made for. */
export interface PaymentOfOrder {
  orderId: string;
  /** Null for the one that the order's sale is of; for any other, which row of `second_payments`. */
  secondPaymentId: string | null;
}

/** What can still go back of a payment, and the sales tax in it. None once the bank has the money. */
export interface LeftOfPayment {
  leftCents: bigint;
  leftTaxCents: bigint;
}

export interface FollowedRefunds extends LeftOfPayment {
  /** Whether a row is not what it was. */
  changed: boolean;
  /**
   * Our IDs of the refunds that the buyer has got since the last time, and of all that a founder paid
   * some other way.
   */
  arrived: string[];
  /**
   * Those that the bank could not accept, and why, in Stripe's word: each whose money is with us now
   * and that no founder has heard of, whenever it came back.
   */
  failed: { id: string; why: string | null; at: Date }[];
}

/** How a refund ends at Stripe. Until then it is on its way, whatever Stripe calls that. */
const ENDS = ['succeeded', 'failed', 'canceled'] as const;
const statusOf = ({ status }: RefundFacts) => ENDS.find((end) => end === status) ?? 'pending';

/**
 * Brings our rows about the refunds of a payment to where Stripe says those are, in the caller's
 * transaction, which holds the order. One that nobody here asked for gets a row as well.
 *
 * Stripe does not say how much of a refund is sales tax. It is the same part of the tax as of the
 * total, counted over all that went back so far, so all of the tax is back with the last cent (5.5).
 */
export async function followRefunds(
  tx: postgres.TransactionSql,
  payment: PaymentOfOrder,
  { checkout, refunds, disputes }: PaymentFacts,
  now: Date,
): Promise<FollowedRefunds> {
  const { orderId, secondPaymentId } = payment;
  const { totalCents, taxCents } = checkout;
  if (!totalCents || taxCents === null) {
    throw new Error(`Stripe calls ${checkout.id} paid and does not say how much`);
  }
  const taxIn = (backCents: bigint) => rhu(backCents * taxCents, totalCents);

  let changed = false;
  const arrived: string[] = [];
  let back = 0n;
  const inOrder = [...refunds].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1),
  );
  for (const refund of inOrder) {
    const status = statusOf(refund);
    const stands = {
      stripe_refund_id: refund.id,
      status,
      amount_cents: refund.amountCents.toString(),
      tax_cents: (taxIn(back + refund.amountCents) - taxIn(back)).toString(),
    };
    if (status === 'pending' || status === 'succeeded') back += refund.amountCents;

    const asked = refund.refundId !== null && isUuid(refund.refundId) ? refund.refundId : null;
    const [row] = await tx<{ id: string; status: string }[]>`
      SELECT id, status FROM refunds WHERE order_id = ${orderId}
        AND (stripe_refund_id = ${refund.id} OR (stripe_refund_id IS NULL AND id = ${asked}::uuid))
    `;
    let id = row?.id ?? '';
    if (row) {
      const updated = await tx`
        UPDATE refunds SET ${tx(stands)}, updated_at = ${now}
        WHERE id = ${row.id} AND (stripe_refund_id, status, amount_cents, tax_cents) IS DISTINCT FROM
          (${stands.stripe_refund_id}::text, ${status}::text, ${stands.amount_cents}::bigint,
           ${stands.tax_cents}::bigint)
      `;
      changed ||= updated.count > 0;
    } else {
      const made = { path: 'external', created_at: refund.createdAt, updated_at: now };
      const [inserted] = await tx<{ id: string }[]>`
        INSERT INTO refunds ${tx({ order_id: orderId, second_payment_id: secondPaymentId, ...stands, ...made })}
        RETURNING id
      `;
      id = inserted?.id ?? '';
      changed = true;
    }
    if (status === 'succeeded' && row?.status !== status) arrived.push(id);
  }

  // What a founder paid back some other way is gone as well, and Stripe knows nothing of it.
  const byHand = await tx<{ id: string; cents: string }[]>`
    SELECT id, amount_cents AS cents FROM refunds
    WHERE ${of(tx, payment)} AND status = 'succeeded' AND stripe_refund_id IS NULL
    ORDER BY created_at, id
  `;
  for (const { id, cents } of byHand) {
    back += BigInt(cents);
    arrived.push(id);
  }
  // What the bank took for a dispute is not ours to give back, and Stripe would refuse to.
  const left = disputes.some((dispute) => takenCents(dispute) > 0n) ? 0n : totalCents - back;
  if (left <= 0n) {
    const dropped = await tx`
      UPDATE refunds SET status = 'canceled', called_off = true, updated_at = ${now}
      WHERE ${of(tx, payment)} AND status = 'pending' AND stripe_refund_id IS NULL
    `;
    changed ||= dropped.count > 0;
  }
  const failed = (left > 0n ? owing(await decidedRefunds(tx, payment), left) : [])
    .filter(({ refund, cents }) => refund.status === 'failed' && !refund.told && cents > 0n)
    .map(({ refund: { id, stripeId, at } }) => {
      return { id, why: refunds.find((one) => one.id === stripeId)?.failure ?? null, at };
    });
  return { leftCents: left, leftTaxCents: taxCents - taxIn(back), changed, arrived, failed };
}

/** A refund that was decided, and what became of it. */
export interface DecidedRefund {
  id: string;
  /** Null for one that never went to Stripe. */
  stripeId: string | null;
  /** Ours is always of all that was left; at Stripe itself a founder can give back a part. */
  ours: boolean;
  /** `canceled` for one that we called off before Stripe had it, since the bank had the money. */
  status: 'pending' | 'succeeded' | 'failed' | 'canceled';
  cents: bigint;
  /** When it came to that. */
  at: Date;
  /** Whether it came to the founders after the bank had sent it back. */
  told: boolean;
  /** Whether a founder decided then that nothing goes back for it ("Leave it"). */
  dropped: boolean;
}

/** The refunds of a payment that were decided, the first one first. */
export async function decidedRefunds(
  sql: postgres.Sql | postgres.TransactionSql,
  { orderId, secondPaymentId }: PaymentOfOrder,
): Promise<DecidedRefund[]> {
  const rows = await sql<(Omit<DecidedRefund, 'cents'> & { cents: string })[]>`
    SELECT r.id, r.stripe_refund_id AS "stripeId", r.path <> 'external' AS ours, r.status,
      r.amount_cents AS cents, r.updated_at AS at, q.id IS NOT NULL AS told,
      coalesce(q.resolution = 'leave', false) AS dropped
    FROM refunds r
    LEFT JOIN founder_queue_items q ON q.kind = 'failed_refund' AND q.subject = 'refund:' || r.id
    WHERE r.order_id = ${orderId} AND r.second_payment_id IS NOT DISTINCT FROM ${secondPaymentId}
      AND (r.status IN ('pending', 'succeeded', 'failed') OR r.called_off)
    ORDER BY r.created_at, r.id
  `;
  return rows.map(({ cents, ...row }) => ({ ...row, cents: BigInt(cents) }));
}

/**
 * What we owe the buyer of a payment for each refund that was decided and did not reach them, while
 * `leftCents` of the payment is not theirs: less what went back since, and nothing for one that a
 * founder has dropped.
 */
export function owing(
  refunds: readonly DecidedRefund[],
  leftCents: bigint,
): { refund: DecidedRefund; cents: bigint }[] {
  return refunds.map((refund, i) => {
    const since = refunds.slice(i + 1);
    // One of ours that was made after it was of all that was left, and stands for it.
    const again = since.some(({ ours, status }) => ours && status !== 'canceled');
    if (refund.status === 'succeeded' || refund.dropped || again) return { refund, cents: 0n };
    if (refund.ours) return { refund, cents: leftCents };
    const gone = since
      .filter(({ status }) => status === 'pending' || status === 'succeeded')
      .reduce((sum, { cents }) => sum + cents, 0n);
    const cents = refund.cents - gone;
    return { refund, cents: cents < 0n ? 0n : cents < leftCents ? cents : leftCents };
  });
}

/** Money of a sale that goes to its buyer. */
export interface MoneyOut {
  /** By a refund, or since the bank took it for a dispute. */
  by: 'refund' | 'dispute';
  /** Its ID at Stripe. */
  id: string;
  cents: bigint;
  /** False for a refund that is still on its way. */
  arrived: boolean;
}

/** Where the money of an order's sale is, by our rows about its refunds and disputes. */
export interface SaleMoney {
  state:
    /** With us, all of it. */
    | 'here'
    /** A part of it goes to the buyer, or went. */
    | 'part'
    /** All of it goes back: that is decided, and the buyer does not have it yet. */
    | 'leaving'
    /** The buyer has all of it again. */
    | 'back';
  /** What the buyer paid. */
  totalCents: bigint;
  /** What went, or is on its way, oldest first. */
  out: MoneyOut[];
}

/** Whether the money of an order's sale goes back to its buyer, how much of it, and if it is there. */
export async function saleMoney(
  sql: postgres.Sql | postgres.TransactionSql,
  orderId: string,
): Promise<SaleMoney> {
  const rows = await sql<
    { by: MoneyOut['by']; id: string; cents: string; arrived: boolean; total: string }[]
  >`
    SELECT gone.by, gone.id, gone.cents, gone.arrived, o.total_cents AS total
    FROM orders o CROSS JOIN LATERAL (
      SELECT 'refund' AS by, coalesce(r.stripe_refund_id, r.id::text) AS id, r.amount_cents AS cents,
        r.status = 'succeeded' AS arrived, r.created_at AS at
      FROM refunds r
      WHERE r.order_id = o.id AND r.second_payment_id IS NULL
        AND r.status IN ('pending', 'succeeded')
      UNION ALL
      SELECT 'dispute', d.stripe_dispute_id, d.taken_cents, true, d.created_at
      FROM disputes d
      WHERE d.order_id = o.id AND d.second_payment_id IS NULL AND d.taken_cents > 0
    ) gone
    WHERE o.id = ${orderId} ORDER BY gone.at, gone.id
  `;
  const out = rows.map(({ by, id, cents, arrived }) => ({ by, id, cents: BigInt(cents), arrived }));
  const totalCents = BigInt(rows[0]?.total ?? 0);
  const sum = (by: MoneyOut['by'], some: MoneyOut[]) =>
    some.reduce((cents, one) => (one.by === by ? cents + one.cents : cents), 0n);
  const all = (some: MoneyOut[]) =>
    allOfPayment({
      totalCents,
      refundedCents: sum('refund', some),
      takenCents: sum('dispute', some),
    });
  const state =
    out.length === 0
      ? 'here'
      : !all(out)
        ? 'part'
        : all(out.filter(({ arrived }) => arrived))
          ? 'back'
          : 'leaving';
  return { state, totalCents, out };
}

/**
 * Decides to give back all that is left of a payment, without being asked, in the caller's
 * transaction, which holds the order. Once for each reason: when the bank cannot accept it, a founder
 * looks for another way. False when there was nothing to decide.
 */
export async function refundByItself(
  tx: postgres.TransactionSql,
  payment: PaymentOfOrder,
  { reason, left, now }: { reason: AutomaticRefund; left: LeftOfPayment; now: Date },
): Promise<boolean> {
  if (left.leftCents <= 0n) return false;
  const ours = await tx<{ id: string; status: string; tried: boolean | null }[]>`
    SELECT id, status, path = 'automatic' AND reason = ${reason} AS tried FROM refunds
    WHERE ${of(tx, payment)} AND path <> 'external'
  `;
  if (ours.some(({ status, tried }) => tried || ['pending', 'succeeded'].includes(status))) {
    return false;
  }
  const decided = {
    ...{ path: 'automatic', reason, status: 'pending', updated_at: now },
    amount_cents: left.leftCents.toString(),
    tax_cents: left.leftTaxCents.toString(),
  };
  // Whoever asked for a refund and waits for an answer gets it now.
  const asked = ours.find(({ status }) => status === 'requested');
  if (asked) await tx`UPDATE refunds SET ${tx(decided)} WHERE id = ${asked.id}`;
  else {
    const { orderId, secondPaymentId } = payment;
    const row = { order_id: orderId, second_payment_id: secondPaymentId, created_at: now };
    await tx`INSERT INTO refunds ${tx({ ...row, ...decided })}`;
  }
  return true;
}

/**
 * The payments of the refunds that are not over: Stripe has one and has not said that it arrived, or
 * it has, and by our own copy of its balance (5.7) the money came back.
 */
export async function openRefunds(sql: postgres.Sql): Promise<{ paymentIntentId: string }[]> {
  return sql<{ paymentIntentId: string }[]>`
    SELECT DISTINCT coalesce(r.second_payment_id, o.stripe_payment_intent_id) AS "paymentIntentId"
    FROM refunds r JOIN orders o ON o.id = r.order_id
    WHERE r.stripe_refund_id IS NOT NULL AND (
      r.status = 'pending' OR (r.status = 'succeeded' AND EXISTS (
        SELECT FROM stripe_balance_transactions t
        WHERE t.source_id = r.stripe_refund_id AND t.amount > 0
      ))
    )
  `;
}

/** The refunds that Stripe has had since before `before` and that wait there, the oldest first. */
export async function waitingRefunds(
  sql: postgres.Sql,
  before: Date,
  limit: number,
): Promise<{ refundId: string; paymentIntentId: string }[]> {
  return sql<{ refundId: string; paymentIntentId: string }[]>`
    SELECT r.id AS "refundId",
      coalesce(r.second_payment_id, o.stripe_payment_intent_id) AS "paymentIntentId"
    FROM refunds r JOIN orders o ON o.id = r.order_id
    WHERE r.status = 'pending' AND r.stripe_refund_id IS NOT NULL AND r.updated_at < ${before}
    ORDER BY r.updated_at LIMIT ${limit}
  `;
}

/** The refund of a payment that was decided and that Stripe does not have yet. */
export async function refundToSend(
  tx: postgres.TransactionSql,
  payment: PaymentOfOrder,
  paymentIntentId: string,
): Promise<NewRefund | null> {
  const [row] = await tx<{ id: string; path: string; reason: string | null; tries: number }[]>`
    SELECT id, path, reason, tries FROM refunds
    WHERE ${of(tx, payment)} AND status = 'pending' AND stripe_refund_id IS NULL
  `;
  if (!row) return null;
  const byItself = row.reason === 'paid_twice' ? 'duplicate' : null;
  return {
    refundId: row.id,
    tries: row.tries,
    orderId: payment.orderId,
    paymentIntentId,
    reason: row.path === 'automatic' ? byItself : 'requested_by_customer',
  };
}

/** The refunds that were decided before `before` and that Stripe does not have, the oldest first. */
export async function unsentRefunds(
  sql: postgres.Sql,
  before: Date,
  limit: number,
): Promise<{ refundId: string; paymentIntentId: string }[]> {
  return sql<{ refundId: string; paymentIntentId: string }[]>`
    SELECT r.id AS "refundId",
      coalesce(r.second_payment_id, o.stripe_payment_intent_id) AS "paymentIntentId"
    FROM refunds r JOIN orders o ON o.id = r.order_id
    WHERE r.status = 'pending' AND r.stripe_refund_id IS NULL AND r.updated_at < ${before}
    ORDER BY r.updated_at LIMIT ${limit}
  `;
}

const of = (tx: postgres.TransactionSql, { orderId, secondPaymentId }: PaymentOfOrder) =>
  tx`order_id = ${orderId} AND second_payment_id IS NOT DISTINCT FROM ${secondPaymentId}`;

/** Why a refund was made. */
export type RefundCause =
  /** The buyer asked for it. */
  | 'asked'
  /** They had paid for the game before. */
  | 'paid_twice'
  /** A card network said that the card was probably stolen. */
  | 'fraud_warning'
  /** They had deleted their account before the payment came. */
  | 'account_deleted'
  /** A founder made it in Stripe's own dashboard. */
  | 'other';

/** Of `refunds r`: its `RefundCause`. */
export const refundCause = (sql: postgres.Sql | postgres.TransactionSql) => sql`
  CASE
    WHEN r.path = 'automatic' AND r.reason IN ('fraud_warning', 'account_deleted') THEN r.reason
    WHEN r.second_payment_id IS NOT NULL
      -- Or an order's own sale, once an earlier payment for the game had come to light.
      OR (r.path = 'automatic' AND r.reason = 'paid_twice') THEN 'paid_twice'
    WHEN r.path IN ('self_serve', 'review', 'auto_approved') THEN 'asked'
    ELSE 'other'
  END
`;

/** A refund with what it is of. */
export interface RefundOfOrder {
  orderId: string;
  /** Null when it gives back the money of the order's sale. */
  secondPaymentId: string | null;
  /** The game's name. */
  game: string;
  cause: RefundCause;
  amountCents: bigint;
  taxCents: bigint | null;
  /** What was paid. */
  totalCents: bigint;
}

export async function readRefund(
  sql: postgres.Sql | postgres.TransactionSql,
  refundId: string,
): Promise<RefundOfOrder | null> {
  const [row] = await sql<
    (Omit<RefundOfOrder, 'amountCents' | 'taxCents' | 'totalCents'> & {
      amount: string;
      tax: string | null;
      total: string;
    })[]
  >`
    SELECT r.order_id AS "orderId", r.second_payment_id AS "secondPaymentId", g.title AS game,
      ${refundCause(sql)} AS cause, r.amount_cents AS amount, r.tax_cents AS tax,
      coalesce(s.total_cents, o.total_cents) AS total
    FROM refunds r JOIN orders o ON o.id = r.order_id JOIN games g ON g.id = o.game_id
    LEFT JOIN second_payments s ON s.payment_intent_id = r.second_payment_id
    WHERE r.id = ${refundId}
  `;
  if (!row) return null;
  const { amount, tax, total, ...of } = row;
  const amounts = { amountCents: BigInt(amount), totalCents: BigInt(total) };
  return { ...of, ...amounts, taxCents: tax === null ? null : BigInt(tax) };
}

/** Whether an order is still held for a part of its money, as a founder opens the item about that. */
export async function partEvidence(
  sql: postgres.Sql | postgres.TransactionSql,
  /** The refund's or the dispute's. */
  stripeId: string,
): Promise<EvidenceSection[]> {
  const [last] = await sql<{ action: string }[]>`
    SELECT h.action FROM hold_events h
    JOIN (
      SELECT order_id, 'partial_refund' AS reason FROM refunds WHERE stripe_refund_id = ${stripeId}
      UNION ALL
      SELECT order_id, 'partial_dispute' FROM disputes WHERE stripe_dispute_id = ${stripeId}
    ) part ON part.order_id = h.order_id AND part.reason = h.reason
    ORDER BY h.created_at DESC, h.id DESC LIMIT 1
  `;
  if (last?.action !== 'release') return [];
  return [
    {
      heading: 'Since then',
      text: 'Nothing of this order is held any more: the rest of the money went back too, or this part came back to us. There is nothing left to do.',
    },
  ];
}

/**
 * Why nobody is to pay this money back any more, or not now, though the refund failed: another one has
 * gone out since, or the buyer's bank has the money. Null while it is with us.
 */
async function goneSince(
  sql: postgres.Sql | postgres.TransactionSql,
  { orderId, secondPaymentId, amountCents, totalCents }: RefundOfOrder,
): Promise<string | null> {
  const [gone] = await sql<{ refunded: string; taken: string; open: boolean | null }[]>`
    SELECT
      (SELECT coalesce(sum(r.amount_cents), 0) FROM refunds r
       WHERE r.order_id = ${orderId} AND r.second_payment_id IS NOT DISTINCT FROM ${secondPaymentId}
         AND r.status IN ('pending', 'succeeded')) AS refunded,
      coalesce(sum(d.taken_cents), 0) AS taken, bool_or(d.outcome IS DISTINCT FROM 'lost') AS open
    FROM disputes d
    WHERE d.order_id = ${orderId} AND d.second_payment_id IS NOT DISTINCT FROM ${secondPaymentId}
      AND d.taken_cents > 0
  `;
  const taken = BigInt(gone?.taken ?? 0);
  if (BigInt(gone?.refunded ?? 0) + taken + amountCents <= totalCents) return null;
  if (gone?.open) {
    return 'The buyer disputes this payment, and their bank has the money for now. Do not pay it back meanwhile, or they get it twice. If the bank finds for us, the money comes back, and you can pay it then.';
  }
  return `${
    taken > 0n
      ? 'The buyer has this money since: their bank gave it back to them for a dispute.'
      : 'This money has gone back since, with another refund.'
  } Nothing is left to pay. Choose “Leave it” to close this.`;
}

/** Whom a refund is for and what they have, as a founder opens what is to be done about it. */
export async function refundEvidence(
  sql: postgres.Sql | postgres.TransactionSql,
  refundId: string,
): Promise<EvidenceSection[]> {
  const refund = await readRefund(sql, refundId);
  const [buyer] = await sql<{ email: string | null; hasGame: boolean; askedAt: Date | null }[]>`
    SELECT u.email, EXISTS (
      SELECT 1 FROM entitlements e
      WHERE e.user_id = o.buyer_user_id AND e.game_id = o.game_id AND e.status <> 'revoked'
    ) AS "hasGame",
    (SELECT m.sent_at FROM messages m WHERE m.idempotency_key = 'refund_failed:' || r.id::text)
      AS "askedAt"
    FROM refunds r JOIN orders o ON o.id = r.order_id JOIN users u ON u.id = o.buyer_user_id
    WHERE r.id = ${refundId}
  `;
  if (!refund || !buyer) return [];
  const since = await goneSince(sql, refund);
  const { email, hasGame, askedAt } = buyer;
  return [
    ...(since ? [{ heading: 'Since then', text: since }] : []),
    {
      heading: 'The buyer',
      rows: [
        { label: 'Email', value: { text: email ?? 'None: they deleted their account' } },
        {
          label: 'Asked how else to pay them',
          value: askedAt ? { at: askedAt.toISOString() } : { text: 'No email went out' },
        },
        { label: 'Has the game', value: { text: hasGame ? 'Yes' : 'No' } },
      ],
    },
  ];
}

/**
 * A founder has paid a buyer back some other way, after the bank had sent the refund `refundId` back
 * (Refund Policy 9.6). Nothing of it goes through Stripe, so its row says it all: the buyer's library
 * and the ledger follow from it as from any refund. In the transaction that records the decision.
 */
export async function refundByHand(
  tx: postgres.TransactionSql,
  refundId: string,
  now: Date,
): Promise<{ orderId: string }> {
  const refund = await readRefund(tx, refundId);
  if (!refund) throw new Error(`no refund ${refundId}`);
  const { orderId, secondPaymentId, amountCents, taxCents } = refund;
  await tx`SELECT FROM orders WHERE id = ${orderId} FOR NO KEY UPDATE`;
  const since = await goneSince(tx, refund);
  if (since) throw new DecisionRefused(since);
  await tx`
    INSERT INTO refunds ${tx({
      ...{ order_id: orderId, second_payment_id: secondPaymentId, path: 'external' },
      ...{ reason: 'paid_another_way', status: 'succeeded', created_at: now, updated_at: now },
      ...{ amount_cents: amountCents.toString(), tax_cents: taxCents?.toString() ?? null },
    })}
  `;
  await tx`
    UPDATE orders SET unsettled_since = coalesce(unsettled_since, ${now}) WHERE id = ${orderId}
  `;
  return { orderId };
}
