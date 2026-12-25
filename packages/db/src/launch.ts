import { LAUNCH_NEWS_DAYS, launchMailsPerHour } from '@sp/config';
import type postgres from 'postgres';

import { withAudit } from './audit';
import { endFreeCopies, type FounderChange } from './free-copies';
import { byStoreOrder, type GamePicture } from './games';
import { creatorHasAgreed } from './terms';

/**
 * Putting a game on sale, and telling people of it (plan 9.5, 11.2 E3, 15 Launch gate; docs/db.md
 * "Putting a game on sale"). A founder does the first (`putOnSale`). From then on the worker looks
 * every minute for who is on the game's notify-me list and has not heard: each gets one email, with
 * the code of the streamer who brought them, spread over the hours that the founder chose. Leads who
 * have had E1 and E2 get E3, by the sequence (`sequence.ts`).
 */
type Sql = postgres.Sql | postgres.TransactionSql;

/** The launch email, as the worker knows it (`messages.template_id`). */
export const LAUNCH_TEMPLATE_ID = 'launch';
/** Its wordings, as `message_variants` steps: with a streamer's code to buy with, and without one. */
export const LAUNCH_STEPS = { withCode: 'launch_code', withoutCode: 'launch' } as const;
/** The wording of E3 about a launch. */
export const E3_LAUNCH_STEP = 'e3_launch';

export type LaunchPlatform = 'windows' | 'mac';

export type LaunchProblem = 'unknown_game' | 'on_sale' | 'retired' | 'no_build' | 'price_changed';

/** Why a game was not put on sale, in words for the page. */
export class LaunchError extends Error {
  constructor(
    readonly code: LaunchProblem,
    message: string,
  ) {
    super(message);
    this.name = 'LaunchError';
  }
}

/** What a game `g` runs on whose players would find no build: none is out, or its manifest is over. */
const missingBuilds = (sql: Sql, now: Date) => sql`
  ARRAY(
    SELECT p FROM unnest(g.platforms) AS p
    WHERE NOT EXISTS (
      SELECT FROM releases r
      WHERE r.game_id = g.id AND r.channel = 'stable' AND r.published_at IS NOT NULL
        AND r.platform = CASE p WHEN 'mac' THEN 'macos' ELSE p END
        AND (convert_from(r.manifest, 'UTF8')::jsonb ->> 'expires_at')::timestamptz > ${now}
    )
    ORDER BY p
  )
`;

/**
 * Puts a game on sale, which happens once: buyers can pay from here on, its playtest and the copies
 * for that are over, its notify-me list closes (0101), and people hear of it. Only once there is
 * something to download for each platform it runs on.
 */
export async function putOnSale(
  sql: postgres.Sql,
  {
    game: slug,
    mailHours,
    priceCents,
  }: {
    game: string;
    mailHours: number;
    /** What it costs, as the founder read it. */
    priceCents: bigint;
  },
  { founderId, reason, now }: FounderChange,
): Promise<{ listed: number }> {
  const entry = {
    actor: `founder:${founderId}`,
    action: 'game.launch',
    entity: `game:${slug}`,
    reason,
    now,
  };
  return withAudit(sql, entry, async (tx) => {
    const [held] = await tx<{ id: string; title: string; status: string; price: string }[]>`
      SELECT id, title, status, list_price_cents::text AS price FROM games
      WHERE slug = ${slug} FOR NO KEY UPDATE
    `;
    if (!held) throw new LaunchError('unknown_game', 'There is no such game.');
    if (held.status === 'on_sale') {
      throw new LaunchError('on_sale', `${held.title} is on sale already.`);
    }
    if (held.status === 'retired') {
      throw new LaunchError('retired', `${held.title} has left the store.`);
    }
    if (BigInt(held.price) !== priceCents) {
      throw new LaunchError('price_changed', 'Its price has changed. Check it, and try again.');
    }
    const [ready] = await tx<{ missing: LaunchPlatform[]; listed: number }[]>`
      SELECT ${missingBuilds(tx, now)} AS missing,
             (SELECT count(*)::int FROM notify_signups s
              WHERE s.game_id = g.id AND ${onList(tx)}) AS listed
      FROM games g WHERE g.id = ${held.id}
    `;
    if (!ready || ready.missing.length > 0) {
      throw new LaunchError('no_build', 'Publish a build to its stable channel first.');
    }
    await tx`
      UPDATE games SET status = 'on_sale', launched_at = ${now}, launch_mail_hours = ${mailHours}
      WHERE id = ${held.id}
    `;
    const { playtest } = await endFreeCopies(tx, now);
    const { listed } = ready;
    return {
      before: { status: held.status },
      after: {
        status: 'on_sale',
        price: held.price,
        listed,
        mailHours,
        playtestCopiesEnded: playtest,
      },
      result: { listed },
    };
  });
}

/** That a sign-up `s` is on its game's list: confirmed, and not left since. */
const onList = (sql: Sql) => sql`(s.confirmed_at IS NOT NULL AND s.unsubscribed_at IS NULL)`;

/** That the launch of a game `g` is news: it is on sale, and has not been for long. */
const isNews = (sql: Sql, now: Date) => sql`
  (g.status = 'on_sale' AND g.launched_at <= ${now}
   AND g.launched_at > ${now}::timestamptz - make_interval(days => ${LAUNCH_NEWS_DAYS}))
`;

/**
 * That whoever signed up as `s` has the game: bought since, by a faster way than our email, or a copy
 * that was given to them. There is nothing to tell them.
 */
const hasGame = (sql: Sql) => sql`
  EXISTS (SELECT FROM users u JOIN entitlements e ON e.user_id = u.id
          WHERE u.email_normalized = s.email_normalized AND u.deleted_at IS NULL
            AND e.game_id = s.game_id AND e.status <> 'revoked')
`;

/**
 * The code that a sign-up `s` gets in its email: the one that the streamer who brought them goes by
 * now, while a buyer can use it (as `usableCodes` has it). Null without one.
 */
const codeOf = (sql: Sql) => sql`
  (SELECT coalesce(own.code, credited.code)
   FROM creator_codes credited
   JOIN creators ON creators.id = credited.creator_id
   LEFT JOIN creator_codes own ON own.creator_id = creators.id AND own.is_primary
   WHERE credited.id = s.creator_code_id
     AND creators.status IN ('active', 'paused') AND ${creatorHasAgreed(sql)})
`;

export interface DueLaunchInput {
  now: Date;
  /** Refused tries at the email before somebody is given up on. */
  maxAttempts: number;
}

/**
 * Who has to hear that a game is on sale, as a FROM and WHERE: whoever is on its list, does not have
 * it, and has had no email about it nor has one on its way. One that was not sent because they had
 * left the list counts for nothing: whoever comes back in time gets it after all. Nor does one that the
 * `lead_waves` switch held back.
 */
const due = (sql: Sql, { now, maxAttempts }: DueLaunchInput) => sql`
  FROM games g JOIN notify_signups s ON s.game_id = g.id
  CROSS JOIN LATERAL (
    SELECT count(*)::int AS before,
           count(*) FILTER (WHERE m.cancel_reason = 'refused') AS refused,
           count(*) FILTER (
             WHERE m.cancel_reason IS NULL
                OR m.cancel_reason NOT IN ('refused', 'unsubscribed', 'overtaken', 'paused')
           ) AS had
    FROM messages m WHERE m.notify_signup_id = s.id AND m.kind = 'launch'
  ) mail
  WHERE ${isNews(sql, now)} AND ${onList(sql)} AND NOT ${hasGame(sql)}
    AND mail.had = 0 AND mail.refused < ${maxAttempts}
`;

/** Somebody who has to hear that a game is on sale. */
export interface DueLaunchMail {
  signupId: string;
  email: string;
  /** The code in their email; null when no streamer brought them, or none a buyer can use. */
  code: string | null;
  /** How many tries there were before. */
  before: number;
}

/**
 * Up to `limit` of them, by when they asked; their sign-ups are held, and those another run holds left
 * out. With `code` said, only those who get their email with one, or without.
 */
export async function dueLaunchMails(
  tx: postgres.TransactionSql,
  input: DueLaunchInput & { limit: number; code?: boolean },
): Promise<DueLaunchMail[]> {
  const { limit, code } = input;
  return tx<DueLaunchMail[]>`
    SELECT s.id AS "signupId", s.email, ${codeOf(tx)} AS code, mail.before
    ${due(tx, input)}
      ${code === undefined ? tx`` : tx`AND (${codeOf(tx)} IS NOT NULL) = ${code}`}
    ORDER BY g.launched_at, s.confirmed_at, s.id
    LIMIT ${limit}
    FOR NO KEY UPDATE OF s SKIP LOCKED
  `;
}

/** How many of them get their email with a code, and how many without. */
export async function countDueLaunchMails(
  sql: Sql,
  input: DueLaunchInput,
): Promise<{ withCode: number; withoutCode: number }> {
  const [row] = await sql<{ withCode: number; withoutCode: number }[]>`
    SELECT count(*) FILTER (WHERE ${codeOf(sql)} IS NOT NULL)::int AS "withCode",
           count(*) FILTER (WHERE ${codeOf(sql)} IS NULL)::int AS "withoutCode"
    ${due(sql, input)}
  `;
  return row ?? { withCode: 0, withoutCode: 0 };
}

/**
 * How many launch emails may still be queued within this hour: for each launch that is news, its whole
 * list over the hours that its founder chose, less those of the last hour.
 */
export async function launchMailsLeft(sql: Sql, now: Date): Promise<number> {
  const [row] = await sql<{ launches: { people: number; hours: number }[]; lastHour: number }[]>`
    SELECT coalesce(jsonb_agg(jsonb_build_object('people', list.people, 'hours', g.launch_mail_hours)),
                    '[]'::jsonb) AS launches,
           (SELECT count(*)::int FROM messages
            WHERE template_id = ${LAUNCH_TEMPLATE_ID}
              AND created_at > ${now}::timestamptz - interval '1 hour') AS "lastHour"
    FROM games g
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS people FROM notify_signups s
      WHERE s.game_id = g.id AND ${onList(sql)}
    ) list
    WHERE ${isNews(sql, now)}
  `;
  const { launches, lastHour } = row ?? { launches: [], lastHour: 0 };
  const anHour = launches.reduce((sum, { people, hours }) => {
    return sum + launchMailsPerHour(people, hours);
  }, 0);
  return Math.max(0, anHour - lastHour);
}

/** The launch email to somebody, as it goes out. */
export interface LaunchMail {
  game: { slug: string; title: string };
  keyArt: GamePicture | null;
  code: string | null;
  /** That it still has something to say: the game is on sale, and they do not have it yet. */
  stands: boolean;
}

/** What a launch email is about; null when it is about no sign-up. */
export async function launchMail(sql: Sql, messageId: string): Promise<LaunchMail | null> {
  const [row] = await sql<
    (Omit<LaunchMail, 'game' | 'keyArt'> & {
      slug: string;
      title: string;
      file: string | null;
      alt: string | null;
    })[]
  >`
    SELECT g.slug, g.title, art.file, art.alt, ${codeOf(sql)} AS code,
           g.status = 'on_sale' AND NOT ${hasGame(sql)} AS stands
    FROM messages m
    JOIN notify_signups s ON s.id = m.notify_signup_id
    JOIN games g ON g.id = s.game_id
    LEFT JOIN game_media art ON art.game_id = g.id AND art.kind = 'key_art'
    WHERE m.id = ${messageId}
  `;
  if (!row) return null;
  const { slug, title, file, alt, code, stands } = row;
  const keyArt = file !== null && alt !== null ? { file, alt } : null;
  return { game: { slug, title }, keyArt, code, stands };
}

/** The launch that a lead's E3 is about. */
export interface LaunchForLeads {
  gameId: string;
  /** When it went on sale. */
  toldAt: Date;
}

/**
 * The launch that a lead's E3 is about now, if any: the latest, for as long as the game is on sale. It
 * stays worth an email, since from here on a code can earn.
 */
export async function launchForLeads(sql: Sql, now: Date): Promise<LaunchForLeads | null> {
  const [game] = await sql<LaunchForLeads[]>`
    SELECT id AS "gameId", launched_at AS "toldAt" FROM games
    WHERE status = 'on_sale' AND launched_at <= ${now}
    ORDER BY launched_at DESC, id
    LIMIT 1
  `;
  return game ?? null;
}

/** Notes which game's launch a lead's E3 is about. */
export async function noteLaunchMail(
  tx: postgres.TransactionSql,
  { messageId, gameId }: { messageId: string; gameId: string },
): Promise<void> {
  await tx`
    INSERT INTO launch_mails (message_id, game_id) VALUES (${messageId}, ${gameId})
    ON CONFLICT (message_id) DO NOTHING
  `;
}

/** The name of the game whose launch a lead's E3 is about; null when it is about none. */
export async function launchGameOf(sql: Sql, messageId: string): Promise<string | null> {
  const [row] = await sql<{ game: string }[]>`
    SELECT g.title AS game FROM launch_mails l JOIN games g ON g.id = l.game_id
    WHERE l.message_id = ${messageId}
  `;
  return row?.game ?? null;
}

/** That an email `messageId` is about the launch of a game that is on sale no more. */
export const launchIsOver = (sql: Sql, messageId: string) => sql`
  EXISTS (SELECT FROM launch_mails l JOIN games g ON g.id = l.game_id
          WHERE l.message_id = ${messageId}::uuid AND g.status <> 'on_sale')
`;

/** A game with what it needs to go on sale, or how far the news of it has come. */
export interface GameLaunch {
  slug: string;
  title: string;
  status: 'announced' | 'playtest' | 'on_sale';
  listPriceCents: bigint;
  /** The platforms it runs on whose players have no build yet. */
  missingBuilds: LaunchPlatform[];
  /** It has the picture that stands on top of the launch email. */
  keyArt: boolean;
  /** Its checkout is not switched off. */
  checkoutOn: boolean;
  /** People on its notify-me list. */
  listed: number;
  /** Null for a game that no founder has put on sale here. */
  launch: {
    at: Date;
    mailHours: number;
    /** The time in which people hear of it is not over. */
    news: boolean;
    /** People who had the launch email, those who will, and leads whose E3 was about it. */
    told: number;
    waiting: number;
    leads: number;
  } | null;
}

/** Every game in the store, in its order there. */
export async function gameLaunches(sql: Sql, input: DueLaunchInput): Promise<GameLaunch[]> {
  const { now } = input;
  const rows = await sql<
    (Omit<GameLaunch, 'launch' | 'listPriceCents'> &
      Omit<NonNullable<GameLaunch['launch']>, 'at' | 'mailHours'> & {
        listPriceCents: string;
        launchedAt: Date | null;
        mailHours: number | null;
      })[]
  >`
    SELECT g.slug, g.title, g.status, g.list_price_cents::text AS "listPriceCents",
           ${missingBuilds(sql, now)} AS "missingBuilds",
           EXISTS (SELECT FROM game_media a WHERE a.game_id = g.id AND a.kind = 'key_art') AS "keyArt",
           coalesce((SELECT is_on FROM runtime_switches WHERE name = 'checkout:' || g.slug), true)
             AS "checkoutOn",
           (SELECT count(*)::int FROM notify_signups s
            WHERE s.game_id = g.id AND ${onList(sql)}) AS listed,
           g.launched_at AS "launchedAt", g.launch_mail_hours AS "mailHours",
           coalesce(${isNews(sql, now)}, false) AS news,
           (SELECT count(*)::int FROM messages m JOIN notify_signups s ON s.id = m.notify_signup_id
            WHERE s.game_id = g.id AND m.kind = 'launch' AND m.sent_at IS NOT NULL) AS told,
           coalesce(still.waiting, 0) AS waiting,
           (SELECT count(*)::int FROM launch_mails l JOIN messages m ON m.id = l.message_id
            WHERE l.game_id = g.id AND m.sent_at IS NOT NULL) AS leads
    FROM games g
    LEFT JOIN (SELECT g.id, count(*)::int AS waiting ${due(sql, input)} GROUP BY g.id) still
      ON still.id = g.id
    WHERE g.status <> 'retired'
  `;
  return rows
    .map(({ launchedAt, mailHours, news, told, waiting, leads, listPriceCents, ...game }) => ({
      ...game,
      listPriceCents: BigInt(listPriceCents),
      launch:
        launchedAt && mailHours !== null
          ? { at: launchedAt, mailHours, news, told, waiting, leads }
          : null,
    }))
    .sort(byStoreOrder);
}
