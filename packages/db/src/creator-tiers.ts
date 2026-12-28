import { tierVerdict, type TierVerdict } from '@sp/domain';
import type postgres from 'postgres';

/**
 * The tier of new streamers (plan 9.2, migration 0059). Everyone signs up as `limited`, and a
 * channel's `tier_due_at` says when Twitch or YouTube is next asked whether it makes its streamer
 * `full`. Nothing here makes anyone `limited`: that is up to whoever finds a sign of fraud, and
 * setting `tier_due_at` once it turned out to be none asks anew. What the platform says of a
 * channel's age and its videos is used for the answer and not stored.
 */

type Sql = postgres.Sql | postgres.TransactionSql;
type Platform = 'twitch' | 'youtube';

const DAY = 86_400_000;

/** Of a flag `q`: it is about a streamer `c`, or a code of theirs since it is theirs. */
const aboutThem = (sql: Sql) => sql`
  q.kind = 'fraud_flag' AND (q.subject = 'creator:' || c.id::text OR q.subject IN (
    SELECT 'code:' || code.id::text FROM creator_codes code
    WHERE code.creator_id = c.id AND (code.owned_since IS NULL OR q.created_at >= code.owned_since)
  ))
`;

/**
 * A founder confirmed a sign of fraud about a streamer `c`, and none has released one about them since:
 * that settles whatever came before it (`clearFlags`).
 */
export const foundFraud = (sql: Sql) => sql`EXISTS (
  SELECT 1 FROM founder_queue_items q
  WHERE ${aboutThem(sql)} AND q.resolution = 'confirm' AND NOT EXISTS (
    SELECT 1 FROM founder_queue_items since
    WHERE since.kind = 'fraud_flag' AND since.subject = 'creator:' || c.id::text
      AND since.resolution = 'release' AND since.resolved_at > q.resolved_at
  )
)`;

/** A sign of fraud about a streamer `c` that no founder found to be nothing. */
const suspected = (sql: Sql) => sql`(${foundFraud(sql)} OR EXISTS (
  SELECT 1 FROM founder_queue_items q WHERE ${aboutThem(sql)} AND q.status = 'open'
))`;

/**
 * That we may ask about a channel `ch`: Twitch's owners can disconnect us there, which ends all we do
 * with their channel (Privacy Policy 14.12).
 */
const connected = (sql: Sql) => sql`(ch.platform <> 'twitch' OR EXISTS (
  SELECT FROM eventsub_subscriptions s
  WHERE s.twitch_user_id = ch.platform_channel_id AND s.type = 'stream.online' AND s.wanted
))`;

/** The channels to ask the platform about by now, the longest due first. */
export async function dueTiers(
  sql: Sql,
  { platform, now, limit }: { platform: Platform; now: Date; limit: number },
): Promise<string[]> {
  const due = await sql<{ channelId: string }[]>`
    SELECT ch.platform_channel_id AS "channelId"
    FROM channels ch
    JOIN creators c ON c.id = ch.creator_id AND c.tier = 'limited' AND c.status <> 'closed'
    WHERE ch.platform = ${platform} AND ch.tier_due_at <= ${now} AND ${connected(sql)}
    ORDER BY ch.tier_due_at, ch.id
    LIMIT ${limit}
  `;
  return due.map(({ channelId }) => channelId);
}

/** What the platform said of a channel at `at`. */
export interface ChannelLook {
  platform: Platform;
  channelId: string;
  /** When it was made; null when the platform does not show it. */
  madeAt: Date | null;
  /** When its latest video was published; null when it shows none. */
  lastVideoAt: Date | null;
  /** Whether it shows all that the channel published. */
  showsAll: boolean;
  at: Date;
}

/**
 * Gives a streamer the tier their channel makes, going by what the platform says, by the streams
 * we have seen ourselves, and by the fraud flags about them. Null when there is nothing to answer
 * any more: the channel or the account is gone, or another run was quicker.
 */
export function settleTier(sql: postgres.Sql, look: ChannelLook): Promise<TierVerdict | null> {
  const { platform, channelId, madeAt, lastVideoAt, showsAll, at } = look;
  return sql.begin(async (tx) => {
    // The streamer is held first, as a sign-in does, and only then is the rest read.
    const [channel] = await tx<{ id: string; creatorId: string; provedAt: Date }[]>`
      SELECT ch.id, c.id AS "creatorId", ch.verified_at AS "provedAt"
      FROM channels ch JOIN creators c ON c.id = ch.creator_id AND c.status <> 'closed'
      WHERE ch.platform = ${platform} AND ch.platform_channel_id = ${channelId}
        AND ch.tier_due_at <= ${at}
      FOR NO KEY UPDATE OF c, ch
    `;
    if (!channel) return null;
    const { id, creatorId, provedAt } = channel;
    const [ours] = await tx<{ seenAt: Date | null; fraud: boolean }[]>`
      SELECT (
        -- On YouTube a notice alone can write the status, so only a live one says something.
        SELECT CASE WHEN l.is_live THEN ${at} WHEN l.platform = 'twitch' THEN l.since END
        FROM live_status l WHERE l.creator_id = c.id AND l.platform = ${platform}
      ) AS "seenAt", c.status = 'suspended' OR ${suspected(tx)} AS fraud
      FROM creators c WHERE c.id = ${creatorId}
    `;
    const seen = [lastVideoAt, ours?.seenAt].filter((date) => date instanceof Date);
    const verdict = tierVerdict(
      {
        ...{ provedAt, madeAt, showsAll, fraud: ours?.fraud ?? false },
        activeAt: seen.length > 0 ? new Date(Math.max(...seen.map(Number))) : null,
      },
      at,
    );
    if (verdict === 'full') {
      await tx`UPDATE creators SET tier = 'full' WHERE id = ${creatorId} AND tier = 'limited'`;
    }
    const nextAt = verdict === 'open' ? new Date(at.getTime() + DAY) : null;
    await tx`
      UPDATE channels SET tier_due_at = ${nextAt}, tier_waiting_since = NULL WHERE id = ${id}
    `;
    return verdict;
  });
}

/**
 * The platform did not answer about these channels at `at`. It is asked again after a minute, and
 * then after half the time it has not answered for: once an hour at least.
 */
export async function tierUnanswered(
  sql: Sql,
  { platform, channelIds, at }: { platform: Platform; channelIds: readonly string[]; at: Date },
): Promise<void> {
  await sql`
    UPDATE channels
    SET tier_waiting_since = coalesce(tier_waiting_since, ${at}),
        tier_due_at = ${at}::timestamptz + least(interval '1 hour', greatest(interval '1 minute',
          (${at}::timestamptz - coalesce(tier_waiting_since, ${at})) / 2))
    WHERE platform = ${platform} AND platform_channel_id = ANY (${[...channelIds]})
      AND tier_due_at <= ${at}
  `;
}

/** How many streamers the platform has given no answer about since before `before`. */
export async function tiersWaiting(
  sql: Sql,
  { platform, before }: { platform: Platform; before: Date },
): Promise<{ waiting: number; since: Date | null }> {
  const [row] = await sql<{ waiting: number; since: Date | null }[]>`
    SELECT count(DISTINCT c.id)::int AS waiting, min(ch.tier_waiting_since) AS since
    FROM channels ch
    JOIN creators c ON c.id = ch.creator_id AND c.tier = 'limited' AND c.status <> 'closed'
    WHERE ch.platform = ${platform} AND ch.tier_due_at IS NOT NULL
      AND ch.tier_waiting_since < ${before} AND ${connected(sql)}
  `;
  return row ?? { waiting: 0, since: null };
}

/**
 * Makes a limited streamer a full one, once they are active and a sale of theirs has cleared (plan
 * 9.2, Creator Terms 5.5), whatever their channel says. Whichever of the two comes second calls this,
 * in its transaction, which holds the streamer. A sign of fraud is for a founder to settle first.
 * Whether it did.
 */
export async function raiseTier(tx: postgres.TransactionSql, creatorId: string): Promise<boolean> {
  const raised = await tx`
    UPDATE creators c SET tier = 'full'
    WHERE id = ${creatorId} AND tier = 'limited' AND activated_at IS NOT NULL
      AND status IN ('active', 'paused')
      AND EXISTS (
        SELECT 1 FROM funnel_events
        WHERE subject_id = c.id AND event = 'creator.first_sale_cleared'
      )
      AND NOT ${suspected(tx)}
  `;
  return raised.count > 0;
}
