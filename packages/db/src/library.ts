import type postgres from 'postgres';

/** The copy of a game that somebody has: one they bought, or one they got for free. */
export type Copy = 'bought' | 'free';

/**
 * The copy of the game that goes by `slug` that a person has now, or null.
 *
 * - `bought`: they paid for it, so they cannot buy it again (plan 6.1 step 3, AT-27), not while a
 *   dispute has it on hold either (Buyer Terms 17.3). A refunded one is gone: they can.
 * - `free`: a creator's, a playtester's or a review copy. It stands in nobody's way to buying the
 *   game: every streamer has one (9.2), and 6.2 has them pay the full price.
 */
export async function copyOf(
  sql: postgres.Sql | postgres.TransactionSql,
  userId: string,
  slug: string,
): Promise<Copy | null> {
  const [copy] = await sql<{ bought: boolean }[]>`
    SELECT e.kind = 'purchase' AS bought
    FROM entitlements e JOIN games g ON g.id = e.game_id
    WHERE e.user_id = ${userId} AND g.slug = ${slug}
      AND (e.status = 'active' OR (e.status = 'suspended' AND e.kind = 'purchase'))
    ORDER BY bought DESC
    LIMIT 1
  `;
  if (!copy) return null;
  return copy.bought ? 'bought' : 'free';
}
