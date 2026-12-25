import type postgres from 'postgres';

import { forgetTwitchChannel } from './eventsub';
import type { OldRows } from './forgetting';
import { forgetYouTubeChannel } from './websub';

/**
 * Closing a streamer's account, and emptying an account of its person (M1b.47, M1b.44; Privacy
 * Policy 7.11, 8.8 and 23; Creator Terms 1.8 and 30). Nothing of an account is deleted that
 * something else points to for good: its `creators` row stays with its code and its page name, so
 * that nobody else can take them, and its `users` row stays without an address.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** Why a streamer's account was closed. `unfinished`: they never agreed to the Creator Terms. */
export type ClosingCause = 'unfinished';

/**
 * Closes a streamer's account and deletes what was kept only while it was open: its channels and
 * what watching them stored, its settings and overlay links, the emails to it, and where its
 * dashboard was opened from. The caller holds the `creators` row. An account that is closed
 * already stays as it is, and what is left of it goes.
 */
export async function closeCreator(
  tx: postgres.TransactionSql,
  { creatorId, cause, now }: { creatorId: string; cause: ClosingCause; now: Date },
): Promise<void> {
  const closed = await tx`
    UPDATE creators SET status = 'closed', paused_until = NULL, youtube_dropped_at = NULL
    WHERE id = ${creatorId} AND status <> 'closed'
  `;
  if (closed.count === 1) {
    await tx`
      INSERT INTO creator_closures (creator_id, closed_at, cause)
      VALUES (${creatorId}, ${now}, ${cause})
    `;
  }
  // Twitch and YouTube are told by the worker, which looks for channels that nobody wants watched.
  const watched = await tx<{ platform: 'twitch' | 'youtube'; id: string }[]>`
    SELECT 'twitch' AS platform, twitch_user_id AS id FROM eventsub_subscriptions
    WHERE creator_id = ${creatorId} AND type = 'stream.online' AND wanted
    UNION ALL
    SELECT 'youtube', channel_id FROM websub_subscriptions WHERE creator_id = ${creatorId} AND wanted
    ORDER BY 1, 2
  `;
  for (const { platform, id } of watched) {
    if (platform === 'twitch') await forgetTwitchChannel(tx, { twitchUserId: id, now });
    else await forgetYouTubeChannel(tx, { channelId: id, now });
  }
  await tx`DELETE FROM live_status WHERE creator_id = ${creatorId}`;
  await tx`DELETE FROM streams WHERE creator_id = ${creatorId}`;
  await tx`DELETE FROM videos WHERE creator_id = ${creatorId}`;
  await tx`DELETE FROM channel_checks WHERE creator_id = ${creatorId}`;
  await tx`DELETE FROM channels WHERE creator_id = ${creatorId}`;
  await tx`DELETE FROM overlay_tokens WHERE creator_id = ${creatorId}`;
  await tx`DELETE FROM dashboard_settings WHERE creator_id = ${creatorId}`;
  await tx`SELECT forget_closed_creator(${creatorId})`;
}

/** Whether an account is for something besides streaming: a founder's, or one with a game. */
const holdsMore = (sql: Sql, userId: postgres.PendingQuery<postgres.Row[]>) => sql`(
  EXISTS (SELECT FROM founders f WHERE f.user_id = ${userId})
  OR EXISTS (SELECT FROM orders o WHERE o.buyer_user_id = ${userId})
  OR EXISTS (SELECT FROM support_threads t WHERE t.buyer_user_id = ${userId})
  OR EXISTS (SELECT FROM entitlements e WHERE e.user_id = ${userId} AND e.status <> 'revoked')
  OR EXISTS (SELECT FROM devices d WHERE d.user_id = ${userId})
)`;

/** Whether somebody is signed in with an account. */
const signedIn = (sql: Sql, userId: postgres.PendingQuery<postgres.Row[]>, now: Date) => sql`
  EXISTS (
    SELECT FROM sessions s
    WHERE s.user_id = ${userId} AND s.revoked_at IS NULL
      AND s.idle_expires_at > ${now} AND s.absolute_expires_at > ${now}
  )
`;

/** Holds an account as a sign-in does: its sign-in IDs, and then itself. False when it is gone. */
async function holdUser(tx: postgres.TransactionSql, userId: string): Promise<boolean> {
  await tx`SELECT FROM oauth_identities WHERE user_id = ${userId} ORDER BY id FOR UPDATE`;
  const held = await tx`
    SELECT FROM users WHERE id = ${userId} AND deleted_at IS NULL FOR UPDATE
  `;
  return held.count === 1;
}

/**
 * Empties an account that nothing is left in: the address, the sign-in IDs and the sessions go, and
 * the row stays for what points to it. Whoever signs in with the same address or the same Twitch or
 * Google account after this is new to us.
 */
async function emptyAccount(tx: postgres.TransactionSql, userId: string, now: Date): Promise<void> {
  await tx`DELETE FROM sessions WHERE user_id = ${userId}`;
  await tx`DELETE FROM oauth_identities WHERE user_id = ${userId}`;
  await tx`
    UPDATE users SET email = NULL, email_normalized = NULL, deleted_at = coalesce(deleted_at, ${now})
    WHERE id = ${userId}
  `;
}

/**
 * Does something with each account of a list, in a transaction of its own, so that one that fails
 * leaves the others done. Says how many it was done for.
 */
async function forEachAccount<T>(
  accounts: readonly T[],
  what: string,
  act: (account: T) => Promise<boolean>,
): Promise<number> {
  const errors: unknown[] = [];
  let done = 0;
  for (const account of accounts) {
    try {
      if (await act(account)) done += 1;
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, `${errors.length} ${what} failed`);
  return done;
}

/**
 * Streamers who signed in and never agreed to the Creator Terms, and have not signed in since
 * `before`. A suspended one is a case that a founder holds open (policy 20.7). One who is signed in
 * by another way, and has nothing else here, is left until that ends, a month at most.
 */
const unfinished = (sql: Sql, { before, now }: { before: Date; now: Date }) => sql`
  c.status NOT IN ('closed', 'suspended') AND c.created_at < ${before}
  AND NOT EXISTS (
    SELECT FROM terms_acceptances t WHERE t.user_id = c.user_id AND t.document = 'creator'
  )
  AND NOT EXISTS (
    SELECT FROM oauth_identities i WHERE i.user_id = c.user_id AND i.updated_at >= ${before}
  )
  AND (${holdsMore(sql, sql`c.user_id`)} OR NOT ${signedIn(sql, sql`c.user_id`, now)})
`;

/**
 * Closes the accounts of streamers who signed in and stopped there, 90 days after they last did
 * (Creator Terms 1.8, policy 7.11). Their code and page name stay taken; the rest goes, and if they
 * come back they start over like anybody else. A lead is one again, whom we do not invite again.
 */
export async function closeUnfinishedSignups(
  sql: postgres.Sql,
  { before, now, limit }: OldRows & { now: Date },
): Promise<number> {
  const due = await sql<{ creatorId: string; userId: string }[]>`
    SELECT c.id AS "creatorId", c.user_id AS "userId" FROM creators c
    WHERE ${unfinished(sql, { before, now })}
    ORDER BY c.created_at, c.id LIMIT ${limit}
  `;
  return forEachAccount(due, 'unfinished sign-ups', ({ creatorId, userId }) =>
    sql.begin(async (tx) => {
      if (!(await holdUser(tx, userId))) return false;
      await tx`SELECT FROM creators WHERE id = ${creatorId} FOR UPDATE`;
      // They may have come back, or agreed, a moment ago.
      const [still] = await tx<{ more: boolean }[]>`
        SELECT ${holdsMore(tx, tx`c.user_id`)} AS more FROM creators c
        WHERE c.id = ${creatorId} AND c.user_id = ${userId} AND ${unfinished(tx, { before, now })}
      `;
      if (!still) return false;
      await closeCreator(tx, { creatorId, cause: 'unfinished', now });
      await tx`
        UPDATE leads l SET creator_id = NULL, status = CASE (
          SELECT reason FROM suppressions s WHERE s.email_normalized = l.email_normalized
        ) WHEN 'unsubscribe' THEN 'unsubscribed' WHEN 'bounce' THEN 'bounced'
          WHEN 'complaint' THEN 'complained' ELSE 'engaged' END
        WHERE l.creator_id = ${creatorId}
      `;
      if (still.more) {
        await tx`DELETE FROM oauth_identities WHERE user_id = ${userId}`;
        await tx`SELECT release_closed_creator(${creatorId})`;
      } else {
        await emptyAccount(tx, userId, now);
      }
      return true;
    }),
  );
}

/** Accounts we made for a review copy only, whose copies were all taken back before `before`. */
const forReviewOnly = (sql: Sql, { before, now }: { before: Date; now: Date }) => sql`
  u.deleted_at IS NULL
  AND EXISTS (SELECT FROM entitlements e WHERE e.user_id = u.id AND e.kind = 'review')
  AND NOT EXISTS (SELECT FROM entitlements e WHERE e.user_id = u.id AND e.revoked_at >= ${before})
  AND NOT EXISTS (SELECT FROM creators c WHERE c.user_id = u.id)
  AND NOT ${holdsMore(sql, sql`u.id`)}
  AND NOT ${signedIn(sql, sql`u.id`, now)}
`;

/**
 * Empties the accounts that we made to give somebody a review copy, 30 days after it was taken back
 * unused (policy 8.8): the address was mistyped, or the copy was for somebody else.
 */
export async function forgetReviewAccounts(
  sql: postgres.Sql,
  { before, now, limit }: OldRows & { now: Date },
): Promise<number> {
  const due = await sql<{ id: string }[]>`
    SELECT u.id FROM users u WHERE ${forReviewOnly(sql, { before, now })}
    ORDER BY u.created_at, u.id LIMIT ${limit}
  `;
  return forEachAccount(due, 'accounts for a review copy', ({ id }) =>
    sql.begin(async (tx) => {
      if (!(await holdUser(tx, id))) return false;
      const [still] = await tx`
        SELECT 1 FROM users u WHERE u.id = ${id} AND ${forReviewOnly(tx, { before, now })}
      `;
      if (!still) return false;
      await emptyAccount(tx, id, now);
      return true;
    }),
  );
}
