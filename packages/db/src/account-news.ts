import { earliestTermsStart } from '@sp/domain';
import type postgres from 'postgres';

import { withAudit } from './audit';
import type { FounderChange } from './free-copies';
import { queueMessage, type TransactionalQueue } from './messages';
import { tellCreator } from './notices';
import { lockAccount } from './support';

/**
 * What people with an account hear by email at least 30 days before it starts (migration 0203): a
 * change of the Privacy Policy that matters to them (25.2), which goes to everybody, and that a game moves
 * to another company (Buyer Terms 24.4, Game Licence 15.6), which goes to whoever has it. A
 * founder announces it in the words that go out. The worker tells people, each in a transaction of their
 * own; a creator hears it as a notice, which stands on their dashboard as well.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** The template that renders it for somebody who is no creator. */
export const NEWS_TEMPLATE_ID = 'account.news';

/** People told in one run of the job, a minute's. */
export const NEWS_AT_ONCE = 100;

/** Days after it started in which somebody who was not told yet still is. */
const LATE_DAYS = 7;
const DAY_MS = 86_400_000;

/** What a piece of news is about: a version of the Privacy Policy, or a game by its slug. */
export type NewsSubject =
  { about: 'privacy'; version: string } | { about: 'transfer'; game: string };

export type AccountNewsProblem = 'announced' | 'too_soon' | 'nobody' | 'unknown_game';

/** Why something was not announced; nothing was. */
export class AccountNewsError extends Error {
  constructor(
    readonly code: AccountNewsProblem,
    message: string,
  ) {
    super(message);
    this.name = 'AccountNewsError';
  }
}

/**
 * An account (a row of `users`, as `u`) that has to hear of the news `n`. Whoever signs up after a new
 * Privacy Policy was announced finds the text on the site. That a game moves stands nowhere there, so
 * it is told to whoever gets the game until the day on which it does.
 */
const concerned = (sql: Sql) => sql`(
  NOT n.small_fix AND u.deleted_at IS NULL AND u.email IS NOT NULL
  AND CASE n.about WHEN 'privacy' THEN u.created_at <= n.announced_at ELSE EXISTS (
    SELECT FROM entitlements e
    WHERE e.user_id = u.id AND e.game_id = n.game_id AND e.status <> 'revoked'
      AND e.created_at < n.starts_on::timestamp AT TIME ZONE 'UTC'
  ) END
)`;

/** How many people would hear of it if it were announced now. */
export async function newsAudience(sql: Sql, news: NewsSubject, now: Date): Promise<number> {
  const [row] = await sql<{ people: number }[]>`
    SELECT count(*)::int AS people FROM users u CROSS JOIN (
      SELECT ${news.about}::text AS about, false AS small_fix, ${now}::timestamptz AS announced_at,
             'infinity'::date AS starts_on,
             (SELECT id FROM games WHERE slug = ${news.about === 'transfer' ? news.game : ''}) AS game_id
    ) n WHERE ${concerned(sql)}
  `;
  return row?.people ?? 0;
}

/** Announces something once and for good, and says how many will hear of it: `tellAboutNews` does that. */
export async function announceNews(
  sql: postgres.Sql,
  news: NewsSubject & {
    /** Its first day, in UTC (`2027-03-01`). */
    startsOn: string;
    /** What everybody gets, word for word; null for a small fix, of which nobody hears. */
    words: { subject: string; body: string } | null;
  },
  { founderId, reason, now }: FounderChange,
): Promise<number> {
  const { startsOn, words } = news;
  const first = earliestTermsStart('usual', now);
  if (words && startsOn < first) {
    throw new AccountNewsError(
      'too_soon',
      `That is too soon: announced today, it can start on ${first} at the earliest.`,
    );
  }
  const version = news.about === 'privacy' ? news.version : null;
  const slug = news.about === 'transfer' ? news.game : null;
  const entity = version ? `privacy_policy:${version}` : `game:${slug ?? ''}`;
  const action = `${news.about}.${words ? 'announce' : 'small_fix'}`;
  const change = { actor: `founder:${founderId}`, action, entity, reason, now };
  return withAudit(sql, change, async (tx) => {
    const [game] = slug
      ? await tx<{ id: string }[]>`SELECT id FROM games WHERE slug = ${slug}`
      : [];
    if (slug !== null && !game) {
      throw new AccountNewsError('unknown_game', 'There is no such game.');
    }
    const made = await tx`
      INSERT INTO account_news (about, version, game_id, small_fix, starts_on, subject, body,
                                announced_by, announced_at)
      VALUES (${news.about}, ${version}, ${game?.id ?? null}, ${words === null}, ${startsOn},
              ${words?.subject ?? null}, ${words?.body ?? null}, ${founderId}, ${now})
      ON CONFLICT DO NOTHING
    `;
    if (made.count === 0) {
      throw new AccountNewsError('announced', 'This has been announced already.');
    }
    const people = words ? await newsAudience(tx, news, now) : 0;
    if (words && people === 0) {
      throw new AccountNewsError('nobody', 'There is nobody to tell.');
    }
    return { before: null, after: { startsOn, people }, result: people };
  });
}

export interface AccountNews {
  id: string;
  /** The version of the policy; null for a game that moves. */
  version: string | null;
  /** The game that moves, by its name. */
  game: string | null;
  smallFix: boolean;
  startsOn: string;
  /** What everybody gets; null for a small fix. */
  subject: string | null;
  body: string | null;
  announcedAt: Date;
  /** The address of the founder who did, while their account exists. */
  announcedBy: string | null;
  /** People who were told, and those who still have to be. */
  told: number;
  left: number;
}

/** What was announced, the newest first. */
export const accountNews = (
  sql: Sql,
  about: NewsSubject['about'],
  limit = 20,
): Promise<AccountNews[]> => sql<AccountNews[]>`
  SELECT n.id, n.version, g.title AS game, n.small_fix AS "smallFix",
         n.starts_on::text AS "startsOn", n.subject, n.body, n.announced_at AS "announcedAt",
         (SELECT w.email FROM users w WHERE w.id = n.announced_by AND w.deleted_at IS NULL)
           AS "announcedBy",
         (SELECT count(*)::int FROM account_news_told t WHERE t.news_id = n.id) AS told,
         (SELECT count(*)::int FROM users u WHERE ${concerned(sql)} AND NOT EXISTS (
            SELECT FROM account_news_told t WHERE t.news_id = n.id AND t.user_id = u.id)) AS left
  FROM account_news n LEFT JOIN games g ON g.id = n.game_id
  WHERE n.about = ${about} ORDER BY n.announced_at DESC, n.id DESC LIMIT ${limit}
`;

/** Tells the next people what was announced, and says how many heard. Nobody hears it twice. */
export async function tellAboutNews(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  { limit, requestId, now }: { limit: number; requestId: string; now: Date },
): Promise<number> {
  const since = new Date(now.getTime() - LATE_DAYS * DAY_MS).toISOString().slice(0, 10);
  const due = await sql<{ newsId: string; userId: string; subject: string; body: string }[]>`
    SELECT n.id AS "newsId", u.id AS "userId", n.subject, n.body
    FROM account_news n JOIN users u ON ${concerned(sql)}
    WHERE n.starts_on >= ${since} AND NOT EXISTS (
      SELECT FROM account_news_told t WHERE t.news_id = n.id AND t.user_id = u.id)
    ORDER BY n.announced_at, n.id, u.id LIMIT ${limit}
  `;
  const errors: unknown[] = [];
  let heard = 0;
  for (const news of due) {
    try {
      if (await sql.begin((tx) => tellOne(tx, queue, news, { requestId, now }))) heard += 1;
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    const failed = `${errors.length} of ${due.length} people were not told of what was announced`;
    throw new AggregateError(errors, failed);
  }
  return heard;
}

async function tellOne(
  tx: postgres.TransactionSql,
  queue: TransactionalQueue,
  {
    newsId,
    userId,
    subject,
    body,
  }: { newsId: string; userId: string; subject: string; body: string },
  { requestId, now }: { requestId: string; now: Date },
): Promise<boolean> {
  // They may have deleted their account since the list was read.
  if (!(await lockAccount(tx, userId))) return false;
  const written = await tx`
    INSERT INTO account_news_told (news_id, user_id, told_at) VALUES (${newsId}, ${userId}, ${now})
    ON CONFLICT DO NOTHING
  `;
  if (written.count === 0) return false;
  const [who] = await tx<{ email: string; creatorId: string | null }[]>`
    SELECT u.email, (SELECT c.id FROM creators c WHERE c.user_id = u.id AND c.status <> 'closed')
             AS "creatorId"
    FROM users u WHERE u.id = ${userId}
  `;
  if (!who) return false;
  if (who.creatorId) {
    const notice = { kind: 'terms' as const, subject, body };
    const { creatorId } = who;
    await tellCreator(tx, queue, { creatorId, notice, key: `news:${newsId}`, requestId, now });
  } else {
    await queueMessage(tx, queue, {
      ...{ kind: 'account_notice', recipient: who.email, templateId: NEWS_TEMPLATE_ID },
      ...{ idempotencyKey: `news:${newsId}:${userId}`, news: { id: newsId, userId } },
      ...{ requestId, now },
    });
  }
  return true;
}

/** The words that an email of news carries; null for an email that carries none. */
export async function newsMail(
  sql: Sql,
  newsId: string,
): Promise<{ subject: string; body: string } | null> {
  const [row] = await sql<{ subject: string; body: string }[]>`
    SELECT subject, body FROM account_news WHERE id = ${newsId} AND NOT small_fix
  `;
  return row ?? null;
}
