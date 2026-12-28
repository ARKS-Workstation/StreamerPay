import { RECAP, terms } from '@sp/config';
import { QUICK_LOOKS, sendPolicy } from '@sp/domain';
import type postgres from 'postgres';

import { contentSales } from './content-sales';
import { isCreatorLive } from './dashboard-settings';
import { couldSell } from './games';
import { queueMessage, type TransactionalQueue } from './messages';
import { giveLinksToRecap } from './missing-links';
import { shownLineStates } from './shown-money';
import { gamesSeen } from './stream-game';
import { RECAP_DELAY_MINUTES, takeFollowup } from './streams';
import { recipientState } from './suppressions';
import { isDoubtful } from './videos';

/**
 * The recap an hour after a stream of theirs, or once we have found a new video (plan 9.10, T42,
 * P31): what it sold and what that brings them, beside their last streams. `recaps` says that there
 * is one. What it says is counted from the ledger each time it is read (`streamerRecaps`), so the
 * dashboard and the email cannot say different things.
 *
 * Only what could sell a game has one. Before the launch there is nothing to tell.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Makes the recap of a stream that has ended, if it is due (`stream_followups`). One whose end was
 * long ago by then is on their dashboard, and no email tells of it. A stream on which its game went on
 * sale could sell it, from that moment on. One that went on to a game that nobody can buy yet could
 * sell the one before.
 */
export function makeStreamRecap(
  sql: postgres.Sql,
  { streamId, now }: { streamId: string; now: Date },
): Promise<boolean> {
  return sql.begin(async (tx) => {
    const stream = await takeFollowup(tx, { streamId, kind: 'recap', now });
    if (!stream) return false;
    const isNews = now.getTime() - stream.endedAt.getTime() < DAY;
    const made = await tx`
      INSERT INTO recaps (creator_id, stream_id, made_at, mail_until)
      SELECT s.creator_id, s.id, ${now}, ${isNews ? mailUntil(now) : null}
      FROM streams s
      WHERE s.id = ${streamId} AND EXISTS (
        SELECT FROM (SELECT s.game_id AS id UNION ALL (${gamesSeen(tx)})) AS shown
        WHERE ${couldSell(tx, { gameId: 'shown.id', at: 's.ended_at' })}
      )
      ON CONFLICT DO NOTHING
    `;
    return made.count > 0;
  });
}

const mailUntil = (now: Date): Date => new Date(now.getTime() + RECAP.mailHours * HOUR);

/**
 * Makes the recaps of the videos that we have found since: once the first looks at their
 * description are over, which say whether the link is there. A Short has none, since no sale can be
 * told to be from it, and neither has a stream on YouTube before it is over, nor an old video.
 */
export async function makeVideoRecaps(sql: Sql, now: Date): Promise<number> {
  const made = await sql`
    INSERT INTO recaps (creator_id, video_id, made_at, mail_until)
    SELECT videos.creator_id, videos.id, ${now}, ${mailUntil(now)}
    FROM videos JOIN creators c ON c.id = videos.creator_id AND c.status IN ('active', 'paused')
    WHERE videos.published_at > ${new Date(now.getTime() - RECAP.videoDays * DAY)}
      AND videos.published_at <= ${now} AND videos.published_at >= c.created_at
      AND NOT videos.is_short AND NOT ${isDoubtful(sql)}
      AND (videos.link_status IN ('ok', 'fixed') OR videos.links_looks > ${QUICK_LOOKS})
      AND NOT EXISTS (
        SELECT FROM youtube_broadcasts b WHERE b.platform_video_id = videos.platform_video_id
      )
      AND ${couldSell(sql, { gameId: 'videos.game_id', at: 'videos.published_at' })}
      AND NOT EXISTS (SELECT FROM recaps r WHERE r.video_id = videos.id)
    ON CONFLICT DO NOTHING
  `;
  return made.count;
}

/** The email that tells of recaps, by `messages.template_id`. */
export const RECAP_TEMPLATE_ID = 'recap';

/** Whom an email could tell of a recap by now. What is old news by then goes without one. */
export async function untoldRecaps(sql: Sql, now: Date): Promise<string[]> {
  await sql`UPDATE recaps SET mail_until = NULL WHERE mail_until <= ${now}`;
  const rows = await sql<{ id: string }[]>`
    SELECT creator_id AS id FROM recaps WHERE mail_until > ${now}
    GROUP BY creator_id ORDER BY min(made_at), creator_id
  `;
  return rows.map(({ id }) => id);
}

/**
 * Queues one email that tells a streamer of every recap since the last one (T42): `queued`. It
 * `waits` while they are live, and while the day since the last one is not over
 * (`recap_max_per_day`), so that several on one day come as one message. If they want none, or get
 * no mail from us, it is `settled` without one: the recaps are on their dashboard.
 */
export function queueRecaps(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  { creatorId, requestId, now }: { creatorId: string; requestId: string; now: Date },
): Promise<'queued' | 'waits' | 'settled'> {
  return sql.begin(async (tx) => {
    // The streamer before anything of theirs, as everywhere: two runs at once queue one.
    const [to] = await tx<{ email: string | null; open: boolean }[]>`
      SELECT u.email, c.status IN ('active', 'paused') AS open
      FROM creators c JOIN users u ON u.id = c.user_id
      WHERE c.id = ${creatorId} FOR NO KEY UPDATE OF c
    `;
    const wanted =
      to?.email &&
      to.open &&
      sendPolicy('recap', await recipientState(tx, to.email, now, { creatorId })).send;
    if (!to?.email || !wanted) {
      await tx`UPDATE recaps SET mail_until = NULL WHERE creator_id = ${creatorId}`;
      return 'settled';
    }
    const [last] = await tx<{ today: number }[]>`
      SELECT count(*)::int AS today FROM messages
      WHERE creator_id = ${creatorId} AND template_id = ${RECAP_TEMPLATE_ID}
        AND created_at > ${new Date(now.getTime() - DAY)} AND cancelled_at IS NULL
    `;
    if ((last?.today ?? 0) >= terms.recap_max_per_day) return 'waits';
    if (await isCreatorLive(tx, creatorId, now)) return 'waits';
    const untold = await tx<{ id: string }[]>`
      SELECT id FROM recaps WHERE creator_id = ${creatorId} AND mail_until > ${now}
      ORDER BY made_at, id
    `;
    const [first] = untold;
    // Another run has told of them meanwhile.
    if (!first) return 'settled';
    const { id: messageId } = await queueMessage(tx, queue, {
      ...{ kind: 'recap', recipient: to.email, creatorId, templateId: RECAP_TEMPLATE_ID },
      ...{ idempotencyKey: `recap:${first.id}`, requestId, now },
    });
    await tx`
      UPDATE recaps SET message_id = ${messageId}, mail_until = NULL
      WHERE id IN ${tx(untold.map(({ id }) => id))}
    `;
    await giveLinksToRecap(tx, { messageId, creatorId, now });
    return 'queued';
  });
}

/** What one of the streams before it has brought in the same time, on average. */
export interface RecapAverage {
  /** Over how many: as many as there are, five at most. */
  streams: number;
  /** Sales, to a tenth, and what those bring, to the cent. */
  sales: number;
  cents: bigint;
}

/** What there is to say of a stream or a video. */
export interface Recap {
  platform: 'twitch' | 'youtube';
  /** Its ID there. */
  id: string;
  title: string | null;
  /** When the stream began, or the video came out. */
  at: Date;
  /**
   * Its sales (`contentSales`): of a stream until an hour after its end, and of a video so far. Only
   * those that stand, without the launch boost.
   */
  sales: number;
  cents: bigint;
  /** Of `cents`, what is still in the refund window, and what is on hold. */
  pendingCents: bigint;
  heldCents: bigint;
  /** Sales through the stream's own link that came later than that. */
  later: number;
  /** Null for a video, and for a streamer's first stream. */
  average: RecapAverage | null;
}

type Which =
  /** The one on Home: the latest, until their next stream begins. */
  | { latest: true }
  /** Those that this email tells of. */
  | { messageId: string }
  /** Those of these streams and videos, by their IDs on their platforms. */
  | { ids: readonly string[] };

/** The recaps of a streamer's that are asked for, the newest first. */
export async function streamerRecaps(
  sql: Sql,
  { creatorId, now }: { creatorId: string; now: Date },
  which: Which,
): Promise<Recap[]> {
  const { lines } = await shownLineStates(sql, creatorId, now);
  const wanted =
    'latest' in which
      ? sql`NOT EXISTS (
          SELECT FROM streams next WHERE next.creator_id = ${creatorId} AND next.started_at > w.at
        )`
      : 'messageId' in which
        ? sql`w.message_id = ${which.messageId}`
        : sql`w.id = ANY (${which.ids as string[]})`;
  const rows = await sql<
    (Omit<Recap, 'cents' | 'pendingCents' | 'heldCents' | 'average'> & {
      cents: string;
      pendingCents: string;
      heldCents: string;
      streams: number;
      salesBefore: number;
      centsBefore: string;
    })[]
  >`
    WITH ${contentSales(sql, creatorId)}, ${lines},
    -- What has a recap could sell a game. The others say nothing of how their streams do.
    own AS (
      SELECT r.id AS recap_id, r.message_id, 'twitch' AS platform, s.platform_stream_id AS id,
             s.title, s.started_at AS at,
             s.ended_at + make_interval(mins => ${RECAP_DELAY_MINUTES}) AS until
      FROM recaps r JOIN streams s ON s.id = r.stream_id
      WHERE r.creator_id = ${creatorId} AND r.made_at <= ${now}
      UNION ALL
      SELECT r.id, r.message_id, 'youtube', v.platform_video_id, v.title, v.published_at, 'infinity'
      FROM recaps r JOIN videos v ON v.id = r.video_id
      WHERE r.creator_id = ${creatorId} AND r.made_at <= ${now}
    ),
    counted AS (
      SELECT own.recap_id,
        count(*) FILTER (WHERE o.paid_at < own.until)::int AS sales,
        coalesce(sum(cs.amount_cents) FILTER (WHERE o.paid_at < own.until), 0) AS cents,
        coalesce(sum(cs.amount_cents) FILTER (
          WHERE o.paid_at < own.until AND l.state = 'pending'), 0) AS pending,
        coalesce(sum(cs.amount_cents) FILTER (
          WHERE o.paid_at < own.until AND l.state = 'held'), 0) AS held,
        count(*) FILTER (WHERE o.paid_at >= own.until)::int AS later
      FROM own LEFT JOIN content_sales cs ON cs.content_id = own.id
      LEFT JOIN orders o ON o.id = cs.order_id
      LEFT JOIN line_states l ON l.order_id = cs.order_id AND l.line = 'commission'
      GROUP BY own.recap_id
    ),
    w AS (
      SELECT own.*, counted.sales, counted.cents, counted.pending, counted.held, counted.later,
        count(*) OVER before AS streams, sum(counted.sales) OVER before AS sales_before,
        sum(counted.cents) OVER before AS cents_before
      FROM own JOIN counted USING (recap_id)
      WINDOW before AS (
        PARTITION BY own.platform ORDER BY own.at, own.id
        ROWS BETWEEN ${RECAP.averageOver} PRECEDING AND 1 PRECEDING
      )
    )
    SELECT w.platform, w.id, w.title, w.at, w.sales, w.cents::text, w.pending::text AS "pendingCents",
           w.held::text AS "heldCents", w.later, w.streams::int,
           coalesce(w.sales_before, 0)::int AS "salesBefore",
           coalesce(w.cents_before, 0)::text AS "centsBefore"
    FROM w WHERE ${wanted}
    ORDER BY w.at DESC, w.id DESC LIMIT ${'latest' in which ? 1 : null}
  `;
  return rows.map(
    ({ cents, pendingCents, heldCents, streams, salesBefore, centsBefore, ...recap }) => ({
      ...recap,
      cents: BigInt(cents),
      pendingCents: BigInt(pendingCents),
      heldCents: BigInt(heldCents),
      average:
        recap.platform === 'twitch' && streams > 0
          ? {
              streams,
              sales: Math.round((10 * salesBefore) / streams) / 10,
              // Half a cent goes up, as everywhere.
              cents: (2n * BigInt(centsBefore) + BigInt(streams)) / BigInt(2 * streams),
            }
          : null,
    }),
  );
}
