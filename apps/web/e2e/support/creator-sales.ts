import { seedSale } from '@sp/db/money-fixtures';

import { withAdmin } from './db';

/** Sales with a streamer's code, settled as the worker leaves them (plan 5.2, 6.2). */

const day = (at: string) => new Date(`2025-03-${at}Z`);

/** What the pictures of a streamer's sales show, once: a few that count, one held, and two that do not. */
export async function picturedSales(creatorId: string): Promise<void> {
  await withAdmin(async (sql) => {
    const [who] = await sql<{ code: string; userId: string; sold: boolean }[]>`
      SELECT k.code, c.user_id AS "userId",
        EXISTS (SELECT 1 FROM orders o WHERE o.creator_code_id = k.id) AS sold
      FROM creators c JOIN creator_codes k ON k.creator_id = c.id AND k.is_primary
      WHERE c.id = ${creatorId}
    `;
    if (!who || who.sold) return;
    const { code, userId } = who;
    await seedSale(sql, { code, at: day('02T18:40') });
    const card = { cardFingerprint: `fp_${creatorId}` };
    const odd = await seedSale(sql, { code, codeSource: 'typed', ...card, at: day('05T04:11') });
    await seedSale(sql, { code, codeSource: 'typed', ...card, at: day('05T04:17') });
    await seedSale(sql, { code, game: 'cozy', at: day('09T20:05') });
    await sql`UPDATE orders SET radar_risk_level = 'elevated' WHERE id = ${odd.orderId}`;
    await sql`
      INSERT INTO hold_events (order_id, action, reason, actor, created_at)
      VALUES (${odd.orderId}, 'place', 'fraud_review', 'system:pictures', ${day('06T09:00')})
    `;
    await seedSale(sql, { code, buyer: { userId }, at: day('03T21:30') });
    const stolen = await seedSale(sql, { code, at: day('04T02:52') });
    await sql.begin(async (tx) => {
      // As a founder's decision leaves it, without a founder: its triggers look away for once.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE orders SET attribution = 'fraud', attribution_reasons = '{stolen_card}'
        WHERE id = ${stolen.orderId}
      `;
      await tx`
        DELETE FROM ledger_entries WHERE order_id = ${stolen.orderId} AND account_type = 'creator'
      `;
    });
  });
}
