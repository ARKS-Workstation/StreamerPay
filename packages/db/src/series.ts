import { LINK_EVIDENCE, NO_SALE, NUDGE_OFFER_DAYS, SERIES_STALL } from '@sp/config';
import { seriesStall, type LinkStatus, type TrackedContent } from '@sp/domain';
import type postgres from 'postgres';

import { isShare } from './balances';
import { PLAYED } from './creator-activation';
import { couldSell, isOnSale, listStoreGames, type StoreGame } from './games';
import { notStopped } from './nudges';
import { shownLineStates } from './shown-money';
import { isDoubtful } from './videos';

/**
 * What a streamer has had about our games, and what we write to them about by ourselves (plan 11.4,
 * T33, P24): a series that came to a stop, and three streams or videos without a sale. The worker
 * asks once a day, offers the email, and reads all of it again as that goes out.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** The emails, by `messages.template_id`. */
export const STALL_TEMPLATE_ID = 'nudge.series_stall';
export const NO_SALE_TEMPLATE_ID = 'nudge.no_sale';

/**
 * One email for each time that a series stops, and one ever about having no sale: `quietStreamers` and
 * `unsoldStreamers` see to that. One that was stopped before it went is offered again another day, so
 * its key has the day of the offer.
 */
export const stallKey = (lastContentId: string, now: Date): string =>
  `stall:${lastContentId}:${dayOf(now)}`;
export const noSaleKey = (creatorId: string, now: Date): string =>
  `no_sale:${creatorId}:${dayOf(now)}`;
const dayOf = (now: Date): string => now.toISOString().slice(0, 10);

/** What says for sure that a video shows our game. A description or a tag may only mention it. */
const SHOWS_IT = ['title', 'registered', 'played'];

/**
 * For so many minutes after a stream, somebody who comes through the link still shows that it worked
 * then (plan 10.3), with a few for the last look for one. Whoever comes later than that puts the link
 * right on every stream before (`linkWorked`), and says nothing of how it was at the time.
 */
const LINK_PROVED_MINUTES = LINK_EVIDENCE.lateVisitHours * 60 + 10;

/** A stream or a video of theirs, with what else these emails go by. */
export interface OwnContent extends TrackedContent {
  /** One of our games was played in it, as far as we can tell. */
  gameplay: boolean;
  /** Its game was on sale by then. */
  onSale: boolean;
  /** No link in it can be clicked. */
  short: boolean;
  /** Of a stream, how its link was at the time: one that was put right only later was missing. */
  link: LinkStatus;
}

/** Everything of a streamer's that is about our games, the oldest first. */
export async function ownContent(
  sql: Sql,
  { creatorId, now }: { creatorId: string; now: Date },
): Promise<OwnContent[]> {
  const onSale = (at: string) => couldSell(sql, { gameId: 'g.id', at });
  const seenBy = (evidence: string, reasons: readonly string[]) => sql`EXISTS (
    SELECT FROM jsonb_array_elements(${sql(evidence)}->'seen') AS reason
    WHERE reason->>'by' = ANY (${reasons as string[]})
  )`;
  const rows = await sql<OwnContent[]>`
    SELECT s.id, g.slug AS game, s.started_at AS at, s.ended_at AS "endedAt",
      EXISTS (
        SELECT FROM creators c JOIN entitlements e ON e.user_id = c.user_id
          AND e.kind = 'creator' AND e.game_id = g.id
        JOIN game_events reached ON reached.entitlement_id = e.id
        WHERE c.id = s.creator_id AND reached.type = 'chapter'
          AND reached.chapter_id = g.last_chapter
          AND reached.occurred_at BETWEEN s.started_at AND s.ended_at
      ) AS "lastChapter",
      ${seenBy('s.evidence', PLAYED)} AS gameplay, ${onSale('s.started_at')} AS "onSale",
      false AS short,
      CASE WHEN s.link_status = 'fixed'
          AND s.link_status_at > s.ended_at + make_interval(mins => ${LINK_PROVED_MINUTES})
        THEN 'missing' ELSE s.link_status END AS link
    FROM streams s LEFT JOIN games g ON g.id = s.game_id
    WHERE s.creator_id = ${creatorId} AND s.started_at <= ${now}
    UNION ALL
    SELECT videos.id, g.slug, published_at, published_at, false,
      ${seenBy('videos.evidence', SHOWS_IT)}, ${onSale('videos.published_at')}, is_short,
      link_status
    FROM videos LEFT JOIN games g ON g.id = videos.game_id
    WHERE creator_id = ${creatorId} AND published_at <= ${now} AND NOT ${isDoubtful(sql)}
    ORDER BY at, id
  `;
  return [...rows];
}

/** The game to suggest next: one that they have shown nobody yet, first of those on sale. */
export async function nextGame(
  sql: Sql,
  shown: readonly (string | null)[],
): Promise<StoreGame | null> {
  const rest = (await listStoreGames(sql)).filter(({ slug }) => !shown.includes(slug));
  return rest.find(isOnSale) ?? rest[0] ?? null;
}

/** What a streamer's sales of a game have brought them, without what is on hold or taken back. */
export async function gameEarnings(
  sql: Sql,
  { creatorId, game, now }: { creatorId: string; game: string; now: Date },
): Promise<{ sales: number; cents: bigint }> {
  const { lines } = await shownLineStates(sql, creatorId, now);
  const [row] = await sql<{ sales: number; cents: string }[]>`
    WITH ${lines}
    SELECT count(*)::int AS sales, coalesce(sum(sold.cents), 0)::text AS cents
    FROM (
      SELECT sum(l.amount_cents) AS cents
      FROM line_states l JOIN orders o ON o.id = l.order_id JOIN games g ON g.id = o.game_id
      WHERE g.slug = ${game} AND NOT ${isShare(sql, 'l')}
        -- What takes back a sale that was paid out does so while it is on hold with the rest, too.
        AND NOT (l.state = 'held' AND l.amount_cents > 0)
      GROUP BY l.order_id HAVING sum(l.amount_cents) > 0
    ) AS sold
  `;
  return { sales: row?.sales ?? 0, cents: BigInt(row?.cents ?? '0') };
}

/** Whether somebody has bought a game with their code, and the sale was not taken back. */
async function hasSold(sql: Sql, creatorId: string): Promise<boolean> {
  const sold = await sql`
    SELECT FROM ledger_entries e
    WHERE e.account_type = 'creator' AND e.account_id = ${creatorId} AND NOT ${isShare(sql, 'e')}
    GROUP BY e.order_id HAVING sum(e.amount_cents) > 0 LIMIT 1
  `;
  return sold.count > 0;
}

/** A game, as an email about it needs it. */
export type NamedGame = Pick<StoreGame, 'slug' | 'title' | 'status'>;

/** A series that came to a stop, and what there is to say to its streamer. */
export interface StalledSeries {
  lastContentId: string;
  /** When they last had something about our games, and since when the series is over. */
  lastAt: Date;
  since: Date;
  /** What the game is called, and what it has brought them: nothing once it has left the store. */
  title: string;
  sales: number;
  cents: bigint;
  next: NamedGame;
}

/** The series of a streamer's that has come to a stop by now, if there is another game to suggest. */
export async function stalledSeries(
  sql: Sql,
  { creatorId, now }: { creatorId: string; now: Date },
): Promise<StalledSeries | null> {
  const content = await ownContent(sql, { creatorId, now });
  const stall = seriesStall(content);
  if (!stall || stall.since > now) return null;
  const { game, lastId, lastAt, since } = stall;
  const next = await nextGame(
    sql,
    content.map((one) => one.game),
  );
  if (!next) return null;
  const [named] = await sql<{ title: string; onSale: boolean }[]>`
    SELECT title, status = 'on_sale' AS "onSale" FROM games WHERE slug = ${game}
  `;
  // An email with money in it says that viewers can still buy the game.
  const earned = named?.onSale
    ? await gameEarnings(sql, { creatorId, game, now })
    : { sales: 0, cents: 0n };
  return { lastContentId: lastId, lastAt, since, title: named?.title ?? game, ...earned, next };
}

/** Three streams or videos of a game that is on sale, and nobody has bought it with their code. */
export interface NothingSold {
  /** Of the last three: how many, and on how many of them we saw their link work. */
  checked: number;
  working: number;
  /** What the last one was about: the text to paste is for this game. */
  game: NamedGame;
}

/** What to say to a streamer who has had no sale by now; null if they had one, or for another reason. */
export async function nothingSold(
  sql: Sql,
  { creatorId, now }: { creatorId: string; now: Date },
): Promise<NothingSold | null> {
  const played = (await ownContent(sql, { creatorId, now })).filter(
    ({ gameplay, onSale, short }) => gameplay && onSale && !short,
  );
  const latest = played.slice(-NO_SALE.contents);
  const last = latest.at(-1);
  if (!last || latest.length < NO_SALE.contents) return null;
  const settled = now.getTime() - NO_SALE.settledHours * HOUR;
  if (latest.some(({ endedAt }) => !endedAt || +endedAt > settled)) return null;
  if (await hasSold(sql, creatorId)) return null;
  const games = await listStoreGames(sql);
  const game = games.find(({ slug }) => slug === last.game) ?? games.find(isOnSale);
  if (!game) return null;
  const working = latest.filter(({ link }) => link === 'ok' || link === 'fixed').length;
  return { checked: latest.length, working, game };
}

/**
 * The streamers to look at for a series that stopped: the last thing they had about our games is
 * some weeks old and no more than a year, and they have had no such email since.
 */
export async function quietStreamers(sql: Sql, now: Date): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    SELECT c.id FROM creators c
    CROSS JOIN LATERAL (
      SELECT max(at) AS at, count(*) AS contents FROM (
        SELECT coalesce(ended_at, started_at) AS at FROM streams WHERE creator_id = c.id
        UNION ALL
        SELECT published_at FROM videos WHERE creator_id = c.id AND published_at <= ${now}
      ) AS content
    ) AS last
    WHERE c.status IN ('active', 'paused')
      AND last.at BETWEEN ${new Date(now.getTime() - 366 * DAY)}
        AND ${new Date(now.getTime() - SERIES_STALL.quietDays * DAY)}
      AND NOT EXISTS (
        SELECT FROM messages m WHERE m.creator_id = c.id AND m.template_id = ${STALL_TEMPLATE_ID}
          AND m.created_at >= last.at AND ${notStopped(sql)}
      )
    ORDER BY last.at, c.id
  `;
  return rows.map(({ id }) => id);
}

/** The streamers to look at for having no sale: enough streams and videos, the last one lately. */
export async function unsoldStreamers(sql: Sql, now: Date): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    SELECT c.id FROM creators c
    CROSS JOIN LATERAL (
      SELECT max(at) AS at, count(*) AS contents FROM (
        SELECT started_at AS at FROM streams WHERE creator_id = c.id
        UNION ALL
        SELECT published_at FROM videos
        WHERE creator_id = c.id AND published_at <= ${now} AND NOT is_short
      ) AS content
    ) AS last
    WHERE c.status IN ('active', 'paused') AND last.contents >= ${NO_SALE.contents}
      AND last.at >= ${new Date(now.getTime() - NUDGE_OFFER_DAYS * DAY)}
      AND EXISTS (SELECT FROM games WHERE status = 'on_sale')
      AND NOT EXISTS (
        SELECT FROM messages m
        WHERE m.creator_id = c.id AND m.template_id = ${NO_SALE_TEMPLATE_ID} AND ${notStopped(sql)}
      )
    ORDER BY last.at, c.id
  `;
  return rows.map(({ id }) => id);
}
