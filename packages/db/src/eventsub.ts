import type postgres from 'postgres';

import type { EVENTSUB_TYPES } from './schema/monitoring';

/**
 * Twitch EventSub (plan 10.1, migration 0050): the events Twitch sends us, stored until they have
 * been handled, and our list of the subscriptions that bring them. The list is always changed
 * first, and the worker then makes it so at Twitch, so whatever is lost between the two is put
 * right from the list.
 */

export type EventSubType = (typeof EVENTSUB_TYPES)[number];

type Sql = postgres.Sql | postgres.TransactionSql;

/** The job that handles a stored Twitch event; `{ eventId }` is its payload. */
export const TWITCH_EVENT_JOB = 'twitch-event';

/**
 * Its retry policy, shared by the api, which queues it, and the worker. Fifty minutes in all: later
 * than that, "live now" is no longer worth knowing.
 */
export const TWITCH_EVENT_POLICY = {
  retryLimit: 10,
  retryDelaySeconds: 10,
  retryDelayMaxSeconds: 600,
  expireInSeconds: 300,
} as const;

/**
 * Whether an event of this type about this account is one we asked for: the account is a creator's
 * channel we watch, and the creator has not closed their account. A user who revokes our
 * application counts while we watch anything of theirs.
 */
export async function expectsTwitchEvent(
  sql: Sql,
  type: EventSubType,
  twitchUserId: string,
): Promise<boolean> {
  const [row] = await sql`
    SELECT 1 FROM eventsub_subscriptions s JOIN creators c ON c.id = s.creator_id
    WHERE s.twitch_user_id = ${twitchUserId} AND s.wanted AND c.status <> 'closed'
      AND (s.type = ${type} OR ${type} = 'user.authorization.revoke')
    LIMIT 1
  `;
  return row !== undefined;
}

/** What a streamer's channel is watched with. */
const CHANNEL_TYPES: EventSubType[] = ['stream.online', 'stream.offline', 'channel.update'];

/**
 * Puts a streamer's Twitch channel on the list, in the transaction that proves it is theirs: the
 * worker then finds it, whatever becomes of the sign-in. Signing in again changes nothing, and
 * after they had left (`forgetTwitchChannel`) it starts again. An ID Twitch would not know is
 * passed over, since nothing here may stop a sign-in.
 */
export async function watchTwitchChannel(
  tx: postgres.TransactionSql,
  channel: { creatorId: string; twitchUserId: string; now: Date },
): Promise<void> {
  await tx`
    INSERT INTO eventsub_subscriptions AS s
      (type, creator_id, twitch_user_id, waiting_since, next_attempt_at)
    SELECT type, c.id, ${channel.twitchUserId}, ${channel.now}, ${channel.now}
    FROM creators c, unnest(${CHANNEL_TYPES}::text[]) AS t (type)
    WHERE c.id = ${channel.creatorId} AND c.status <> 'closed'
      AND ${channel.twitchUserId} ~ '^[0-9]{1,20}$'
    ON CONFLICT (type, twitch_user_id) DO UPDATE
      SET wanted = true, attempts = 0, waiting_since = EXCLUDED.waiting_since,
          next_attempt_at = EXCLUDED.next_attempt_at
      WHERE NOT s.wanted
  `;
}

/**
 * Stops watching a Twitch channel and deletes what watching it had stored (plan 10.1, 10.6): when
 * its owner revokes our application, or closes their account. Their account with us, the channel
 * they proved and their code stay. False when the channel was not being watched.
 */
export async function forgetTwitchChannel(
  tx: postgres.TransactionSql,
  { twitchUserId, now }: { twitchUserId: string; now: Date },
): Promise<boolean> {
  const [row] = await tx<{ creatorId: string }[]>`
    UPDATE eventsub_subscriptions SET wanted = false, attempts = 0, next_attempt_at = ${now}
    WHERE twitch_user_id = ${twitchUserId} AND wanted
    RETURNING creator_id AS "creatorId"
  `;
  if (!row) return false;
  await tx`DELETE FROM live_status WHERE creator_id = ${row.creatorId} AND platform = 'twitch'`;
  await tx`DELETE FROM streams WHERE platform = 'twitch' AND platform_channel_id = ${twitchUserId}`;
  return true;
}

/** When the owner of this Twitch account last signed in to us with it. */
export async function lastTwitchSignIn(sql: Sql, twitchUserId: string): Promise<Date | null> {
  const [row] = await sql<{ at: Date }[]>`
    SELECT updated_at AS at FROM oauth_identities
    WHERE provider = 'twitch' AND provider_subject = ${twitchUserId}
  `;
  return row?.at ?? null;
}

/** A stored event nobody has handled yet; null when it has been, or is not there. */
export async function pendingTwitchEvent(
  sql: Sql,
  eventId: string,
): Promise<{ type: string; payload: unknown } | null> {
  const [event] = await sql<{ type: string; payload: unknown }[]>`
    SELECT type, payload FROM provider_events
    WHERE provider = 'twitch' AND event_id = ${eventId} AND processed_at IS NULL
  `;
  return event ?? null;
}

/**
 * Marks an event handled and forgets what it said (10.6). The row stays for its message ID alone,
 * so a repeat is still known for one.
 */
export async function finishTwitchEvent(sql: Sql, eventId: string, now: Date): Promise<void> {
  await sql`
    UPDATE provider_events SET processed_at = ${now}, payload = '{}'
    WHERE provider = 'twitch' AND event_id = ${eventId} AND processed_at IS NULL
  `;
}

/**
 * Events are kept for a day, handled or not: a repeat is refused by its time after ten minutes,
 * and what a channel did yesterday is of no use to anyone.
 */
export const TWITCH_EVENT_RETENTION_HOURS = 24;

export async function pruneTwitchEvents(
  sql: Sql,
  now: Date,
): Promise<{ deleted: number; unhandled: number }> {
  const cutoff = new Date(now.getTime() - TWITCH_EVENT_RETENTION_HOURS * 3_600_000);
  const rows = await sql<{ unhandled: boolean }[]>`
    DELETE FROM provider_events WHERE provider = 'twitch' AND received_at < ${cutoff}
    RETURNING processed_at IS NULL AS unhandled
  `;
  return { deleted: rows.length, unhandled: rows.filter((row) => row.unhandled).length };
}

/** A subscription there is something to do about at Twitch. */
export interface DueEventSub {
  id: string;
  type: EventSubType;
  /** The channel it watches; null for the application's own. */
  twitchUserId: string | null;
  wanted: boolean;
  /** Twitch's ID for it, if it was made there. */
  twitchId: string | null;
  /** Tries since it last delivered. */
  attempts: number;
}

/**
 * What is due now: subscriptions nobody wants any more, and wanted ones that have not been made,
 * were not confirmed in time, or were made with settings other than ours (`eventSubSettings`).
 * Those that have failed least come first, so one that never works holds up no new streamer's.
 */
export async function dueEventSubs(
  sql: Sql,
  { now, settings, limit }: { now: Date; settings: readonly string[]; limit: number },
): Promise<DueEventSub[]> {
  return sql<DueEventSub[]>`
    SELECT id, type, twitch_user_id AS "twitchUserId", wanted, twitch_id AS "twitchId", attempts
    FROM eventsub_subscriptions
    WHERE next_attempt_at <= ${now}
      AND (NOT wanted OR confirmed_at IS NULL OR settings IS NULL
           OR settings <> ALL(${[...settings]}::text[]))
    ORDER BY attempts, wanted, next_attempt_at, id
    LIMIT ${limit}
  `;
}

/**
 * Twitch has made the subscription. Its check of our callback may have been answered already
 * (`confirmEventSub`), which this leaves as it is. False when the row is gone meanwhile, and the
 * subscription with it should go.
 */
export async function recordEventSubMade(
  sql: Sql,
  made: { id: string; twitchId: string; settings: string; confirmBy: Date },
): Promise<boolean> {
  const updated = await sql`
    UPDATE eventsub_subscriptions
    SET twitch_id = ${made.twitchId}, settings = ${made.settings}, last_error = NULL,
        confirmed_at = CASE WHEN twitch_id = ${made.twitchId} THEN confirmed_at END,
        attempts = CASE WHEN twitch_id = ${made.twitchId} AND confirmed_at IS NOT NULL THEN 0
                        ELSE attempts + 1 END,
        next_attempt_at = ${made.confirmBy}
    WHERE id = ${made.id}
  `;
  return updated.count === 1;
}

/**
 * Our api has answered Twitch's check, so the subscription delivers from now on. It is found by
 * what it watches, because the check can come before the worker has stored its ID.
 */
export async function confirmEventSub(
  sql: Sql,
  confirmed: {
    type: string;
    twitchUserId: string | null;
    twitchId: string;
    settings: string;
    now: Date;
  },
): Promise<boolean> {
  const updated = await sql`
    UPDATE eventsub_subscriptions
    SET twitch_id = ${confirmed.twitchId}, settings = ${confirmed.settings},
        confirmed_at = ${confirmed.now}, attempts = 0, last_error = NULL
    WHERE type = ${confirmed.type}
      AND twitch_user_id IS NOT DISTINCT FROM ${confirmed.twitchUserId}
  `;
  return updated.count === 1;
}

/** A try failed; the next is due at `nextAttemptAt`. */
export async function recordEventSubFailure(
  sql: Sql,
  failure: { id: string; error: string; nextAttemptAt: Date },
): Promise<void> {
  await sql`
    UPDATE eventsub_subscriptions
    SET attempts = attempts + 1, last_error = ${failure.error.slice(0, 300)},
        next_attempt_at = ${failure.nextAttemptAt}
    WHERE id = ${failure.id}
  `;
}

/**
 * Twitch no longer has the subscription (`twitchId`; null when it was never made). A row nobody
 * wants goes with it; a wanted one is missing from now on, and due at once.
 */
export async function eventSubGone(
  sql: postgres.Sql,
  gone: { id: string; twitchId: string | null; now: Date; error?: string },
): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`
      UPDATE eventsub_subscriptions
      SET twitch_id = NULL, confirmed_at = NULL, settings = NULL,
          last_error = ${gone.error?.slice(0, 300) ?? null},
          waiting_since = CASE WHEN confirmed_at IS NULL THEN waiting_since ELSE ${gone.now} END,
          next_attempt_at = ${gone.now}
      WHERE id = ${gone.id} AND twitch_id IS NOT DISTINCT FROM ${gone.twitchId}
    `;
    await tx`
      DELETE FROM eventsub_subscriptions
      WHERE id = ${gone.id} AND NOT wanted AND twitch_id IS NULL
    `;
  });
}

/** Our row for a subscription Twitch names; null when it is not, or no longer, ours. */
export async function eventSubByTwitchId(
  sql: Sql,
  twitchId: string,
): Promise<Pick<DueEventSub, 'id' | 'type' | 'twitchUserId' | 'wanted'> | null> {
  const [row] = await sql<Pick<DueEventSub, 'id' | 'type' | 'twitchUserId' | 'wanted'>[]>`
    SELECT id, type, twitch_user_id AS "twitchUserId", wanted
    FROM eventsub_subscriptions WHERE twitch_id = ${twitchId}
  `;
  return row ?? null;
}

/** A subscription on our list, as the daily comparison with Twitch's reads it. */
export interface ListedEventSub {
  id: string;
  type: EventSubType;
  twitchUserId: string | null;
  twitchId: string | null;
  confirmedAt: Date | null;
}

/** The whole list, whatever the state of each. */
export async function listEventSubs(sql: Sql): Promise<ListedEventSub[]> {
  return sql<ListedEventSub[]>`
    SELECT id, type, twitch_user_id AS "twitchUserId", twitch_id AS "twitchId",
           confirmed_at AS "confirmedAt"
    FROM eventsub_subscriptions ORDER BY id
  `;
}

export interface EventSubHealth {
  /** Wanted subscriptions that do not deliver. */
  waiting: number;
  /** Those that have not since before the given time. */
  late: number;
  /** The oldest of the late ones. */
  lateSince: Date | null;
  /** What Twitch, or the network, said at the latest failed try of a late one. */
  lastError: string | null;
}

export async function eventSubHealth(sql: Sql, lateBefore: Date): Promise<EventSubHealth> {
  const [row] = await sql<EventSubHealth[]>`
    SELECT count(*)::int AS waiting,
           count(*) FILTER (WHERE waiting_since < ${lateBefore})::int AS late,
           min(waiting_since) FILTER (WHERE waiting_since < ${lateBefore}) AS "lateSince",
           (array_agg(last_error ORDER BY next_attempt_at DESC)
             FILTER (WHERE waiting_since < ${lateBefore} AND last_error IS NOT NULL))[1]
             AS "lastError"
    FROM eventsub_subscriptions
    WHERE wanted AND confirmed_at IS NULL
  `;
  return row ?? { waiting: 0, late: 0, lateSince: null, lastError: null };
}
