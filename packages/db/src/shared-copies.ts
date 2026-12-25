import { SHARED_COPY_DEVICES } from '@sp/config';
import type postgres from 'postgres';

/** A copy that can be played on more computers than one person has. */
export interface SharedCopy {
  licenceId: string;
  userId: string;
  game: string;
  /** Installs with a licence token that has not run out, removed devices among them. */
  devices: number;
}

/**
 * The copies that look shared (plan 13, "Licence sharing"), the worst first and `limit` at most. Only
 * three devices are active at a time, but one that was removed plays on without a connection until
 * its token runs out, so it counts as `refundPlay` counts it. What to do about it is for a founder,
 * on the person's page (Game Licence 8.1 (b), 14.2).
 */
export async function sharedCopies(
  sql: postgres.Sql,
  { now = new Date(), limit = 50 }: { now?: Date; limit?: number } = {},
): Promise<SharedCopy[]> {
  const copies = await sql<SharedCopy[]>`
    SELECT e.id AS "licenceId", e.user_id AS "userId", g.title AS game, held.devices
    FROM (SELECT entitlement_id, count(DISTINCT install_id)::int AS devices FROM licence_tokens
          WHERE expires_at > ${now} GROUP BY entitlement_id
          HAVING count(DISTINCT install_id) > ${SHARED_COPY_DEVICES}) AS held
    JOIN entitlements e ON e.id = held.entitlement_id AND e.status <> 'revoked'
    JOIN games g ON g.id = e.game_id
    ORDER BY held.devices DESC, e.id LIMIT ${limit}
  `;
  return [...copies];
}
