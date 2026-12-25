import type postgres from 'postgres';

import { simplifiedAddress } from './accounts';
import type { GamePicture } from './games';
import { MAY_HAVE_ARRIVED } from './nudges';

/**
 * Telling people of a playtest (plan 11.2 E3, T31, T36; Game Licence 10.6; docs/db.md "Telling
 * people of a playtest"). It starts when a founder says so (`tellOfPlaytest`). From then on the
 * worker looks every minute for creators who have a copy and have not heard when it ends: they get an
 * invitation, word of a new end when that moves, and word that it is over when it ended before the
 * day they were told. Leads who have had E1 and E2 get E3, by the sequence (`sequence.ts`).
 */
type Sql = postgres.Sql | postgres.TransactionSql;

/** The wording of E3 about a playtest, and that of the invitation, as `message_variants` steps. */
export const E3_PLAYTEST_STEP = 'e3_playtest';
export const PLAYTEST_INVITE_STEP = 'playtest_invite';

/** What a creator hears of a playtest, and the template that says it. */
export const PLAYTEST_TEMPLATE_IDS = {
  invite: 'playtest.invite',
  moved: 'playtest.moved',
  over: 'playtest.over',
} as const;
export type PlaytestNews = keyof typeof PLAYTEST_TEMPLATE_IDS;

/** A game `g` whose playtest runs, and which we tell people of. */
const toldAndRuns = (sql: Sql, now: Date) => sql`
  g.status = 'playtest' AND g.playtest_ends_at > ${now} AND g.playtest_told_at IS NOT NULL
`;

/** That an email `m` reached its creator, or may have: it went, and did not bounce. */
const heard = (sql: Sql) => sql`
  ((m.sent_at IS NOT NULL OR m.cancel_reason = ANY (${MAY_HAVE_ARRIVED}::text[]))
   AND NOT EXISTS (
     SELECT FROM email_harm h WHERE h.provider_id = m.provider_id AND h.reason = 'bounce'))
`;

/**
 * The emails `m` about this playtest of the game `g` to the owner of a copy `e`, noted as `p`: about any
 * copy they had, since a suspension that is over gives them another one. This playtest is the one that
 * was told of last, give or take what the clocks of the site and of the worker differ by.
 */
const theirMails = (sql: Sql) => sql`
  FROM playtest_mails p
  JOIN messages m ON m.id = p.message_id
    AND m.created_at > g.playtest_told_at - interval '5 minutes'
  JOIN entitlements had ON had.id = p.entitlement_id
    AND had.user_id = e.user_id AND had.game_id = g.id AND had.kind = 'playtest'
`;

/** The end of the playtest that the owner of a copy was told last; null when they were told none. */
const lastHeard = (sql: Sql) => sql`
  (SELECT p.ends_at ${theirMails(sql)} WHERE ${heard(sql)}
   ORDER BY m.created_at DESC, m.id DESC LIMIT 1)
`;

/** A creator who has something to hear of a playtest. */
export interface DuePlaytestMail {
  /** Their playtest copy. */
  copyId: string;
  creatorId: string;
  email: string;
  gameId: string;
  /** The end to tell them. */
  endsAt: Date;
  /** How many emails they had about this playtest before. */
  before: number;
}

export interface DuePlaytestInput {
  now: Date;
  /** Refused tries at one piece of news before a creator is given up on. */
  maxAttempts: number;
}

/**
 * Who has to hear `news`, as a FROM and WHERE: nobody who has an email about their copy on its way,
 * nor who was found to get none (an unsubscribe, a switch turned off, a bounce) since the end was set
 * to what it is. A creator who had paused our emails gets it when their pause is over, and one whose
 * address did not take our mail once mail reaches them again.
 */
const due = (tx: Sql, news: PlaytestNews, { now, maxAttempts }: DuePlaytestInput) => {
  const which = {
    invite: tx`${toldAndRuns(tx, now)} AND e.status = 'active' AND mail.told IS NULL`,
    moved: tx`
      ${toldAndRuns(tx, now)} AND e.status = 'active' AND mail.told <> g.playtest_ends_at
    `,
    // It ended before the day they were told, and their copy with it.
    over: tx`
      g.status = 'announced' AND e.revoked_at >= g.playtest_ends_at AND mail.told > ${now}
    `,
  }[news];
  return tx`
    FROM games g
    JOIN entitlements e ON e.game_id = g.id AND e.kind = 'playtest'
    JOIN creators c ON c.user_id = e.user_id AND c.status IN ('active', 'paused')
    JOIN users u ON u.id = e.user_id AND u.email IS NOT NULL
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS before,
             ${lastHeard(tx)} AS told,
             count(*) FILTER (WHERE m.sent_at IS NULL AND m.cancelled_at IS NULL) AS waiting,
             count(*) FILTER (WHERE this_end AND m.cancel_reason = 'refused') AS refused,
             count(*) FILTER (
               WHERE this_end AND CASE m.cancel_reason
                 WHEN 'refused' THEN false
                 WHEN 'overtaken' THEN false
                 WHEN 'paused' THEN coalesce(c.paused_until > ${now}, false)
                 WHEN 'bounce' THEN EXISTS (
                   SELECT FROM suppressions s
                   WHERE s.email_normalized = ${simplifiedAddress(tx, 'u')} AND s.reason = 'bounce')
                 ELSE m.cancel_reason IS NOT NULL END
             ) AS stopped
      ${theirMails(tx)}
      CROSS JOIN LATERAL (SELECT p.ends_at = g.playtest_ends_at AS this_end) same
    ) mail
    WHERE ${which} AND mail.waiting = 0 AND mail.stopped = 0 AND mail.refused < ${maxAttempts}
  `;
};

/** Up to `limit` creators who have to hear `news`; their copies are held, and those another holds left out. */
export async function duePlaytestMails(
  tx: postgres.TransactionSql,
  news: PlaytestNews,
  input: DuePlaytestInput & { limit: number },
): Promise<DuePlaytestMail[]> {
  return tx<DuePlaytestMail[]>`
    SELECT e.id AS "copyId", c.id AS "creatorId", u.email, g.id AS "gameId",
           g.playtest_ends_at AS "endsAt", mail.before
    ${due(tx, news, input)}
    ORDER BY e.id
    LIMIT ${input.limit}
    FOR NO KEY UPDATE OF e SKIP LOCKED
  `;
}

/** How many creators have to hear `news`. */
export async function countDuePlaytestMails(
  sql: Sql,
  news: PlaytestNews,
  input: DuePlaytestInput,
): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count ${due(sql, news, input)}
  `;
  return row?.count ?? 0;
}

/** Notes which playtest a queued email is about: to a creator with the end that it names, or E3. */
export async function notePlaytestMail(
  tx: postgres.TransactionSql,
  mail: { messageId: string; gameId: string } & (
    { copyId: string; endsAt: Date } | { copyId?: undefined; endsAt?: undefined }
  ),
): Promise<void> {
  await tx`
    INSERT INTO playtest_mails (message_id, game_id, entitlement_id, ends_at)
    VALUES (${mail.messageId}, ${mail.gameId}, ${mail.copyId ?? null}, ${mail.endsAt ?? null})
    ON CONFLICT (message_id) DO NOTHING
  `;
}

/** An email to a creator about a playtest, as it goes out. */
export interface PlaytestMail {
  /** The game's name. */
  game: string;
  keyArt: GamePicture | null;
  /** The end that this email names. */
  endsAt: Date;
  /** The one they were told last. */
  toldEnd: Date | null;
  /**
   * What is so now: the playtest `runs` until that end and they have their copy, or it is `over` since
   * then. Null when neither is: the end has moved again, or their copy is gone.
   */
  state: 'runs' | 'over' | null;
}

/** What an email to a creator is about; null when it is not about a playtest. */
export async function playtestMail(
  sql: Sql,
  messageId: string,
  now: Date,
): Promise<PlaytestMail | null> {
  const [row] = await sql<
    (Omit<PlaytestMail, 'keyArt'> & { file: string | null; alt: string | null })[]
  >`
    SELECT g.title AS game, art.file, art.alt, mine.ends_at AS "endsAt",
           ${lastHeard(sql)} AS "toldEnd",
           CASE
             WHEN g.playtest_ends_at <> mine.ends_at THEN NULL
             WHEN ${toldAndRuns(sql, now)} AND e.status = 'active' THEN 'runs'
             WHEN g.status = 'announced' THEN 'over'
           END AS state
    FROM playtest_mails mine
    JOIN games g ON g.id = mine.game_id
    JOIN entitlements e ON e.id = mine.entitlement_id
    LEFT JOIN game_media art ON art.game_id = g.id AND art.kind = 'key_art'
    WHERE mine.message_id = ${messageId}
  `;
  if (!row) return null;
  const { file, alt, ...mail } = row;
  return { ...mail, keyArt: file !== null && alt !== null ? { file, alt } : null };
}

/** The playtest that E3 is about. */
export interface PlaytestForLeads {
  gameId: string;
  /** Since when we tell people of it. */
  toldAt: Date;
}

/**
 * The playtest that a lead's E3 is about now, if any: of those we tell people of, the one that was
 * told first and runs for `daysLeft` days more. A lead gets E3 once, so none goes about a playtest
 * that is nearly over: theirs waits for the next one, or for the launch.
 */
export async function playtestForLeads(
  sql: Sql,
  { now, daysLeft }: { now: Date; daysLeft: number },
): Promise<PlaytestForLeads | null> {
  const [game] = await sql<PlaytestForLeads[]>`
    SELECT g.id AS "gameId", g.playtest_told_at AS "toldAt" FROM games g
    WHERE ${toldAndRuns(sql, now)}
      AND g.playtest_ends_at > ${now}::timestamptz + make_interval(days => ${daysLeft})
    ORDER BY g.playtest_told_at, g.id
    LIMIT 1
  `;
  return game ?? null;
}

/** The name of the game whose playtest a lead's E3 is about; null when it is about none. */
export async function playtestGameOf(sql: Sql, messageId: string): Promise<string | null> {
  const [row] = await sql<{ game: string }[]>`
    SELECT g.title AS game FROM playtest_mails p JOIN games g ON g.id = p.game_id
    WHERE p.message_id = ${messageId}
  `;
  return row?.game ?? null;
}

/** That an email `messageId` is about a playtest that is over by now. */
export const playtestIsOver = (sql: Sql, messageId: string, now: Date) => sql`
  EXISTS (SELECT 1 FROM playtest_mails p JOIN games g ON g.id = p.game_id
          WHERE p.message_id = ${messageId}::uuid AND NOT (${toldAndRuns(sql, now)}))
`;

/** How far the news of a playtest has come. */
export interface PlaytestReach {
  /** The game's slug. */
  slug: string;
  /** Creators with a copy who know when it ends. */
  creators: number;
  /** Leads whose E3 was about it. */
  leads: number;
}

/** That for every game whose playtest we tell people of. */
export async function playtestReach(sql: Sql, now: Date): Promise<PlaytestReach[]> {
  return sql<PlaytestReach[]>`
    SELECT g.slug,
           (SELECT count(*)::int FROM entitlements e
            WHERE e.game_id = g.id AND e.kind = 'playtest' AND e.status = 'active'
              AND ${lastHeard(sql)} = g.playtest_ends_at) AS creators,
           (SELECT count(*)::int FROM playtest_mails p JOIN messages m ON m.id = p.message_id
            WHERE p.game_id = g.id AND p.entitlement_id IS NULL
              AND m.sent_at >= g.playtest_told_at) AS leads
    FROM games g WHERE ${toldAndRuns(sql, now)}
  `;
}
