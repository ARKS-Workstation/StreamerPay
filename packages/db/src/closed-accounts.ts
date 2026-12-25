import type postgres from 'postgres';

import { closeAccount, type ClosingScope } from './closing';

/**
 * Which accounts were closed, for the list that the worker keeps beside the backups, and closing
 * them again in a database that was restored from a time before that (policy 20.3).
 *
 * An account is known by its number: that of somebody's account (`users`), or of a streamer's side
 * of one (`creators`). A closing can have both. What ended by itself, such as a sign-up that nobody
 * finished, is not among them, since the retention job ends it again by its age.
 */
export interface ClosedAccount {
  number: string;
  at: Date;
  /** Its owner has come back since. */
  open: boolean;
}

/** The accounts that were closed from `since` on, the oldest first. */
export async function closedAccounts(sql: postgres.Sql, since: Date): Promise<ClosedAccount[]> {
  const rows = await sql<ClosedAccount[]>`
    SELECT creator_id AS number, closed_at AS at, reopened_at IS NOT NULL AS open
    FROM creator_closures WHERE cause <> 'unfinished' AND closed_at >= ${since}
    UNION ALL
    SELECT u.id, u.deleted_at, EXISTS (SELECT FROM creator_closures x WHERE x.closed_user_id = u.id)
    FROM users u
    WHERE u.deleted_at >= ${since} AND NOT EXISTS (
      SELECT FROM creators c JOIN creator_closures x ON x.creator_id = c.id
      WHERE c.user_id = u.id AND x.reopened_at IS NULL AND x.cause = 'unfinished'
    )
    ORDER BY at, number
  `;
  return rows.map((row) => ({ ...row }));
}

/** What came of closing accounts again, by their numbers. */
export interface ClosedAgain {
  closed: string[];
  /** This database knew that they are closed. */
  already: string[];
  /** This database is from before they were made. */
  unknown: string[];
  /** Left for a founder: there is an open case about the account, or it is a founder's own. */
  founders: string[];
}

/**
 * Closes these accounts, each as its owner did: somebody's whole account by its number, and else a
 * streamer's side alone. Done twice, the second time finds them closed.
 */
export async function closeAgain(
  sql: postgres.Sql,
  numbers: readonly string[],
  now: Date,
): Promise<ClosedAgain> {
  const result: ClosedAgain = { closed: [], already: [], unknown: [], founders: [] };
  // Whole accounts first, since a streamer's side goes with one.
  const found = await sql<{ number: string; userId: string; scope: ClosingScope }[]>`
    SELECT id AS number, id AS "userId", 'account' AS scope FROM users
    WHERE id = ANY (${[...numbers]}::uuid[])
    UNION ALL
    SELECT id, user_id, 'creator' FROM creators WHERE id = ANY (${[...numbers]}::uuid[])
    ORDER BY scope, number
  `;
  for (const { number, userId, scope } of found) {
    const [stands] = await sql<{ closed: boolean; inCase: boolean }[]>`
      SELECT CASE ${scope} WHEN 'account' THEN u.deleted_at IS NOT NULL
               ELSE c.status = 'closed' END AS closed,
             EXISTS (
               SELECT FROM account_cases k WHERE k.creator_id = c.id AND k.ended_at IS NULL
             ) AS "inCase"
      FROM users u LEFT JOIN creators c ON c.user_id = u.id WHERE u.id = ${userId}
    `;
    if (stands?.closed) result.already.push(number);
    else if (stands?.inCase) result.founders.push(number);
    else {
      const done = await closeAccount(sql, { userId, scope, now });
      result[done === 'founder' ? 'founders' : 'closed'].push(number);
    }
  }
  const known = new Set(found.map(({ number }) => number));
  result.unknown.push(...new Set(numbers.filter((number) => !known.has(number))));
  return result;
}
