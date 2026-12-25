import type postgres from 'postgres';

import { boostSale } from './boost';
import { raiseTier } from './creator-tiers';
import { DECIDED } from './disputes';
import { releaseHold } from './holds';
import { proveSeller } from './perks';
import { announceSale, probablyStolen, RISKY } from './settlement';

/**
 * What becomes of a sale when its refund window is over (plan 5.3, 13; Creator Terms 10, 11 and 27).
 * What a streamer earned on it needs nothing for that: a line clears by the time that it says. What
 * depends on the moment is done here, once for each sale.
 */

/** The most sales that are looked up at once. */
const MOST = 500;

/**
 * Lets go of the sales that Radar called risky, once they would clear and nothing came of the risk
 * (P28): no word of a stolen card, and no dispute that is open or lost. The streamer's overlay hears
 * of the sale now. A dispute that the bank decided for us no longer stands in the way.
 *
 * Returns how many there were. A run that stops half way loses nothing, and the next one goes on.
 */
export async function releaseRiskySales(sql: postgres.Sql, now: Date): Promise<number> {
  const due = await sql<{ id: string }[]>`
    SELECT id FROM orders o WHERE ${harmless(sql, now)} ORDER BY paid_at LIMIT ${MOST}
  `;
  let released = 0;
  for (const { id } of due) {
    released += await sql.begin(async (tx) => {
      const [order] = await tx<{ status: string }[]>`
        SELECT status FROM orders WHERE id = ${id} FOR NO KEY UPDATE
      `;
      // Asked again, now that nothing can happen to the order any more.
      const [still] = await tx`SELECT 1 FROM orders o WHERE id = ${id} AND ${harmless(tx, now)}`;
      if (!still) return 0;
      const change = { reason: 'radar_elevated', actor: 'system:clearing', now } as const;
      await releaseHold(tx, { orderId: id }, change);
      if (order?.status === 'paid') await announceSale(tx, id, now);
      return 1;
    });
  }
  return released;
}

/** What a run did. */
export interface ClearedSales {
  /** The sales that cleared. */
  cleared: number;
  /** Those of them that got the launch boost. */
  boosted: number;
  /** Streamers who moved to the full tier with their first one. */
  raised: number;
  /** Streamers who became proven sellers with one of them (9.11). */
  proven: number;
  /** The orders of those that went wrong; the next run tries them again. */
  failed: { orderId: string; error: unknown }[];
}

/**
 * Clears the sales whose refund window is over, all of whose money is with us, and that nothing
 * holds: each is looked at for the launch boost, in the order they clear, and a streamer's first one
 * is a stage of the funnel (11.7 S5) and may bring them to the full tier (9.2); one of them makes
 * them a proven seller (9.11). Each in a transaction of its own, and once, whatever comes later: a run
 * that stops half way loses nothing.
 */
export async function clearSales(
  sql: postgres.Sql,
  now: Date,
  { signal, lot = MOST }: { signal?: AbortSignal; lot?: number } = {},
): Promise<ClearedSales> {
  const run: ClearedSales = { cleared: 0, boosted: 0, raised: 0, proven: 0, failed: [] };
  for (;;) {
    const failed = run.failed.map(({ orderId }) => orderId);
    const due = await sql<{ id: string }[]>`
      SELECT o.id FROM ${salesOf(sql)}
      WHERE ${clears(sql, now)} AND o.id <> ALL (${failed}::uuid[])
      -- When each cleared: at the end of its window, or when it was let go after that.
      ORDER BY greatest(sale.available_at, (
        SELECT max(h.created_at) FROM hold_events h WHERE h.order_id = o.id AND h.action = 'release'
      )), o.id LIMIT ${lot}
    `;
    for (const { id } of due) {
      if (signal?.aborted) return run;
      try {
        const cleared = await sql.begin((tx) => clearSale(tx, id, now));
        if (!cleared) continue;
        run.cleared += 1;
        if (cleared.boosted) run.boosted += 1;
        if (cleared.raised) run.raised += 1;
        if (cleared.proven) run.proven += 1;
      } catch (error) {
        run.failed.push({ orderId: id, error });
      }
    }
    // Whatever was due is done now, went wrong, or is due no longer.
    if (due.length < lot) return run;
  }
}

async function clearSale(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<{ boosted: boolean; raised: boolean; proven: boolean } | null> {
  await tx`SELECT FROM orders WHERE id = ${orderId} FOR NO KEY UPDATE`;
  // Asked again, now that nothing can happen to the order any more.
  const [sale] = await tx<{ creatorId: string }[]>`
    SELECT k.creator_id AS "creatorId" FROM ${salesOf(tx)}
    WHERE o.id = ${orderId} AND ${clears(tx, now)}
  `;
  if (!sale) return null;
  const { creatorId } = sale;
  const boosted = await boostSale(tx, { orderId, creatorId, now });
  await tx`UPDATE orders SET cleared_at = ${now} WHERE id = ${orderId}`;
  const first = await tx`
    INSERT INTO funnel_events (subject_id, event, occurred_at, source)
    SELECT id, 'creator.first_sale_cleared', ${now}, 'clearing' FROM creators
    -- Of an account that is closed nothing is kept but its money.
    WHERE id = ${creatorId} AND status <> 'closed'
    ON CONFLICT DO NOTHING
  `;
  return {
    boosted,
    raised: first.count > 0 && (await raiseTier(tx, creatorId)),
    proven: await proveSeller(tx, creatorId, now),
  };
}

/**
 * The credited sales that have not cleared: `orders o`, its code `k`, and `sale`, the commission. Of
 * one that a founder corrected there are several, and what is left of only one of them.
 */
const salesOf = (sql: postgres.Sql | postgres.TransactionSql) => sql`
  orders o
  JOIN creator_codes k ON k.id = o.creator_code_id
  JOIN ledger_entries sale ON sale.order_id = o.id AND sale.line = 'commission'
`;

/** Of `salesOf`: its window is over, the streamer has it, and nothing speaks against it. */
const clears = (sql: postgres.Sql | postgres.TransactionSql, now: Date) => sql`
  o.attribution = 'credited' AND o.cleared_at IS NULL
  AND o.status IN ('paid', 'partially_refunded') AND NOT ${probablyStolen(sql)}
  AND sale.available_at <= ${now} AND ledger_line_remaining(sale.id) > 0
  AND NOT EXISTS (
    SELECT 1 FROM refunds r
    WHERE r.order_id = o.id AND r.second_payment_id IS NULL AND r.status = 'pending'
  )
  AND NOT EXISTS (
    SELECT 1 FROM disputes d
    WHERE d.order_id = o.id AND d.second_payment_id IS NULL
      AND d.status <> ALL (${[...DECIDED, 'warning_closed']}::text[])
  )
  AND NOT EXISTS (
    SELECT 1 FROM (
      SELECT DISTINCT ON (h.ledger_entry_id, h.order_id, h.creator_id, h.reason) h.action
      FROM hold_events h
      -- On the sale, on what the streamer earns on it, or on all that they do while we look into it.
      WHERE (h.order_id = o.id AND (h.creator_id IS NULL OR h.creator_id = k.creator_id))
        OR h.ledger_entry_id = sale.id
        OR (h.creator_id = k.creator_id AND h.order_id IS NULL AND h.ledger_entry_id IS NULL
            AND h.reason = 'fraud_review')
      ORDER BY h.ledger_entry_id, h.order_id, h.creator_id, h.reason, h.created_at DESC, h.id DESC
    ) last WHERE last.action = 'place'
  )
`;

/** Of `orders o`: a risky sale whose window is over, that is still held and need not be. */
const harmless = (sql: postgres.Sql | postgres.TransactionSql, now: Date) => sql`
  o.radar_risk_level IN ${sql(RISKY)} AND o.attribution = 'credited'
  AND o.status IN ('paid', 'partially_refunded') AND NOT ${probablyStolen(sql)}
  AND EXISTS (
    SELECT 1 FROM ledger_entry_groups g JOIN ledger_entries e ON e.entry_group_id = g.id
    WHERE g.order_id = o.id AND g.kind = 'sale' AND e.available_at <= ${now}
  )
  AND NOT EXISTS (
    SELECT 1 FROM refunds r
    WHERE r.order_id = o.id AND r.second_payment_id IS NULL AND r.status = 'pending'
  )
  AND NOT EXISTS (
    SELECT 1 FROM disputes d
    WHERE d.order_id = o.id AND d.second_payment_id IS NULL
      AND d.status NOT IN ('won', 'warning_closed', 'prevented')
  )
  AND 'place' = (
    SELECT h.action FROM hold_events h
    WHERE h.order_id = o.id AND h.creator_id IS NULL AND h.reason = 'radar_elevated'
    ORDER BY h.created_at DESC, h.id DESC LIMIT 1
  )
`;
