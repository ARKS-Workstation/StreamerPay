import { cardFeeCents, readOrderSnapshot, type BalanceTransactionFacts } from '@sp/domain';
import { allocate, distributableAmount, type LedgerAccount } from '@sp/ledger';
import type postgres from 'postgres';

import type { Attribution } from './attribution';
import { openQueueItem } from './founder-queue';
import { insertEntryGroup, type NewLedgerLine } from './ledger';

const DAY_MS = 86_400_000;

/** What became of an order's sale. */
export type SalePosting =
  /** The ledger has it. */
  | 'posted'
  /** The tax and the card fee took all of it (plan 5.2 step 5). The founders are told. */
  | 'nothing_to_share'
  /** Stripe has not said what the card fee is. */
  | 'waits_for_fee';

interface OrderToShare {
  totalCents: string;
  taxCents: string;
  paidAt: Date;
  attribution: Attribution;
  snapshot: unknown;
  publisherId: string;
  /** Whoever has the code on the order; null without one. */
  codeOwnerId: string | null;
}

/**
 * Works out what an order leaves to share and posts who gets it (plan 5.2 steps 4 to 10): N is what
 * the buyer was charged, less the sales tax, less what Stripe took for the card. N is written once,
 * in the transaction that posts the sale, so an order that has its N has its sale as well.
 *
 * In the caller's transaction, which holds the order: paid, attributed, and without an N.
 */
export async function postSale(
  tx: postgres.TransactionSql,
  {
    orderId,
    transaction,
    now,
  }: {
    orderId: string;
    /** What the order's charge did to our balance; null until Stripe has settled it. */
    transaction: BalanceTransactionFacts | null;
    now: Date;
  },
): Promise<SalePosting> {
  const fee = transaction && cardFeeCents(transaction);
  if (!transaction || fee === null) return 'waits_for_fee';
  const [order] = await tx<OrderToShare[]>`
    SELECT o.total_cents AS "totalCents", o.tax_cents AS "taxCents", o.paid_at AS "paidAt",
      o.attribution, o.snapshot, g.publisher_id AS "publisherId", k.creator_id AS "codeOwnerId"
    FROM orders o
    JOIN games g ON g.id = o.game_id
    LEFT JOIN creator_codes k ON k.id = o.creator_code_id
    WHERE o.id = ${orderId}
  `;
  if (!order) throw new Error(`no order ${orderId}`);
  const [total, tax] = [BigInt(order.totalCents), BigInt(order.taxCents)];
  const n = distributableAmount(total, tax, fee);
  await tx`
    UPDATE orders SET stripe_balance_transaction_id = ${transaction.id},
      fee_cents = ${fee.toString()}, fee_exchange_rate = ${transaction.exchangeRate},
      n_cents = ${n.toString()}
    WHERE id = ${orderId}
  `;

  const { attribution } = order;
  const creatorId = attribution === 'credited' ? order.codeOwnerId : null;
  const referrerId = creatorId ? await referrerOf(tx, creatorId, orderId) : null;
  // The rates are those of the checkout, whatever was changed since (6.3).
  const { rates, refundWindowDays } = readOrderSnapshot(order.snapshot);
  const shares = allocate({ n, attribution, referred: referrerId !== null, rates });
  if (shares.kind === 'flag') {
    await tellNothingToShare(tx, { orderId, total, tax, fee, now });
    return 'nothing_to_share';
  }

  const accounts: Record<LedgerAccount, Pick<NewLedgerLine, 'accountType' | 'accountId'>> = {
    creator: { accountType: 'creator', ...(creatorId ? { accountId: creatorId } : {}) },
    referrer: { accountType: 'creator', ...(referrerId ? { accountId: referrerId } : {}) },
    platform: { accountType: 'platform' },
    publisher: { accountType: 'publisher', accountId: order.publisherId },
  };
  const availableAt = new Date(order.paidAt.getTime() + refundWindowDays * DAY_MS);
  await insertEntryGroup(tx, {
    key: `alloc:${orderId}`,
    kind: 'sale',
    orderId,
    lines: shares.lines.map(({ account, line, amount, source }) => ({
      ...accounts[account],
      line,
      amountCents: amount,
      availableAt,
      ...(source ? { sourceIndex: shares.lines.findIndex((other) => other.line === source) } : {}),
    })),
  });
  if (creatorId) await recordFirstSale(tx, creatorId, order.paidAt);
  return 'posted';
}

/**
 * Who gets the 5% of this sale for having invited its streamer; null when the platform keeps it. The
 * snapshot says who it was at the checkout, and a founder may have voided or corrected the referral
 * since (12.3), so it is asked again. Until this transaction ends, nobody can do either.
 */
async function referrerOf(
  tx: postgres.TransactionSql,
  creatorId: string,
  orderId: string,
): Promise<string | null> {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended('referral:' || ${creatorId}::text, 0))`;
  const [row] = await tx<{ referrerId: string | null }[]>`
    SELECT sale_referrer(${creatorId}, created_at) AS "referrerId" FROM orders WHERE id = ${orderId}
  `;
  return row?.referrerId ?? null;
}

/** A stage of the funnel (11.7 S5): the first sale with their code, whatever becomes of it later. */
async function recordFirstSale(
  tx: postgres.TransactionSql,
  creatorId: string,
  paidAt: Date,
): Promise<void> {
  await tx`
    INSERT INTO funnel_events (subject_id, event, occurred_at, source)
    SELECT id, 'creator.first_sale', ${paidAt}, 'settlement' FROM creators
    -- Of an account that is closed nothing is kept but its money.
    WHERE id = ${creatorId} AND status <> 'closed'
    ON CONFLICT DO NOTHING
  `;
}

/** The buyer has their game and nobody earns on it, so a founder should know why. */
async function tellNothingToShare(
  tx: postgres.TransactionSql,
  of: { orderId: string; total: bigint; tax: bigint; fee: bigint; now: Date },
): Promise<void> {
  await openQueueItem(tx, {
    kind: 'invariant',
    subject: `invariant:nothing_to_share:${of.orderId}`,
    evidence: {
      summary: 'The tax and the card fee took all of a payment, so nobody earns on this sale.',
      facts: [
        { label: 'Order', value: { code: of.orderId } },
        { label: 'Charged', value: { cents: Number(of.total) } },
        { label: 'Sales tax', value: { cents: Number(of.tax) } },
        { label: 'Card fee', value: { cents: Number(of.fee) } },
      ],
    },
    now: of.now,
  });
}
