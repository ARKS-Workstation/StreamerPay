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
