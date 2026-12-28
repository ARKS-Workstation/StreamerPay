import { LIVE_NOW_MOST, PROVEN_SELLER_MIN_CENTS } from '@sp/config';
import { type BuyerTraits, channelPageUrl, salesToDifferentBuyers, streamerName } from '@sp/domain';
import type postgres from 'postgres';

import { simplifiedAddress } from './accounts';
import { isShare } from './balances';
import { hasPage } from './codes';
import { dashboardSettings, saveDashboardSetting } from './dashboard-settings';
import { saleIsHeld } from './holds';
import { NAMED } from './missing-links';
import { pagePartDown } from './page-takedowns';
import type { LicenceKind } from './licences';
import { mayFollow, type ReleaseChannel } from './releases';
import { showsItsGame } from './streams';

/**
 * What a proven seller gets (plan 9.11, P16, T45; Creator Terms 22.3): early builds, and a place
 * under "Live now" on a game's page while they are live with it. Both only if they ask.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** The milestone: they are one from then on, whatever comes of a sale later. */
export const PROVEN_SELLER_EVENT = 'creator.proven_seller';

/** SQL that is true for a streamer (a row of `creators`, under that name) who is a proven seller. */
const isProven = (sql: Sql) => sql`EXISTS (
  SELECT FROM funnel_events WHERE subject_id = creators.id AND event = ${PROVEN_SELLER_EVENT}
)`;

/** What a look at everybody did. */
export interface ProvenSellers {
  /** Who became one just now. */
  proven: number;
  /** The streamers who could not be looked at; the next run tries them again. */
  failed: { creatorId: string; error: unknown }[];
}

/**
 * Makes proven sellers of the streamers who have come to it by now, each in a transaction of its own. It
 * goes by what is there and not by what has just happened: a sale that is let go, or that a bank gives
 * back to us, counts from then on like one that clears.
 */
export async function proveSellers(sql: postgres.Sql, now: Date): Promise<ProvenSellers> {
  // Whatever their cleared sales have left them, on hold or not, and whoever bought: all who may be one.
  const due = await sql<{ creatorId: string }[]>`
    SELECT creators.id AS "creatorId" FROM creators
    JOIN ledger_entries e ON e.account_type = 'creator' AND e.account_id = creators.id
    JOIN orders o ON o.id = e.order_id AND o.cleared_at IS NOT NULL
    WHERE creators.status <> 'closed' AND NOT ${isProven(sql)} AND NOT ${isShare(sql, 'e')}
    GROUP BY creators.id HAVING sum(e.amount_cents) >= ${PROVEN_SELLER_MIN_CENTS}
    ORDER BY creators.id
  `;
  const run: ProvenSellers = { proven: 0, failed: [] };
  for (const { creatorId } of due) {
    try {
      if (await sql.begin((tx) => proveSeller(tx, creatorId, now))) run.proven += 1;
    } catch (error) {
      run.failed.push({ creatorId, error });
    }
  }
  return run;
}

/**
 * Makes a streamer a proven seller once they have the commission for it (P16): what is left to them
 * of their sales that cleared, the launch boost with it, as long as their buyers are different
 * people. A share in the sale of somebody they invited is no commission (Creator Terms 36.1), and
 * money that is on hold has not cleared (2.1 (l)). Whether they became one now.
 */
export async function proveSeller(
  tx: postgres.TransactionSql,
  creatorId: string,
  now: Date,
): Promise<boolean> {
  const [creator] = await tx<{ proven: boolean }[]>`
    SELECT ${isProven(tx)} AS proven FROM creators WHERE id = ${creatorId} AND status <> 'closed'
    FOR NO KEY UPDATE
  `;
  if (!creator || creator.proven) return false;
  const sales = await tx<(BuyerTraits & { cents: string })[]>`
    SELECT o.buyer_user_id AS "accountId", ${simplifiedAddress(tx, 'u')} AS email,
      o.card_fingerprint AS "cardFingerprint", o.device_id AS "deviceHash",
      sum(e.amount_cents)::text AS cents
    FROM ledger_entries e
    JOIN orders o ON o.id = e.order_id AND o.cleared_at IS NOT NULL
    JOIN users u ON u.id = o.buyer_user_id
    WHERE e.account_type = 'creator' AND e.account_id = ${creatorId} AND NOT ${isShare(tx, 'e')}
      AND NOT ${saleIsHeld(tx, { line: 'e.id', creator: 'e.account_id' })}
    GROUP BY o.id, u.id HAVING sum(e.amount_cents) > 0
    ORDER BY o.cleared_at, o.id
  `;
  const earned = salesToDifferentBuyers(sales).reduce((sum, { cents }) => sum + BigInt(cents), 0n);
  if (earned < PROVEN_SELLER_MIN_CENTS) return false;
  const proved = await tx`
    INSERT INTO funnel_events (subject_id, event, occurred_at, source)
    VALUES (${creatorId}, ${PROVEN_SELLER_EVENT}, ${now}, 'clearing') ON CONFLICT DO NOTHING
  `;
  return proved.count > 0;
}

export type Perk = 'earlyBuilds' | 'liveNow';

/** What the perks card of a streamer's Tools page shows (design 7.2). */
export interface Perks extends Record<Perk, boolean> {
  /** Whether they are a proven seller. Without that the card says how to become one. */
  proven: boolean;
  /** Whether their channel is at full tier, which "Live now" takes (plan 9.2). */
  fullTier: boolean;
}

export async function creatorPerks(sql: Sql, creatorId: string): Promise<Perks> {
  const [creator] = await sql<Pick<Perks, 'proven' | 'fullTier'>[]>`
    SELECT ${isProven(sql)} AS proven, tier = 'full' AS "fullTier" FROM creators
    WHERE id = ${creatorId}
  `;
  const { earlyBuilds, liveNow } = await dashboardSettings(sql, creatorId);
  return { proven: false, fullTier: false, ...creator, earlyBuilds, liveNow };
}

/**
 * Switches a perk on or off. Off always works; on only for who can have it, and otherwise nothing
 * is saved: `locked` for who is no proven seller, `limited` for "Live now" without full tier.
 */
export async function savePerk(
  sql: Sql,
  creatorId: string,
  perk: Perk,
  on: boolean,
  now: Date,
): Promise<'saved' | 'locked' | 'limited'> {
  if (on) {
    const { proven, fullTier } = await creatorPerks(sql, creatorId);
    if (!proven) return 'locked';
    if (perk === 'liveNow' && !fullTier) return 'limited';
  }
  await saveDashboardSetting(sql, creatorId, perk, on, now);
  return 'saved';
}

/**
 * Whether a licence gets the releases of a channel (plan 8.2, 9.11). Early builds come with the
 * creator copy of a proven seller who asked for them, and stop when they switch them off.
 */
export async function followsChannel(
  sql: Sql,
  { entitlementId, kind }: { entitlementId: string; kind: LicenceKind },
  channel: ReleaseChannel,
): Promise<boolean> {
  if (!mayFollow(kind, channel)) return false;
  if (channel !== 'early') return true;
  const [asked] = await sql`
    SELECT 1 FROM entitlements e
    JOIN creators ON creators.user_id = e.user_id AND creators.status IN ('active', 'paused')
    JOIN dashboard_settings s ON s.creator_id = creators.id AND s.early_builds
    WHERE e.id = ${entitlementId} AND ${isProven(sql)}
  `;
  return asked !== undefined;
}

/** A streamer under "Live now" on a game's page (design 7.3). */
export interface LiveSeller {
  handle: string;
  /** Their channel's name. */
  name: string;
  platform: 'twitch' | 'youtube';
  /** Their channel's own page. It never applies their code. */
  url: string;
  /** Whether their page has a picture (`/c/<handle>/avatar`). */
  hasPicture: boolean;
}

/**
 * The proven sellers who are live with a game and asked to be shown, the last to begin first, each
 * once (plan 9.11). Only at full tier (9.2), and only while they have a page of their own: a
 * streamer whose page is down is not shown here either.
 */
export async function liveSellers(sql: Sql, slug: string): Promise<LiveSeller[]> {
  const sellers = await sql<
    {
      handle: string;
      platform: 'twitch' | 'youtube';
      platformChannelId: string;
      login: string | null;
      displayName: string | null;
      hasPicture: boolean;
    }[]
  >`
    WITH showing AS (
      SELECT streams.creator_id, streams.platform, streams.platform_channel_id AS channel,
             streams.started_at
      FROM streams JOIN games g ON g.id = streams.game_id
      JOIN live_status l
        ON l.creator_id = streams.creator_id AND l.platform = streams.platform AND l.is_live
      WHERE g.slug = ${slug} AND ${showsItsGame(sql)}
      UNION ALL
      SELECT videos.creator_id, videos.platform, b.channel_id, b.started_at
      FROM youtube_broadcasts b
      JOIN videos ON videos.platform = 'youtube' AND videos.platform_video_id = b.platform_video_id
      JOIN games g ON g.id = videos.game_id
      WHERE g.slug = ${slug} AND b.started_at IS NOT NULL AND b.missed_at IS NULL
        -- YouTube says no category. A description often names a game that they play some other time.
        AND EXISTS (
          SELECT FROM jsonb_array_elements(videos.evidence->'seen') AS reason
          WHERE reason->>'by' = ANY (${NAMED}) AND reason->>'game' = ${slug}
        )
    ), sellers AS (
      SELECT DISTINCT ON (creators.id) creators.handle, ch.platform,
             ch.platform_channel_id AS "platformChannelId", ch.login,
             ch.display_name AS "displayName", showing.started_at,
             NOT ${pagePartDown(sql, 'picture')} AND EXISTS (
               SELECT FROM channels p WHERE p.creator_id = creators.id AND p.avatar_url IS NOT NULL
             ) AS "hasPicture"
      FROM showing JOIN creators ON creators.id = showing.creator_id
      JOIN dashboard_settings s ON s.creator_id = creators.id AND s.live_now
      JOIN channels ch ON ch.creator_id = creators.id AND ch.platform = showing.platform
        AND ch.platform_channel_id = showing.channel
      WHERE creators.tier = 'full' AND ${isProven(sql)} AND ${hasPage(sql)}
      ORDER BY creators.id, showing.started_at DESC
    )
    SELECT * FROM sellers ORDER BY started_at DESC, handle LIMIT ${LIVE_NOW_MOST}
  `;
  return sellers.flatMap(({ handle, platform, hasPicture, ...channel }) => {
    const url = channelPageUrl({ platform, ...channel });
    return url
      ? [{ handle, name: streamerName([channel], handle), platform, url, hasPicture }]
      : [];
  });
}
