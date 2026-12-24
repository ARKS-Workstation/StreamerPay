import type { KeyedHash } from '@sp/domain';
import type postgres from 'postgres';

/** A streamer opening their dashboard, and all that is kept of it (plan 13). */
export interface Sighting {
  userId: string;
  at: Date;
  /** Null when no trusted proxy named their address. */
  ip: KeyedHash | null;
  /** `deviceHash` of this browser's device ID; null for a browser without one. */
  deviceHash: string | null;
}

/** New browsers and networks kept of one person in 24 hours: nobody has more, only a program. */
export const SIGHTINGS_PER_DAY = 50;

/**
 * Keeps the browser and the network a streamer opens their dashboard from. The checks for
 * self-purchases and invented referrals compare buyers with these (plan 7.1, 13): the IP hash
 * within 30 days, under the key version it was made with. Each is written once a day (UTC), at the
 * first visit of that day, however many pages follow; says how many rows it wrote.
 */
export async function recordSighting(
  sql: postgres.Sql,
  { userId, at, ip, deviceHash }: Sighting,
): Promise<number> {
  const written = await sql`
    INSERT INTO account_sightings (user_id, kind, value_hash, key_version, seen_at)
    SELECT ${userId}, seen.kind, seen.value_hash, seen.key_version, ${at}
    FROM (VALUES
      ('device', ${deviceHash}::text, NULL::smallint),
      ('ip', ${ip?.hash ?? null}::text, ${ip?.keyVersion ?? null}::smallint)
    ) AS seen (kind, value_hash, key_version)
    WHERE seen.value_hash IS NOT NULL AND (
      SELECT count(*) FROM account_sightings earlier
      WHERE earlier.user_id = ${userId}
        AND earlier.seen_at > ${at}::timestamptz - interval '24 hours'
    ) < ${SIGHTINGS_PER_DAY}
    ON CONFLICT DO NOTHING
  `;
  return written.count;
}
