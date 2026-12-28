import type postgres from 'postgres';

import type { LineState } from './balances';
import { PROVEN_SELLER_EVENT } from './perks';
import { shownLineStates } from './shown-money';

/**
 * What a streamer has reached (plan 11.7, 12.2; design 6.2, 7.2 "Milestone card and Unlocks list").
 * Each is recorded by what brings it about, as a stage of the funnel; that their invites are
 * unlocked is on the streamer themself. A milestone that comes later is one more line in `EVENTS`,
 * and shows as soon as its event is there.
 */
const EVENTS = {
  code: 'creator.code_issued',
  link_live: 'creator.link_live',
  first_sale: 'creator.first_sale',
  first_sale_cleared: 'creator.first_sale_cleared',
  first_payout: 'creator.first_payout_paid',
  proven_seller: PROVEN_SELLER_EVENT,
} as const;

/** In the order that they usually come. */
export const MILESTONES = [
  'code',
  'link_live',
  'invites',
  'first_sale',
  'first_sale_cleared',
  'first_payout',
  'proven_seller',
] as const;
export type MilestoneName = (typeof MILESTONES)[number];

export interface Milestone {
  name: MilestoneName;
  at: Date;
  /**
   * They have not seen its card, and their account works, so now is the time for it. The code has
   * none: it was revealed as they signed up. Nor has whatever they reached before they closed their
   * account, if they have come back since.
   */
  fresh: boolean;
}

type Sql = postgres.Sql | postgres.TransactionSql;

/** Everything a streamer has reached, the latest first. */
export async function creatorMilestones(sql: Sql, creatorId: string): Promise<Milestone[]> {
  const rows = await sql<Milestone[]>`
    WITH reached AS (
      SELECT named.name, min(e.occurred_at) AS at
      FROM funnel_events e
      JOIN unnest(${Object.keys(EVENTS)}::text[], ${Object.values(EVENTS)}::text[])
        AS named (name, event) ON named.event = e.event
      WHERE e.subject_id = ${creatorId} GROUP BY named.name
      UNION ALL
      SELECT 'invites', invite_unlocked_at FROM creators
      WHERE id = ${creatorId} AND invite_unlocked_at IS NOT NULL
    )
    SELECT reached.name, reached.at,
      reached.name <> 'code' AND c.status IN ('active', 'paused')
        AND reached.name <> ALL (coalesce(s.milestones_shown, '{}'))
        AND reached.at > coalesce(
          (SELECT max(reopened_at) FROM creator_closures WHERE creator_id = c.id), '-infinity'
        ) AS fresh
    FROM reached JOIN creators c ON c.id = ${creatorId}
    LEFT JOIN dashboard_settings s ON s.creator_id = c.id
    ORDER BY reached.at DESC, array_position(${[...MILESTONES]}::text[], reached.name) DESC
  `;
  return rows.map((row) => ({ ...row }));
}

/** Notes that a streamer has seen the cards of these. Any other milestone stays as it is. */
export async function markMilestonesShown(
  sql: Sql,
  creatorId: string,
  names: readonly MilestoneName[],
  now: Date,
): Promise<void> {
  await sql`
    INSERT INTO dashboard_settings (creator_id, milestones_shown, updated_at)
    VALUES (${creatorId}, ${[...names]}::text[], ${now})
    ON CONFLICT (creator_id) DO UPDATE SET milestones_shown = ARRAY(
      SELECT DISTINCT unnest(dashboard_settings.milestones_shown || excluded.milestones_shown)
      ORDER BY 1
    )
  `;
}

/** The money that a milestone is about, as it stands now. */
export interface MilestoneMoney {
  cents: bigint;
  /** When it clears, for a first sale that is pending; null for money that is theirs. */
  clearsAt: Date | null;
}

const THEIRS: readonly LineState[] = ['cleared', 'reserved', 'in_payout', 'paid'];

/**
 * What a milestone came to for the streamer: their first sale while it is pending, the first one
 * that cleared with its boost, or their first payout. Null for a milestone without money, and once
 * the money is not what the card would say: the sale was refunded, is on hold, or has cleared.
 */
export async function milestoneMoney(
  sql: Sql,
  { creatorId, name, now }: { creatorId: string; name: MilestoneName; now: Date },
): Promise<MilestoneMoney | null> {
  if (name === 'first_payout') {
    const [payout] = await sql<{ cents: string }[]>`
      SELECT amount_cents::text AS cents FROM payouts
      WHERE creator_id = ${creatorId} AND status = 'paid' ORDER BY paid_at, id LIMIT 1
    `;
    return payout ? { cents: BigInt(payout.cents), clearsAt: null } : null;
  }
  if (name !== 'first_sale' && name !== 'first_sale_cleared') return null;
  const first = name === 'first_sale';
  const { lines } = await shownLineStates(sql, creatorId, now);
  // A sale comes to all that it brought them: the commission, its boost, and what took them back.
  const [sale] = await sql<{ cents: string; clearsAt: Date; state: LineState }[]>`
    WITH ${lines}, sales AS (
      SELECT DISTINCT ON (order_id) order_id, state, available_at,
        sum(amount_cents) OVER (PARTITION BY order_id) AS cents
      FROM line_states ORDER BY order_id, line <> 'commission', created_at DESC, id DESC
    )
    SELECT state, available_at AS "clearsAt", cents::text AS cents FROM sales
    WHERE order_id IN (SELECT order_id FROM line_states WHERE line = 'commission')
      AND (${first} OR (state = ANY (${[...THEIRS]}::text[]) AND cents > 0))
    ORDER BY available_at, order_id LIMIT 1
  `;
  if (!sale || (first && sale.state !== 'pending')) return null;
  return { cents: BigInt(sale.cents), clearsAt: first ? sale.clearsAt : null };
}
