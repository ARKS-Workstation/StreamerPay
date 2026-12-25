import type postgres from 'postgres';

import {
  insertEntryGroup,
  type LedgerAccountType,
  type LedgerLineName,
  type NewLedgerLine,
} from './ledger';
import { moneyBack } from './refunds';

/** What the ledger did because the money of a sale went somewhere else. */
export type SaleMove =
  /** Its buyer has all of it again, so nobody earned anything. */
  'taken_back';

/** A line of a sale or its boost, with what is left of it. */
interface Standing {
  id: string;
  line: LedgerLineName;
  accountType: LedgerAccountType;
  accountId: string | null;
  cents: string;
  availableAt: Date;
}

/**
 * Takes a sale back once all of its money is back with its buyer (plan 5.5): every line that still
 * stands gets a reversal that points at it, and the card fee, which Stripe keeps, is the company's.
 * Nobody else pays for it (AT-15). A part that went back changes nothing here (P4).
 *
 * In the caller's transaction, which holds the order; its sale is posted, or there was nothing to
 * share. What there is to do follows from our rows and from the ledger, so a repeat does nothing.
 */
export async function followMoneyBack(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<SaleMove | null> {
  const { backWith } = await moneyBack(tx, orderId);
  if (backWith === null) return null;
  const [taken] = await tx`
    SELECT 1 FROM ledger_entry_groups WHERE order_id = ${orderId} AND kind = 'refund'
  `;
  if (taken) return null;

  const lines: NewLedgerLine[] = [];
  for (const standing of await standingLines(tx, orderId)) {
    lines.push(await reversalOf(tx, standing, now));
  }
  const [order] = await tx<{ fee: string }[]>`
    SELECT fee_cents AS fee FROM orders WHERE id = ${orderId}
  `;
  lines.push({
    accountType: 'company_cost',
    line: 'unreturned_fee',
    amountCents: -BigInt(order?.fee ?? 0),
    availableAt: now,
  });
  await insertEntryGroup(tx, { key: `refund:${backWith}`, kind: 'refund', orderId, lines });
  return 'taken_back';
}

/** What is left of an order's sale and all that was posted on top of it, in the order it came. */
const standingLines = (tx: postgres.TransactionSql, orderId: string) => tx<Standing[]>`
  SELECT e.id, e.line, e.account_type AS "accountType", e.account_id AS "accountId",
    left_over.remaining AS cents, e.available_at AS "availableAt"
  FROM ledger_order_originals(${orderId}) left_over
  JOIN ledger_entries e ON e.id = left_over.entry_id
  WHERE left_over.remaining <> 0
  ORDER BY e.entry_group_id, e.position
`;

/**
 * The line that takes back what is left of another. It counts from now on, or from when the other
 * would have: a refund within the window comes to nothing while both still wait (5.5).
 */
async function reversalOf(
  tx: postgres.TransactionSql,
  { id, line, accountType, accountId, cents, availableAt }: Standing,
  now: Date,
): Promise<NewLedgerLine> {
  const reversal = {
    amountCents: -BigInt(cents),
    availableAt: availableAt > now ? availableAt : now,
    reversesEntryId: id,
  };
  if (line === 'referral' && (await wasPaid(tx, id))) {
    // The inviter keeps what they were paid, and the company bears it (T23, P4).
    return { ...reversal, accountType: 'company_cost', line: 'referrer_absorbed' };
  }
  return {
    ...reversal,
    accountType,
    ...(accountId === null ? {} : { accountId }),
    line: line === 'referral' ? 'referral_reversal' : 'reversal',
  };
}

/** Whether a line went out with a payout, or is in a batch that the bank has. That stays so till we end. */
async function wasPaid(tx: postgres.TransactionSql, entryId: string): Promise<boolean> {
  const [payout] = await tx<{ status: string }[]>`
    SELECT p.status FROM payout_items i JOIN payouts p ON p.id = i.payout_id
    WHERE i.ledger_entry_id = ${entryId} AND i.released_at IS NULL FOR SHARE OF p
  `;
  return payout?.status === 'exported' || payout?.status === 'paid';
}
