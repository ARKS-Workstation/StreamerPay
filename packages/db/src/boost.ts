import { BOOST_PROMISED_BPS } from '@sp/config';
import { readOrderSnapshot } from '@sp/domain';
import { boostTopUp, type AllocationLine, type LedgerAccount } from '@sp/ledger';
import type postgres from 'postgres';

import { sameBuyer } from './buyers';
import { insertEntryGroup } from './ledger';

/** The launch boost (plan 5.3, T18, P3; Creator Terms 10): half of a streamer's first five sales. */

/** On whose account each line of a sale is. */
const ACCOUNT_OF: Record<AllocationLine['line'], LedgerAccount> = {
  ...{ commission: 'creator', referral: 'referrer', boost: 'creator' },
  ...{ platform_share: 'platform', publisher_share: 'publisher' },
};

/**
 * Gives a sale that clears the launch boost, if there is one left for it: a sale of which nothing was
 * refunded, to a buyer who is none of those of the streamer's earlier boosted sales (P30). Sales use
 * them up in the order they clear, and a slot that was taken is never given back.
 *
 * In the caller's transaction, which holds the order, and from here on the streamer: two sales of
 * theirs that clear at once are looked at one after the other (AT-05). Says whether it did.
 */
export async function boostSale(
  tx: postgres.TransactionSql,
  { orderId, creatorId, now }: { orderId: string; creatorId: string; now: Date },
): Promise<boolean> {
  await tx`SELECT FROM creators WHERE id = ${creatorId} FOR NO KEY UPDATE`;
  const [sale] = await tx<{ whole: boolean; used: number; known: boolean; snapshot: unknown }[]>`
    SELECT o.status = 'paid' AS whole, count(b.slot)::int AS used, o.snapshot,
      coalesce(bool_or(${sameBuyer(tx, 'o', 'earlier')}), false) AS known
    FROM orders o
    LEFT JOIN creator_boosts b ON b.creator_id = ${creatorId}
    LEFT JOIN orders earlier ON earlier.id = b.order_id
    WHERE o.id = ${orderId} GROUP BY o.id
  `;
  if (!sale || !sale.whole || sale.known) return false;
  if (sale.used >= readOrderSnapshot(sale.snapshot).boostSales) return false;
  await postBoost(tx, { orderId, creatorId, slot: sale.used + 1, now });
  return true;
}

/**
 * Posts the boost of a sale and takes a slot for it. The streamer gets what is missing to the boosted
 * share, worked out as one amount, since two shares rounded apart can miss it by a cent; it comes out
 * of the publisher's share, and counts at once.
 */
export async function postBoost(
  tx: postgres.TransactionSql,
  {
    orderId,
    creatorId,
    slot,
    now,
  }: { orderId: string; creatorId: string; slot: number; now: Date },
): Promise<void> {
  const sale = await tx<
    { line: AllocationLine['line']; accountId: string | null; cents: string }[]
  >`
    SELECT e.line, e.account_id AS "accountId", e.amount_cents AS cents
    FROM ledger_entries e JOIN ledger_entry_groups g ON g.id = e.entry_group_id
    WHERE g.order_id = ${orderId} AND g.kind = 'sale' ORDER BY e.position
  `;
  const [order] = await tx<{ n: string; snapshot: unknown }[]>`
    SELECT n_cents AS n, snapshot FROM orders WHERE id = ${orderId}
  `;
  const { rates } = readOrderSnapshot(order?.snapshot);
  const promised = BOOST_PROMISED_BPS > rates.boost_creator_bps;
  const topUp = boostTopUp(
    BigInt(order?.n ?? 0),
    sale.map(({ line, cents }) => ({ line, account: ACCOUNT_OF[line], amount: BigInt(cents) })),
    promised ? { ...rates, boost_creator_bps: BOOST_PROMISED_BPS } : rates,
  );
  const publisherId = sale.find(({ line }) => line === 'publisher_share')?.accountId ?? '';
  const { groupId } = await insertEntryGroup(tx, {
    key: `boost:${orderId}`,
    kind: 'boost',
    orderId,
    lines: topUp.map(({ account, line, amount }) => ({
      accountType: account === 'creator' ? 'creator' : 'publisher',
      accountId: account === 'creator' ? creatorId : publisherId,
      line,
      amountCents: amount,
      availableAt: now,
    })),
  });
  await tx`
    INSERT INTO creator_boosts (creator_id, slot, order_id, entry_group_id)
    VALUES (${creatorId}, ${slot}, ${orderId}, ${groupId})
  `;
}
