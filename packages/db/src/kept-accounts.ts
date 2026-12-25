import { normalizeEmail } from '@sp/domain';
import type postgres from 'postgres';

import { balances } from './balances';
import type { EvidenceRow, EvidenceSection } from './queue-kinds';

/**
 * Accounts that were closed while something was on its way to their owner: a streamer's last payout,
 * or a buyer's refund. We keep the address until it has arrived (policy 23.1; `unsettled` in
 * `closing.ts`) and write to it when something goes wrong, so what comes back from there is for a
 * founder, whatever it says and whatever a model makes of it.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

export interface KeptAccount {
  /** `users.id`. */
  id: string;
  closedAt: Date;
  /** Their streamer's account; null for one that only bought. */
  creatorId: string | null;
}

/** The closed accounts whose address this is, the last closed first; none for any other address. */
export async function keptAccounts(sql: Sql, address: string): Promise<KeptAccount[]> {
  let normalized: string;
  try {
    normalized = normalizeEmail(address);
  } catch {
    return [];
  }
  const accounts = await sql<KeptAccount[]>`
    SELECT u.id, u.deleted_at AS "closedAt", c.id AS "creatorId"
    FROM users u LEFT JOIN creators c ON c.user_id = u.id AND c.status = 'closed'
    WHERE u.deleted_at IS NOT NULL AND u.email_normalized = ${normalized}
    ORDER BY u.deleted_at DESC, u.id
  `;
  return [...accounts];
}

const LAST_PAYOUT = {
  included: 'In a batch that waits for approval',
  exported: 'On its way to their bank',
  paid: 'Paid',
  failed: 'Not paid: it was not sent, or it came back',
} as const;

const OPEN_ORDER = {
  failed: 'A refund did not reach them, so the money is with us',
  refund: 'A refund is on its way to them',
  dispute: 'Their bank is looking into the payment',
  payment: 'The payment is not settled yet',
} as const;

const row = (label: string, text: string): EvidenceRow => ({ label, value: { text } });

/** What is on its way to whoever has this address, for the founder who reads what they wrote. */
export async function keptEvidence(
  sql: Sql,
  address: string,
  now: Date,
): Promise<EvidenceSection[]> {
  const sections: EvidenceSection[] = [];
  for (const account of await keptAccounts(sql, address)) {
    const rows = [
      ...(account.creatorId ? await owedTo(sql, account.creatorId, now) : []),
      ...(await openOrders(sql, account.id)),
    ];
    sections.push({
      heading: 'Their closed account',
      text: 'We keep their address while something is on its way to them. What they write may be about that.',
      rows: [{ label: 'Closed', value: { at: account.closedAt.toISOString() } }, ...rows],
    });
  }
  return sections;
}

/** What a closed streamer has not been paid yet, and what became of their last payout. */
async function owedTo(sql: Sql, creatorId: string, now: Date): Promise<EvidenceRow[]> {
  const [streamer] = await sql<{ handle: string }[]>`
    SELECT handle FROM creators WHERE id = ${creatorId}
  `;
  const [last] = await sql<{ status: keyof typeof LAST_PAYOUT }[]>`
    SELECT status FROM payouts WHERE creator_id = ${creatorId}
    ORDER BY created_at DESC, id DESC LIMIT 1
  `;
  const money = await balances(sql, creatorId, now);
  const { pendingCents, clearedCents, heldCents, reservedCents, inPayoutCents } = money;
  const owed = pendingCents + clearedCents + heldCents + reservedCents + inPayoutCents;
  return [
    { label: 'Streamer', value: { creator: creatorId, text: streamer?.handle ?? creatorId } },
    { label: 'We owe them', value: { cents: Number(owed) } },
    ...(last ? [row('Last payout', LAST_PAYOUT[last.status])] : []),
  ];
}

/** What a deleted buyer still waits for. */
async function openOrders(sql: Sql, userId: string): Promise<EvidenceRow[]> {
  const orders = await sql<
    { id: string; game: string; paidAt: Date; waits: keyof typeof OPEN_ORDER }[]
  >`
    SELECT o.id, g.title AS game, o.paid_at AS "paidAt",
           CASE WHEN last.status = 'failed' THEN 'failed'
                WHEN last.status IN ('requested', 'pending') THEN 'refund'
                WHEN o.status = 'disputed' THEN 'dispute' ELSE 'payment' END AS waits
    FROM orders o JOIN games g ON g.id = o.game_id
    LEFT JOIN LATERAL (
      SELECT status FROM refunds r WHERE r.order_id = o.id ORDER BY created_at DESC, id DESC LIMIT 1
    ) last ON true
    WHERE o.buyer_user_id = ${userId} AND o.paid_at IS NOT NULL
      AND (last.status = 'failed' OR order_is_open(o.id))
    ORDER BY o.paid_at DESC, o.id DESC LIMIT 5
  `;
  return orders.flatMap(({ id, game, paidAt, waits }) => [
    { label: game, value: { at: paidAt.toISOString() } },
    row('Waits for', OPEN_ORDER[waits]),
    { label: 'Order', value: { code: id } },
  ]);
}
