import type postgres from 'postgres';

import { releaseHold } from './holds';
import { announceSale, RISKY } from './settlement';

/** What becomes of a sale when its refund window is over (plan 5.3, 13; Creator Terms 11 and 27). */

/** The most sales of one run; the next one, an hour later, takes the rest. */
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

/** Of `orders o`: a risky sale whose window is over, that is still held and need not be. */
const harmless = (sql: postgres.Sql | postgres.TransactionSql, now: Date) => sql`
  o.radar_risk_level IN ${sql(RISKY)} AND o.attribution = 'credited'
  AND o.status IN ('paid', 'partially_refunded') AND o.fraud_warned_at IS NULL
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
