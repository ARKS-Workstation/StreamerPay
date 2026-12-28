import type postgres from 'postgres';

import { HOLD_REASONS, type HoldReason } from './schema/ledger';

/**
 * Money that waits for a check (plan 5.6 Held, 13; Creator Terms 27). A hold is a row that places
 * it and, when it ends, a row that releases it: `hold_events` is never changed. What the holds that
 * stand do to a streamer's lines is in `balances.ts`.
 */

/** What a hold covers. */
export type HoldSubject =
  /** One line of the ledger. */
  | { entryId: string }
  /** An order: what everybody earns on it. */
  | { orderId: string }
  /** What one streamer earns on an order. */
  | { orderId: string; creatorId: string }
  /** A streamer's payouts: everything of theirs that has cleared, or will. */
  | { creatorId: string };

type Sql = postgres.Sql | postgres.TransactionSql;
type Fragment = postgres.PendingQuery<postgres.Row[]>;

/** Of `orders o`: what everybody earns on it is held for this reason. */
export const orderIsHeldFor = (sql: Sql, reason: HoldReason): Fragment => sql`coalesce((
  SELECT h.action = 'place' FROM hold_events h
  WHERE h.order_id = o.id AND h.creator_id IS NULL AND h.reason = ${reason}
  ORDER BY h.created_at DESC, h.id DESC LIMIT 1
), false)`;

/**
 * Of a line about a streamer's sale `orders o`, that its money is on hold: the sale, what the streamer
 * earns on it, or all that they do while we look into it. Until that ends it has not cleared (Creator
 * Terms 2.1 (l)). `line` and `creator` are the columns with the ID of the line and of the streamer.
 */
export const saleIsHeld = (
  sql: Sql,
  { line, creator }: { line: string; creator: string },
): Fragment => sql`EXISTS (
  SELECT 1 FROM (
    SELECT DISTINCT ON (h.ledger_entry_id, h.order_id, h.creator_id, h.reason) h.action
    FROM hold_events h
    WHERE (h.order_id = o.id AND (h.creator_id IS NULL OR h.creator_id = ${sql(creator)}))
      OR h.ledger_entry_id = ${sql(line)}
      OR (h.creator_id = ${sql(creator)} AND h.order_id IS NULL AND h.ledger_entry_id IS NULL
          AND h.reason = 'fraud_review')
    ORDER BY h.ledger_entry_id, h.order_id, h.creator_id, h.reason, h.created_at DESC, h.id DESC
  ) last WHERE last.action = 'place'
)`;

/**
 * Of `orders o`: a card network said that its card was probably stolen, and nobody has said since that
 * it was not. That is the bank, when it decides a dispute for us, or a founder, who let the sale go,
 * released the flag about it, or decided whose it is.
 */
export const probablyStolen = (sql: Sql): Fragment => sql`(
  o.fraud_warned_at IS NOT NULL
  AND NOT EXISTS (
    SELECT FROM disputes d
    WHERE d.order_id = o.id AND d.second_payment_id IS NULL AND d.status = 'won'
  )
  AND NOT EXISTS (
    SELECT FROM hold_events h
    WHERE h.order_id = o.id AND h.creator_id IS NULL AND h.reason = 'fraud_review'
      AND h.action = 'release' AND starts_with(h.actor, 'founder:')
      AND h.created_at >= o.fraud_warned_at
  )
  -- Its hold can go on for what a founder looks into about its streamer (releaseFlag).
  AND NOT EXISTS (
    SELECT FROM founder_queue_items q
    WHERE q.kind = 'fraud_flag' AND q.subject = 'order:' || o.id::text
      AND q.resolution = 'release' AND q.resolved_at >= o.fraud_warned_at
  )
  AND NOT EXISTS (SELECT FROM order_corrections c WHERE c.order_id = o.id)
)`;

export interface HoldChange {
  reason: HoldReason;
  /** `system:<job>` or `founder:<user id>`. */
  actor: string;
  now: Date;
}

/** Holds something. False when it was held for this reason already, and nothing was written. */
export const placeHold = (
  tx: postgres.TransactionSql,
  subject: HoldSubject,
  change: HoldChange,
): Promise<boolean> => record(tx, subject, change, 'place');

/** Ends a hold. False when none stood for this reason, and nothing was written. */
export const releaseHold = (
  tx: postgres.TransactionSql,
  subject: HoldSubject,
  change: HoldChange,
): Promise<boolean> => record(tx, subject, change, 'release');

async function record(
  tx: postgres.TransactionSql,
  subject: HoldSubject,
  { reason, actor, now }: HoldChange,
  action: 'place' | 'release',
): Promise<boolean> {
  const of = { entryId: null, orderId: null, creatorId: null, ...subject };
  // One change of a hold at a time, so that two jobs do not both place it.
  const name = `hold:${reason}:${of.entryId}:${of.orderId}:${of.creatorId}`;
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
  const is = (column: string, id: string | null) =>
    id === null ? tx`${tx(column)} IS NULL` : tx`${tx(column)} = ${id}`;
  const earlier = tx`
    FROM hold_events
    WHERE ${is('ledger_entry_id', of.entryId)} AND ${is('order_id', of.orderId)}
      AND ${is('creator_id', of.creatorId)} AND reason = ${reason}
  `;
  const [last] = await tx<{ action: string }[]>`
    SELECT action ${earlier} ORDER BY created_at DESC, id DESC LIMIT 1
  `;
  if ((last?.action ?? 'release') === action) return false;
  // Always after the change before it, whatever the caller's clock says: the last one counts.
  await tx`
    INSERT INTO hold_events (ledger_entry_id, order_id, creator_id, action, reason, actor, created_at)
    SELECT ${of.entryId}::uuid, ${of.orderId}::uuid, ${of.creatorId}::uuid, ${action}, ${reason},
           ${actor}, greatest(${now}::timestamptz, max(created_at) + interval '1 microsecond')
    ${earlier}
  `;
  return true;
}

/** A hold on a streamer's payouts that stands. */
export interface PayoutHold {
  reason: HoldReason;
  since: Date;
}

/** Why a streamer's payouts wait, the latest reason first. */
export async function payoutHolds(
  sql: postgres.Sql | postgres.TransactionSql,
  creatorId: string,
): Promise<PayoutHold[]> {
  const rows = await sql<{ reason: string; action: string; since: Date }[]>`
    SELECT DISTINCT ON (reason) reason, action, created_at AS since FROM hold_events
    WHERE creator_id = ${creatorId} AND order_id IS NULL AND ledger_entry_id IS NULL
    ORDER BY reason, created_at DESC, id DESC
  `;
  return rows
    .flatMap(({ reason, action, since }) => {
      const known = HOLD_REASONS.find((one) => one === reason);
      return known && action === 'place' ? [{ reason: known, since }] : [];
    })
    .sort((a, b) => b.since.getTime() - a.since.getTime());
}
