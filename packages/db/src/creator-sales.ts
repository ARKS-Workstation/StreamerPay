import { isUuid } from '@sp/domain';
import type postgres from 'postgres';

import type { Attribution, AttributionReason } from './attribution';
import { ofItsOwner } from './codes';
import { moneyWentBack, type FraudKind } from './sale-corrections';

/**
 * The sales with a streamer's code as a founder looks through them, to credit one that we took for the
 * streamer's own purchase, to hold some that look odd, or to take back what was fraud (Creator Terms
 * 8.4, 8.6, 27.2). What it says of a buyer is for founders alone: never their name or address, and
 * what one of these sales has in common with others.
 */

export const SALE_VIEWS = ['credited', 'held', 'nobody'] as const;
/** Sales that count, those of them that a founder holds, and those that earn the streamer nothing. */
export type SaleView = (typeof SALE_VIEWS)[number];

export interface CreatorSale {
  id: string;
  game: string;
  paidAt: Date;
  code: string;
  codeSource: 'link' | 'typed' | 'none';
  attribution: Attribution;
  /** Why it earns them nothing: the signs, or the kind of fraud. */
  reasons: (AttributionReason | FraudKind)[];
  /** What the streamer has of it at the moment. */
  cents: bigint;
  /** A founder holds it, to look into it. */
  held: boolean;
  refunded: boolean;
  disputed: boolean;
  /** Of one that earns them nothing: it would not either if a founder credited it (`SaleNamed`). */
  back: boolean;
  /** Stripe called it risky, or a card network said that the card was stolen. */
  risky: boolean;
  stolen: boolean;
  /** Other sales of this streamer's, paid with the same card or from the same device. */
  sameCard: number;
  sameDevice: number;
}

type Sql = postgres.Sql | postgres.TransactionSql;
type Fragment = postgres.PendingQuery<postgres.Row[]>;

/** Of `orders o`: a founder holds it, to look into it. */
const isHeld = (sql: Sql): Fragment => sql`'place' = (
  SELECT h.action FROM hold_events h
  WHERE h.order_id = o.id AND h.creator_id IS NULL AND h.reason = 'fraud_review'
  ORDER BY h.created_at DESC, h.id DESC LIMIT 1
)`;

const inView = (sql: Sql, view: SaleView): Fragment =>
  ({
    credited: sql`o.attribution = 'credited'`,
    held: sql`o.attribution = 'credited' AND ${isHeld(sql)}`,
    nobody: sql`o.attribution IN ('self_purchase', 'fraud')`,
  })[view];

/** The paid orders with a streamer's code. */
const theirs = (sql: Sql, creatorId: string): Fragment => sql`
  orders o JOIN creator_codes k ON k.id = o.creator_code_id AND k.creator_id = ${creatorId}
    AND ${ofItsOwner(sql)}
`;

/** One view of them, the newest first, at most `limit` and older than the one with the ID `before`. */
export async function creatorSales(
  sql: Sql,
  creatorId: string,
  { view, before, limit }: { view: SaleView; before: string | null; limit: number },
): Promise<CreatorSale[]> {
  const past = before !== null && isUuid(before) ? before : null;
  const rows = await sql<(Omit<CreatorSale, 'cents' | 'back'> & { cents: string })[]>`
    WITH alike AS (
      SELECT o.id,
        CASE WHEN o.card_fingerprint IS NULL THEN 0
          ELSE count(*) OVER (PARTITION BY o.card_fingerprint) - 1 END::int AS card,
        CASE WHEN o.device_id IS NULL THEN 0
          ELSE count(*) OVER (PARTITION BY o.device_id) - 1 END::int AS device
      FROM ${theirs(sql, creatorId)} WHERE o.paid_at IS NOT NULL
    )
    SELECT o.id, g.title AS game, o.paid_at AS "paidAt", k.code, o.code_source AS "codeSource",
      o.attribution, coalesce(o.attribution_reasons, '{}') AS reasons, (
        SELECT coalesce(sum(e.amount_cents), 0) FROM ledger_entries e
        WHERE e.order_id = o.id AND e.account_type = 'creator' AND e.account_id = ${creatorId}
      )::text AS cents,
      ${isHeld(sql)} IS TRUE AS held, o.status = 'refunded' AS refunded, o.fraud_warned_at IS NOT NULL AS stolen,
      EXISTS (
        SELECT 1 FROM disputes d WHERE d.order_id = o.id AND d.second_payment_id IS NULL
          AND d.status NOT LIKE 'warning%'
      ) AS disputed,
      coalesce(o.radar_risk_level IN ('elevated', 'highest'), false) AS risky,
      alike.card AS "sameCard", alike.device AS "sameDevice"
    FROM ${theirs(sql, creatorId)}
    JOIN alike ON alike.id = o.id
    JOIN games g ON g.id = o.game_id
    WHERE ${inView(sql, view)} AND (${past}::uuid IS NULL
      OR (o.paid_at, o.id) < (SELECT p.paid_at, p.id FROM orders p WHERE p.id = ${past}))
    ORDER BY o.paid_at DESC, o.id DESC LIMIT ${limit}
  `;
  return Promise.all(
    rows.map(async ({ cents, ...row }) => ({
      ...row,
      cents: BigInt(cents),
      back: view === 'nobody' && (await moneyWentBack(sql, row.id)),
    })),
  );
}

/** How many there are in each view. */
export async function countCreatorSales(
  sql: Sql,
  creatorId: string,
): Promise<Record<SaleView, number>> {
  const [counts] = await sql<Record<SaleView, number>[]>`
    SELECT count(*) FILTER (WHERE ${inView(sql, 'credited')})::int AS credited,
      count(*) FILTER (WHERE ${inView(sql, 'held')})::int AS held,
      count(*) FILTER (WHERE ${inView(sql, 'nobody')})::int AS nobody
    FROM ${theirs(sql, creatorId)} WHERE o.paid_at IS NOT NULL
  `;
  return counts ?? { credited: 0, held: 0, nobody: 0 };
}
