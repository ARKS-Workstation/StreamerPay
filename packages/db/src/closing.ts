import { CLOSED_ACCOUNT_DAYS } from '@sp/config';
import { isUuid, type ClosingReason } from '@sp/domain';
import type postgres from 'postgres';

import { founderActor } from './account-change';
import { withAudit } from './audit';
import { forgetTwitchChannel } from './eventsub';
import type { OldRows } from './forgetting';
import { revokeUserSessions } from './sessions';
import { forgetYouTubeChannel } from './websub';

/**
 * Closing a streamer's account, emptying an account of its person, and coming back (M1b.47, M1b.44,
 * M1b.38a; Privacy Policy 7.11, 8.8 and 23; Creator Terms 1.8 and 30). Nothing of an account is
 * deleted that something else points to for good: its `creators` row stays with its code and its page
 * name, so that nobody else can take them, and its `users` row stays without an address.
 */

type Sql = postgres.Sql | postgres.TransactionSql;
type Id = postgres.PendingQuery<postgres.Row[]>;

/**
 * Why a streamer's account was closed. `unfinished`: they never agreed to the Creator Terms.
 * `asked`: they closed it themselves, or asked us to. The others are why we close one (30.10).
 */
export type ClosingCause = 'unfinished' | 'asked' | ClosingReason;

/**
 * Closes a streamer's account and deletes what was kept only while it was open. The caller holds the
 * `creators` row. An account that is closed already stays as it is, and what is left of it goes.
 *
 * A case about the account ends with it, but for a suspension whose review is not finished: what it
 * holds back of their money is still to be decided (Creator Terms 27.10). When they closed it themselves
 * and come back, their cases go on where they were (`reopen_closed_creator`, migration 0260): a warning
 * keeps the days that it gave them (27.5).
 */
export async function closeCreator(
  tx: postgres.TransactionSql,
  { creatorId, cause, now }: { creatorId: string; cause: ClosingCause; now: Date },
): Promise<void> {
  // The tier says something about the channel, which goes (policy 23.2): back to what everybody has.
  const [closed] = await tx<{ suspended: boolean }[]>`
    UPDATE creators c
    SET status = 'closed', tier = 'limited', paused_until = NULL, youtube_dropped_at = NULL
    FROM (SELECT id, status FROM creators WHERE id = ${creatorId} AND status <> 'closed') was
    WHERE c.id = was.id
    RETURNING was.status = 'suspended' AS suspended
  `;
  if (closed) {
    await tx`
      INSERT INTO creator_closures (creator_id, closed_at, cause, suspended)
      VALUES (${creatorId}, ${now}, ${cause}, ${closed.suspended})
    `;
    await tx`
      UPDATE account_cases SET ended_at = ${now}, outcome = 'closed'
      WHERE creator_id = ${creatorId} AND ended_at IS NULL
        AND (suspended_at IS NULL OR reviewed_at IS NOT NULL)
    `;
  }
  await forgetStreamer(tx, { creatorId, now, before: closed ? null : cutOff(now) });
}

/** The tables that hold nothing of a streamer whose account is closed. */
const WITH_THE_ACCOUNT = [
  'live_status',
  'streams',
  'videos',
  'channel_checks',
  'channels',
  'overlay_tokens',
  'overlay_settings',
  'dashboard_settings',
  'creator_notes',
  'payout_detail_changes',
];

/** The same, from which only `forget_closed_creator` deletes. */
const KEPT_FROM_US = ['page_takedowns', 'badge_settings', 'sale_events'];

/** What came of an account after it was closed goes when it is from before this. */
const cutOff = (now: Date) => new Date(now.getTime() - CLOSED_ACCOUNT_DAYS * 86_400_000);

/**
 * Deletes what is kept of a streamer only while their account is open: their channels and what
 * watching them stored, their settings and overlay links, what founders noted about them, what was
 * taken off their page, the emails to them and from them, their record from the form, and where their
 * dashboard was opened from.
 * `before` is null at the closing itself (`forget_closed_creator`, migration 0102). Two kinds of email
 * outlast it (0295): one that has not gone yet and tells the owner of a sign-in or a hold, and the one
 * from which the days are counted until their first bank details count.
 */
async function forgetStreamer(
  tx: postgres.TransactionSql,
  { creatorId, now, before }: { creatorId: string; now: Date; before: Date | null },
): Promise<void> {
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
  for (const table of WITH_THE_ACCOUNT) {
    await tx`DELETE FROM ${tx(table)} WHERE creator_id = ${creatorId}`;
  }
  await tx`SELECT forget_closed_creator(${creatorId}, ${before})`;
}

const isFounder = (sql: Sql, userId: Id) => sql`
  EXISTS (SELECT FROM founders f WHERE f.user_id = ${userId})
`;

/** Whether an account is for something besides streaming: a founder's, or one with a game. */
const holdsMore = (sql: Sql, userId: Id) => sql`(
  ${isFounder(sql, userId)}
  OR EXISTS (SELECT FROM orders o WHERE o.buyer_user_id = ${userId})
  OR EXISTS (SELECT FROM support_threads t WHERE t.buyer_user_id = ${userId})
  OR EXISTS (SELECT FROM entitlements e WHERE e.user_id = ${userId} AND e.status <> 'revoked')
  OR EXISTS (SELECT FROM devices d WHERE d.user_id = ${userId})
)`;

/** Whether somebody is signed in with an account. */
const signedIn = (sql: Sql, userId: Id, now: Date) => sql`
  EXISTS (
    SELECT FROM sessions s
    WHERE s.user_id = ${userId} AND s.revoked_at IS NULL
      AND s.idle_expires_at > ${now} AND s.absolute_expires_at > ${now}
  )
`;

/**
 * Holds an account as a sign-in does: its sign-in IDs, and then itself. False when it is gone.
 * `alone` also waits for whoever is giving it something, such as a session or a game, and keeps
 * others from doing so. That is for the jobs, which look whether it has anything. Whoever closes
 * their own account does not need it, and an owner of a row that points to it may hold the
 * streamer's row, which is taken next.
 */
async function holdUser(
  tx: postgres.TransactionSql,
  userId: string,
  { alone }: { alone: boolean },
): Promise<boolean> {
  await tx`SELECT FROM oauth_identities WHERE user_id = ${userId} ORDER BY id FOR UPDATE`;
  const held = await tx`
    SELECT FROM users WHERE id = ${userId} AND deleted_at IS NULL
    ${alone ? tx`FOR UPDATE` : tx`FOR NO KEY UPDATE`}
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
 * Takes a closed streamer's account off its owner, who keeps their own (`release_closed_creator`,
 * migration 0102). The ID of the account that it is on from here on, which is nobody's.
 */
async function releaseCreator(tx: postgres.TransactionSql, creatorId: string): Promise<string> {
  const [nobody] = await tx<{ id: string }[]>`SELECT release_closed_creator(${creatorId}) AS id`;
  if (!nobody) throw new Error('no such streamer');
  return nobody.id;
}

/**
 * Whether something is still on its way to somebody, so that we may have to write to them (policy
 * 23.1): something they bought is not settled, or they are owed money as a streamer. The first is an
 * order that is open, or a refund that went out since `before`: their bank can still send it back, and
 * then we ask them how else to pay it (Refund Policy 9.6). The second is a balance which no payout from
 * before `before` has paid, since a transfer can come back too, or an order from before their account
 * closed, with their code or a code of somebody they invited, that can still change it.
 */
const unsettled = (sql: Sql, userId: Id, before: Date) => sql`(
  EXISTS (
    SELECT FROM orders o WHERE o.buyer_user_id = ${userId} AND (
      order_is_open(o.id) OR EXISTS (
        SELECT FROM refunds r
        WHERE r.order_id = o.id AND r.status = 'succeeded' AND r.updated_at >= ${before}
      )
    )
  )
  OR EXISTS (
    SELECT FROM creators c
    LEFT JOIN creator_closures x ON x.creator_id = c.id AND x.reopened_at IS NULL
    WHERE c.user_id = ${userId} AND (
      0 < (
        SELECT coalesce(sum(e.amount_cents), 0) FROM ledger_entries e
        WHERE e.account_type = 'creator' AND e.account_id = c.id AND NOT EXISTS (
          SELECT FROM payout_items i JOIN payouts p ON p.id = i.payout_id
          WHERE i.ledger_entry_id = e.id AND i.released_at IS NULL
            AND p.status = 'paid' AND p.paid_at < ${before}
        )
      )
      OR EXISTS (
        SELECT FROM creator_codes k JOIN orders o ON o.creator_code_id = k.id
        WHERE o.status IN ('created', 'paid', 'partially_refunded', 'disputed')
          AND o.created_at < coalesce(x.closed_at, 'infinity')
          AND (k.creator_id = c.id OR k.creator_id IN (
            SELECT r.referred_creator_id FROM referrals r WHERE r.referrer_creator_id = c.id
          ))
          AND order_is_open(o.id)
      )
    )
  )
)`;

/**
 * Deletes the address of a deleted account, and what our email provider told us about it, unless
 * something is still on its way to its owner. The caller holds the account. True when it is gone.
 */
async function dropAddress(
  tx: postgres.TransactionSql,
  userId: string,
  before: Date,
): Promise<boolean> {
  const [account] = await tx<{ email: string }[]>`
    SELECT u.email FROM users u
    WHERE u.id = ${userId} AND u.deleted_at IS NOT NULL AND u.email IS NOT NULL
      AND NOT ${unsettled(tx, tx`u.id`, before)}
  `;
  if (!account) return false;
  await tx`UPDATE users SET email = NULL, email_normalized = NULL WHERE id = ${userId}`;
  // Somebody who closed their streamer's account only has another one with the same address.
  await tx`
    UPDATE provider_events SET payload = '{}'
    WHERE provider = 'resend' AND processed_at IS NOT NULL
      AND payload #> '{data,to}' ? ${account.email}
      AND NOT EXISTS (SELECT FROM users WHERE email = ${account.email} AND deleted_at IS NULL)
  `;
  return true;
}

/** What somebody closes: their streamer's account, or everything they have here. */
export type ClosingScope = 'creator' | 'account';

/** What somebody can close, and what to tell them before they do. */
export interface ClosingChoice {
  /** Everything. A founder cannot: the console opens with their account. */
  account: boolean;
  /** The streamer's account alone, since something else stays theirs: a game, or the console. */
  creator: boolean;
  /** They have a game of their own, not only a streamer's free copy. */
  games: boolean;
  /** Those games, by name. */
  titles: string[];
  /**
   * Money is on its way to them, or may be: their address stays until it has arrived. A streamer does
   * not hear of it: it says when somebody they invited has an order (Creator Terms 36.18).
   */
  waits: boolean;
}

/** The games that are an account's own, by name. */
const ownTitles = (sql: Sql, userId: Id) => sql`ARRAY(
  SELECT DISTINCT g.title FROM entitlements e JOIN games g ON g.id = e.game_id
  WHERE e.user_id = ${userId} AND e.kind IN ('purchase', 'review') AND e.status <> 'revoked'
  ORDER BY g.title
)`;

/** Whether an account has a game that is its own, and not a streamer's free copy. */
const ownsGame = (sql: Sql, userId: Id) => sql`EXISTS (
  SELECT FROM entitlements e
  WHERE e.user_id = ${userId} AND e.kind IN ('purchase', 'review') AND e.status <> 'revoked'
)`;

export async function closingChoice(
  sql: postgres.Sql,
  userId: string,
  now: Date,
): Promise<ClosingChoice> {
  const id = sql`${userId}::uuid`;
  const [row] = await sql<{ founder: boolean; titles: string[]; waits: boolean }[]>`
    SELECT ${isFounder(sql, id)} AS founder, ${ownTitles(sql, id)} AS titles,
           ${unsettled(sql, id, cutOff(now))} AS waits
  `;
  const { founder, titles, waits } = row ?? { founder: false, titles: [], waits: false };
  const games = titles.length > 0;
  return { account: !founder, creator: founder || games, games, titles, waits };
}

/**
 * Closes a streamer's account whose owner keeps theirs: it goes to an account of its own, which is
 * nobody's, with their sign-in IDs, so that they can come back to it and nobody else can get at it.
 * The caller holds both.
 */
async function closeStreamersSide(
  tx: postgres.TransactionSql,
  {
    userId,
    creatorId,
    cause,
    now,
  }: { userId: string; creatorId: string; cause: ClosingCause; now: Date },
): Promise<void> {
  await closeCreator(tx, { creatorId, cause, now });
  const nobody = await releaseCreator(tx, creatorId);
  await tx`
    UPDATE oauth_identities SET user_id = ${nobody}, scopes = '{}' WHERE user_id = ${userId}
  `;
  await dropAddress(tx, nobody, cutOff(now));
}

/**
 * Deletes an account with everything in it, its streamer's side and its games. The caller holds it.
 * A streamer's sign-in IDs stay: with them they, and nobody else, can come back.
 */
async function deleteAccount(
  tx: postgres.TransactionSql,
  {
    userId,
    creatorId,
    cause,
    now,
  }: { userId: string; creatorId: string | null; cause: ClosingCause; now: Date },
): Promise<void> {
  if (creatorId !== null) await closeCreator(tx, { creatorId, cause, now });
  await tx`DELETE FROM sessions WHERE user_id = ${userId}`;
  if (creatorId === null) await tx`DELETE FROM oauth_identities WHERE user_id = ${userId}`;
  else await tx`UPDATE oauth_identities SET scopes = '{}' WHERE user_id = ${userId}`;
  await tx`UPDATE users SET deleted_at = ${now} WHERE id = ${userId}`;
  // Held first and in order, as a payment and an activation hold them: none is under way after this.
  // A payment that comes later finds the account deleted, and goes back (`confirm` in payments.ts).
  await tx`SELECT FROM orders WHERE buyer_user_id = ${userId} ORDER BY id FOR NO KEY UPDATE`;
  await tx`SELECT FROM entitlements WHERE user_id = ${userId} ORDER BY id FOR NO KEY UPDATE`;
  await tx`
    UPDATE entitlements SET status = 'revoked', revoked_at = GREATEST(${now}, created_at)
    WHERE user_id = ${userId} AND status <> 'revoked'
  `;
  await tx`SELECT forget_player(${userId})`;
  await dropAddress(tx, userId, cutOff(now));
}

/**
 * Closes somebody's account because they asked, at once and in one transaction (plan 9.4; Creator
 * Terms section 30; policy section 23): a repeat, or a crash half-way through, ends in the same
 * state. They are signed out everywhere. What stays has no person in it any more, but for their
 * address while money is on its way to them, and the ID of the Twitch or Google account they signed
 * in with, with which they and nobody else can come back.
 *
 * Whoever has a game, or is a founder, can close their streamer's account alone, and then keeps
 * their own. Says what was closed, or `founder` when it was refused for that.
 */
export async function closeAccount(
  sql: postgres.Sql,
  { userId, scope, now }: { userId: string; scope: ClosingScope; now: Date },
): Promise<ClosingScope | 'founder'> {
  return sql.begin(async (tx) => {
    if (!(await holdUser(tx, userId, { alone: false }))) return 'account';
    const [creator] = await tx<{ id: string }[]>`
      SELECT id FROM creators WHERE user_id = ${userId} FOR UPDATE
    `;
    const keeps = await keepsOwn(tx, userId);
    if (scope === 'account' && keeps.founder) return 'founder';
    if (scope === 'creator') {
      if (!creator) return 'creator';
      if (keeps.founder || keeps.game) {
        await revokeUserSessions(tx, userId, now);
        await closeStreamersSide(tx, { userId, creatorId: creator.id, cause: 'asked', now });
        return 'creator';
      }
    }
    await deleteAccount(tx, { userId, creatorId: creator?.id ?? null, cause: 'asked', now });
    return 'account';
  }) as Promise<ClosingScope | 'founder'>;
}

/** Why a founder deletes the account of somebody who is no streamer. */
export type DeletionCause =
  /** They wrote to us and asked (policy 22.2). */
  | 'asked'
  /** Misuse that no milder step could stop (Buyer Terms 18.4). */
  | 'misuse';

export type DeletionProblem =
  /** There is no such account, or it is deleted already. */
  | 'not_found'
  /** The console opens with it. */
  | 'founder'
  /** It has a streamer's side, which closes on that streamer's page. */
  | 'creator'
  /** They would lose a game that they paid for (Buyer Terms 18.9). */
  | 'has_games';

/** An account that a founder cannot delete now; nothing was changed. */
export class DeletionError extends Error {
  constructor(
    readonly code: DeletionProblem,
    /** The games that stand in the way, by name. */
    readonly titles: readonly string[] = [],
  ) {
    super(`the account cannot be deleted: ${code}`);
    this.name = 'DeletionError';
  }
}

/**
 * Deletes somebody's account for a founder, as if they had pressed the button themselves
 * (`closeAccount`). For misuse it takes no game along that they paid for: the licences that the misuse
 * was about have ended by their own cases by then, and any other one stays theirs or is refunded first
 * (Buyer Terms 18.9). A dispute has its licence on hold, so that one waits as well.
 */
export function deleteForBuyer(
  sql: postgres.Sql,
  change: { userId: string; founderId: string; reason: string; cause: DeletionCause; now: Date },
): Promise<void> {
  const { userId, founderId, reason, cause, now } = change;
  if (!isUuid(userId)) return Promise.reject(new DeletionError('not_found'));
  return withAudit(
    sql,
    {
      ...{ actor: founderActor(founderId), action: 'account.delete', entity: `user:${userId}` },
      ...{ reason, now },
    },
    async (tx) => {
      if (!(await holdUser(tx, userId, { alone: false }))) throw new DeletionError('not_found');
      const streams = await tx`SELECT FROM creators WHERE user_id = ${userId} FOR UPDATE`;
      if (streams.count > 0) throw new DeletionError('creator');
      if ((await keepsOwn(tx, userId)).founder) throw new DeletionError('founder');
      const [paid] = await tx<{ titles: string[] }[]>`
        SELECT ARRAY(
          SELECT DISTINCT g.title FROM entitlements e JOIN games g ON g.id = e.game_id
          WHERE e.user_id = ${userId} AND e.kind = 'purchase' AND e.status <> 'revoked'
          ORDER BY g.title
        ) AS titles
      `;
      if (cause === 'misuse' && paid && paid.titles.length > 0) {
        throw new DeletionError('has_games', paid.titles);
      }
      await deleteAccount(tx, { userId, creatorId: null, cause: 'asked', now });
      return { before: null, after: { cause }, result: undefined };
    },
  );
}

/** What stays somebody's own when their streamer's account is closed. */
async function keepsOwn(
  tx: postgres.TransactionSql,
  userId: string,
): Promise<{ founder: boolean; game: boolean }> {
  const id = tx`${userId}::uuid`;
  const [keeps] = await tx<{ founder: boolean; game: boolean }[]>`
    SELECT ${isFounder(tx, id)} AS founder, ${ownsGame(tx, id)} AS game
  `;
  return { founder: keeps?.founder ?? false, game: keeps?.game ?? false };
}

/** A streamer's account and its owner's, held as a sign-in holds them. */
export interface HeldStreamer {
  creatorId: string;
  userId: string;
  handle: string;
  status: 'active' | 'paused' | 'suspended' | 'closed';
  /** Null once their account is deleted and no money is on its way to them. */
  email: string | null;
}

/**
 * Holds streamers' accounts with their owners', for a founder who changes who gets at them: the
 * sign-in IDs first, then the owners, then the streamers, as a sign-in and a closing do. Null when
 * one of them does not exist, or went to another owner this moment.
 */
export async function holdStreamers(
  tx: postgres.TransactionSql,
  creatorIds: readonly string[],
): Promise<HeldStreamer[] | null> {
  const ids = [...creatorIds];
  const owners = await tx<{ userId: string }[]>`
    SELECT user_id AS "userId" FROM creators WHERE id = ANY (${ids}::uuid[])
  `;
  const userIds = owners.map(({ userId }) => userId);
  await tx`
    SELECT FROM oauth_identities WHERE user_id = ANY (${userIds}::uuid[]) ORDER BY id FOR UPDATE
  `;
  await tx`SELECT FROM users WHERE id = ANY (${userIds}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
  await tx`SELECT FROM creators WHERE id = ANY (${ids}::uuid[]) ORDER BY id FOR UPDATE`;
  const held = await tx<HeldStreamer[]>`
    SELECT c.id AS "creatorId", c.user_id AS "userId", c.handle, c.status, u.email
    FROM creators c JOIN users u ON u.id = c.user_id
    WHERE c.id = ANY (${ids}::uuid[]) AND c.user_id = ANY (${userIds}::uuid[])
  `;
  if (held.length !== ids.length) return null;
  return ids.flatMap((id) => held.filter(({ creatorId }) => creatorId === id));
}

/**
 * Closes the account of a streamer whom the caller holds (`holdStreamers`), as a founder decided:
 * what `closeAccount` does when they press the button themselves. Whoever has a game, or is a
 * founder, keeps their own account.
 */
export async function closeForStreamer(
  tx: postgres.TransactionSql,
  { creatorId, userId }: Pick<HeldStreamer, 'creatorId' | 'userId'>,
  { cause, now }: { cause: Exclude<ClosingCause, 'unfinished'>; now: Date },
): Promise<void> {
  const keeps = await keepsOwn(tx, userId);
  if (keeps.founder || keeps.game) {
    await revokeUserSessions(tx, userId, now);
    await closeStreamersSide(tx, { userId, creatorId, cause, now });
  } else {
    await deleteAccount(tx, { userId, creatorId, cause, now });
  }
}

/**
 * The streamer's account of `userId` that is closed, and whether its owner can come back to it: they
 * closed it themselves, or a founder lets them. The caller holds it from here on.
 */
export async function holdClosedCreator(
  tx: postgres.TransactionSql,
  userId: string,
): Promise<{ creatorId: string; mayReturn: boolean } | null> {
  const [closed] = await tx<{ creatorId: string; mayReturn: boolean }[]>`
    SELECT c.id AS "creatorId", x.cause = 'asked' OR x.may_return_at IS NOT NULL AS "mayReturn"
    FROM creators c JOIN creator_closures x ON x.creator_id = c.id AND x.reopened_at IS NULL
    WHERE c.user_id = ${userId} AND c.status = 'closed'
    FOR UPDATE OF c
  `;
  return closed ? { ...closed } : null;
}

/**
 * Gives a streamer's account back to its owner, who may come back and signs in to join again (Creator
 * Terms 30.7), on the account that is theirs now (`to`). Its code, page name, money and invited
 * streamers are as they were. What was deleted stays deleted, and nothing of it works before they
 * agree to the terms again. The caller holds it and has made sure that it is theirs.
 */
export async function reopenCreator(
  tx: postgres.TransactionSql,
  { creatorId, from, to, now }: { creatorId: string; from: string; to: string; now: Date },
): Promise<void> {
  await tx`UPDATE oauth_identities SET user_id = ${to} WHERE user_id = ${from}`;
  await tx`SELECT reopen_closed_creator(${creatorId}, ${to}, ${now})`;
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

/** Whether a streamer `c` came back to an account that they had closed. */
const cameBack = (sql: Sql) => sql`
  EXISTS (SELECT FROM creator_closures x WHERE x.creator_id = c.id AND x.reopened_at IS NOT NULL)
`;

/**
 * Closes the accounts of streamers who signed in and stopped there, 90 days after they last did
 * (Creator Terms 1.8, policy 7.11). Their code and page name stay taken; the rest goes, and if they
 * come back they start over like anybody else. A lead is one again, whom we do not invite again.
 *
 * Whoever had closed their account before, came back and stopped there has it closed as it was: it
 * stays theirs to come back to, with its money (policy 23.3).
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
      if (!(await holdUser(tx, userId, { alone: true }))) return false;
      await tx`SELECT FROM creators WHERE id = ${creatorId} FOR UPDATE`;
      // They may have come back, or agreed, a moment ago.
      const [still] = await tx<{ more: boolean; before: boolean }[]>`
        SELECT ${holdsMore(tx, tx`c.user_id`)} AS more, ${cameBack(tx)} AS before FROM creators c
        WHERE c.id = ${creatorId} AND c.user_id = ${userId} AND ${unfinished(tx, { before, now })}
      `;
      if (!still) return false;
      if (still.before) {
        const closing = { userId, creatorId, cause: 'asked', now } as const;
        if (still.more) await closeStreamersSide(tx, closing);
        else await deleteAccount(tx, closing);
        return true;
      }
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
        await dropAddress(tx, await releaseCreator(tx, creatorId), cutOff(now));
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
      if (!(await holdUser(tx, id, { alone: true }))) return false;
      const [still] = await tx`
        SELECT 1 FROM users u WHERE u.id = ${id} AND ${forReviewOnly(tx, { before, now })}
      `;
      if (!still) return false;
      await emptyAccount(tx, id, now);
      return true;
    }),
  );
}

/** A closed streamer's account that something came of since, or that something was left of. */
const leftBehind = (sql: Sql, before: Date) => sql`
  c.status = 'closed' AND (
    EXISTS (
      SELECT FROM messages m
      WHERE m.creator_id = c.id AND coalesce(m.sent_at, m.cancelled_at) < ${before}
        AND NOT first_details_wait_for(m.id)
    )
    OR EXISTS (
      SELECT FROM inbound_replies r
      JOIN creator_closures x ON x.creator_id = r.creator_id AND x.reopened_at IS NULL
      WHERE r.creator_id = c.id
        AND CASE WHEN r.received_at > x.closed_at THEN r.settled_at < ${before}
                 ELSE r.settled_at IS NOT NULL OR x.closed_at < ${before} END
        AND NOT EXISTS (SELECT FROM reply_answers a WHERE a.reply_id = r.id)
    )
    OR EXISTS (SELECT FROM account_sightings s WHERE s.user_id = c.user_id)
    ${[...WITH_THE_ACCOUNT, ...KEPT_FROM_US].map(
      (table) => sql`OR EXISTS (SELECT FROM ${sql(table)} t WHERE t.creator_id = c.id)`,
    )}
  )
`;

/**
 * Deletes what closed accounts of streamers left behind (policy 23.1): the emails that had to go
 * out after the closing, what somebody wrote before it once it is answered or too late to answer,
 * what they wrote after it, about their last payout, once that was dealt with, and what was saved
 * in the very moment of the closing.
 */
export async function emptyClosedCreators(
  sql: postgres.Sql,
  { before, now, limit }: OldRows & { now: Date },
): Promise<number> {
  const due = await sql<{ id: string }[]>`
    SELECT c.id FROM creators c WHERE ${leftBehind(sql, before)} ORDER BY c.id LIMIT ${limit}
  `;
  return forEachAccount(due, 'closed accounts', ({ id }) =>
    sql.begin(async (tx) => {
      const held = await tx`
        SELECT FROM creators WHERE id = ${id} AND status = 'closed' FOR UPDATE
      `;
      if (held.count === 0) return false;
      await forgetStreamer(tx, { creatorId: id, now, before });
      return true;
    }),
  );
}

/** The tables with what somebody's copy of a game left behind. */
const OF_A_COPY = [
  'devices',
  'device_codes',
  'licence_tokens',
  'play_sessions',
  'game_events',
  'downloads',
];

/**
 * What a deleted account has that nothing keeps any more: its address, what is about its games, or an
 * email with news for everybody.
 */
const nowSettled = (sql: Sql, before: Date) => sql`
  u.deleted_at IS NOT NULL AND (
    (u.email IS NOT NULL AND NOT ${unsettled(sql, sql`u.id`, before)})
    OR EXISTS (SELECT FROM account_news_told t WHERE t.user_id = u.id)
    OR EXISTS (
      SELECT FROM support_threads t
      WHERE t.buyer_user_id = u.id AND (t.order_id IS NULL OR NOT order_is_open(t.order_id))
    )
    OR EXISTS (
      SELECT FROM entitlements e
      WHERE e.user_id = u.id AND (e.order_id IS NULL OR NOT order_is_open(e.order_id)) AND (
        false ${OF_A_COPY.map(
          (table) => sql`OR EXISTS (SELECT FROM ${sql(table)} t WHERE t.entitlement_id = e.id)`,
        )}
      )
    )
    OR EXISTS (
      SELECT FROM orders o JOIN messages m ON m.order_id = o.id
      WHERE o.buyer_user_id = u.id AND NOT order_is_open(o.id)
        AND (m.sent_at IS NOT NULL OR m.cancelled_at IS NOT NULL)
    )
  )
`;

/**
 * Deletes what deleted accounts kept until something was settled (policy 23.1): the address, once
 * the last payout has gone out and not come back, and what belongs to an order that was open.
 */
export async function emptyDeletedAccounts(
  sql: postgres.Sql,
  { before, limit }: OldRows,
): Promise<number> {
  const due = await sql<{ id: string }[]>`
    SELECT u.id FROM users u WHERE ${nowSettled(sql, before)} ORDER BY u.id LIMIT ${limit}
  `;
  return forEachAccount(due, 'deleted accounts', ({ id }) =>
    sql.begin(async (tx) => {
      const held = await tx`
        SELECT FROM users WHERE id = ${id} AND deleted_at IS NOT NULL FOR NO KEY UPDATE
      `;
      if (held.count === 0) return false;
      await tx`SELECT forget_player(${id})`;
      await dropAddress(tx, id, before);
      return true;
    }),
  );
}
