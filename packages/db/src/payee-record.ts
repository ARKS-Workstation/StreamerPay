import type postgres from 'postgres';

import { placeHold, releaseHold } from './holds';

/** A payee's name as a founder checks it (plan 7.4, Creator Terms 16.5), for the founder queue. */

type Sql = postgres.Sql | postgres.TransactionSql;

/** Whose name a founder is asked about. */
export async function payeeToCheck(
  sql: Sql,
  profileId: string,
): Promise<{ creatorId: string; handle: string; name: string; country: string } | null> {
  const [row] = await sql<{ creatorId: string; handle: string; name: string; country: string }[]>`
    SELECT p.creator_id AS "creatorId", c.handle, p.payout_name AS name, p.country
    FROM payout_profiles p JOIN creators c ON c.id = p.creator_id WHERE p.id = ${profileId}
  `;
  return row ? { ...row } : null;
}

/** How many payees wait for a founder to check their name: nobody is paid before that. */
export async function payeesToCheck(sql: Sql): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM founder_queue_items
    WHERE kind = 'payee_check' AND status = 'open'
  `;
  return row?.count ?? 0;
}

/**
 * What a founder found about a payee's name (16.5). Somebody else, and they can be paid. The one on
 * the list, or we cannot tell: their payouts are held, and `tellHeldPayees` tells them.
 */
export async function decidePayee(
  tx: postgres.TransactionSql,
  input: { profileId: string; listed: boolean; actor: string; now: Date },
): Promise<void> {
  const { profileId, listed, actor, now } = input;
  const payee = await payeeToCheck(tx, profileId);
  if (!payee) return;
  const { creatorId } = payee;
  await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
  const change = { reason: 'sanctions_match', actor, now } as const;
  if (listed) {
    await placeHold(tx, { creatorId }, change);
    return;
  }
  await tx`
    UPDATE payout_profiles SET sanctions_checked_at = ${now}
    WHERE id = ${profileId} AND sanctions_checked_at IS NULL
  `;
  await releaseHold(tx, { creatorId }, change);
}
