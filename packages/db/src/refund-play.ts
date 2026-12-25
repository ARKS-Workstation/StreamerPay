import type { RefundOrder } from '@sp/domain';
import type postgres from 'postgres';

import { minutesIn } from './play';

/** The part of an order that the refund rules ask the game's records about (plan 6.6). */
export type RefundPlay = Pick<
  RefundOrder,
  'activated' | 'played' | 'refusedMinutes' | 'offlineDevices'
>;

/**
 * What `refundEligibility` (`@sp/domain`) needs to know about the play of a licence, all of it from
 * one moment. The minutes are split where the buyer asked for the refund, if they have done so
 * before.
 *
 * - A device can play offline until its last licence token runs out, even if it was removed
 *   meanwhile: a game without a connection cannot know that.
 * - It was last seen for this licence when it got that token, if it plays under another one now.
 * - A session of which no minute counted says nothing about how long somebody played, only that they
 *   did: by a clock that ran ahead or behind, or twice in the same hour. All of that is in
 *   `refusedMinutes`, whenever it came, since nobody knows when it was.
 */
export async function refundPlay(
  sql: postgres.Sql | postgres.TransactionSql,
  entitlementId: string,
  askedAt: Date | null,
  now: Date = new Date(),
): Promise<RefundPlay> {
  const askedMinute = askedAt && Math.floor(askedAt.getTime() / 60_000);
  const [found] = await sql<
    {
      activated: boolean;
      told: boolean;
      total: number;
      before: number;
      refused: number;
      devices: { installId: string; lastSeen: string }[];
    }[]
  >`
    WITH held AS (
      SELECT t.install_id, max(t.expires_at) AS good_until,
             coalesce(max(d.last_seen), max(t.issued_at)) AS last_seen
      FROM licence_tokens t
      LEFT JOIN devices d ON d.install_id = t.install_id AND d.entitlement_id = t.entitlement_id
      WHERE t.entitlement_id = ${entitlementId}
      GROUP BY t.install_id
    ), play AS (
      SELECT range_agg(covered) FILTER (
               WHERE NOT isempty(covered) OR (isempty(claimed_ahead) AND refused_minutes = 0)
             ) AS minutes,
             coalesce(sum(refused_minutes), 0) AS refused,
             range_agg(claimed_ahead) AS ahead
      FROM play_sessions WHERE entitlement_id = ${entitlementId}
    )
    SELECT EXISTS (SELECT FROM held) AS activated,
           minutes IS NOT NULL AS told,
           ${minutesIn(sql, sql`minutes`)} AS total,
           ${minutesIn(
             sql,
             sql`minutes * int4multirange(int4range(NULL, ${askedMinute}::int))`,
           )} AS before,
           LEAST(refused + ${minutesIn(sql, sql`ahead`)}, 1000000)::int AS refused,
           (SELECT coalesce(json_agg(json_build_object('installId', install_id,
                                                       'lastSeen', last_seen)
                                     ORDER BY install_id), '[]')
            FROM held WHERE good_until > ${now}) AS devices
    FROM play
  `;
  const { activated = false, told = false, total = 0, before = 0, devices = [] } = found ?? {};
  return {
    activated,
    played: told ? { before, since: total - before } : null,
    refusedMinutes: found?.refused ?? 0,
    offlineDevices: devices.map(({ installId, lastSeen }) => ({
      installId,
      lastSeen: new Date(lastSeen),
    })),
  };
}
