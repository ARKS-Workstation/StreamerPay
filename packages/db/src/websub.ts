import type postgres from 'postgres';

import { writeLiveStatus } from './youtube-live';

/**
 * YouTube's WebSub (plan 10.2, migration 0054): our list of the channels whose uploads the hub tells
 * us about. As with Twitch's EventSub, the list is changed first and the worker then asks the hub,
 * so whatever is lost between the two is asked for again. The hub answers later, by calling our
 * callback, which may come before the worker has heard that its request arrived.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * Puts a streamer's YouTube channel on the list, in the transaction that proves it is theirs.
 * Proving it again changes nothing, and after they had left (`forgetYouTubeChannel`) it starts
 * again. An ID YouTube would not know is passed over, since nothing here may stop a sign-up. Their
 * dashboard no longer says that a channel of theirs was dropped (`youTubeState`).
 */
export async function watchYouTubeChannel(
  tx: postgres.TransactionSql,
  channel: { creatorId: string; channelId: string; now: Date },
): Promise<void> {
  await tx`
    INSERT INTO websub_subscriptions AS s (creator_id, channel_id, waiting_since, next_attempt_at,
                                           next_poll_at)
    SELECT c.id, ${channel.channelId}, ${channel.now}, ${channel.now}, ${channel.now}
    FROM creators c
    WHERE c.id = ${channel.creatorId} AND c.status <> 'closed'
      AND ${channel.channelId} ~ '^UC[A-Za-z0-9_-]{22}$'
    ON CONFLICT (channel_id) DO UPDATE
      SET creator_id = EXCLUDED.creator_id, wanted = true, attempts = 0,
          waiting_since = EXCLUDED.waiting_since, next_attempt_at = EXCLUDED.next_attempt_at,
          polled_at = NULL, next_poll_at = EXCLUDED.next_poll_at
      WHERE NOT s.wanted OR s.creator_id <> EXCLUDED.creator_id
  `;
  await tx`
    UPDATE creators SET youtube_dropped_at = NULL
    WHERE id = ${channel.creatorId} AND youtube_dropped_at IS NOT NULL
  `;
}

/**
 * Runs `body` with every YouTube channel of this one's streamer held for the transaction, so that
 * what is written about them is written one after the other, and nothing once the channel is no
 * longer watched. Null when it is not. The streamer comes before their channels, as in a sign-in,
 * so that the two never wait for each other (as in `streams.ts`).
 */
export async function holdingYouTube<T>(
  sql: postgres.Sql,
  channelId: string,
  body: (tx: postgres.TransactionSql, creatorId: string) => Promise<T>,
): Promise<T | null> {
  return sql.begin(async (tx) => {
    const held = await tx<{ creatorId: string; channelId: string }[]>`
      SELECT s.creator_id AS "creatorId", s.channel_id AS "channelId"
      FROM websub_subscriptions s JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
      WHERE s.wanted AND s.creator_id = (
        SELECT creator_id FROM websub_subscriptions WHERE channel_id = ${channelId}
      )
      ORDER BY s.id
      FOR KEY SHARE OF c FOR NO KEY UPDATE OF s
    `;
    const own = held.find((one) => one.channelId === channelId);
    return own ? body(tx, own.creatorId) : null;
  }) as Promise<T | null>;
}

/**
 * Stops watching a YouTube channel and deletes what watching it had stored (plan 10.6): when its
 * owner closes their account. False when the channel was not being watched.
 */
export async function forgetYouTubeChannel(
  tx: postgres.TransactionSql,
  { channelId, now }: { channelId: string; now: Date },
): Promise<boolean> {
  // First all of their channels, in the order `holdingYouTube` takes them, so that leaving with two
  // and handling a notice never wait for each other.
  await tx`
    SELECT 1 FROM websub_subscriptions
    WHERE creator_id = (
      SELECT creator_id FROM websub_subscriptions WHERE channel_id = ${channelId}
    )
    ORDER BY id
    FOR NO KEY UPDATE
  `;
  const [row] = await tx<{ creatorId: string }[]>`
    UPDATE websub_subscriptions SET wanted = false, attempts = 0, next_attempt_at = ${now}
    WHERE channel_id = ${channelId} AND wanted
    RETURNING creator_id AS "creatorId"
  `;
  if (!row) return false;
  const { creatorId } = row;
  await tx`DELETE FROM youtube_broadcasts WHERE channel_id = ${channelId}`;
  await tx`DELETE FROM videos WHERE platform_channel_id = ${channelId}`;
  // They may have another channel, and be live there.
  const [other] = await tx`
    SELECT 1 FROM websub_subscriptions WHERE creator_id = ${creatorId} AND wanted LIMIT 1
  `;
  if (other) await writeLiveStatus(tx, { creatorId, endedAt: null, at: now });
  else await tx`DELETE FROM live_status WHERE creator_id = ${creatorId} AND platform = 'youtube'`;
  return true;
}

/** Whose uploads the notices to this address are about; null when we do not watch them any more. */
export async function noticedChannel(sql: Sql, callbackId: string): Promise<string | null> {
  const [row] = await sql<{ channelId: string }[]>`
    SELECT s.channel_id AS "channelId"
    FROM websub_subscriptions s JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
    WHERE s.callback_id = ${callbackId} AND s.wanted
  `;
  return row?.channelId ?? null;
}

/** A subscription there is something to ask the hub about. */
export interface DueWebSub {
  id: string;
  channelId: string;
  /** Where the hub is to call: the end of our callback's address. */
  callbackId: string;
  wanted: boolean;
  /** Tries since the hub last confirmed it. */
  attempts: number;
}

/**
 * What is due now: subscriptions nobody wants any more, and wanted ones that the hub has not
 * confirmed, whose lease is half over, or that were asked for with other settings than ours
 * (`webSubSettings`). Those that have failed least come first, and new ones before those to end.
 */
export async function dueWebSubs(
  sql: Sql,
  { now, settings, limit }: { now: Date; settings: string; limit: number },
): Promise<DueWebSub[]> {
  return sql<DueWebSub[]>`
    SELECT id, channel_id AS "channelId", callback_id AS "callbackId", wanted, attempts
    FROM websub_subscriptions
    WHERE next_attempt_at <= ${now}
      OR (wanted AND attempts = 0 AND settings IS DISTINCT FROM ${settings})
    ORDER BY attempts, wanted DESC, next_attempt_at, id
    LIMIT ${limit}
  `;
}

/**
 * We are about to ask the hub for a subscription, or to end it. Written down first, because the
 * hub may call our callback before its answer has reached us. Unless it does by `retryAt`, it is
 * asked again.
 */
export async function recordWebSubAsked(
  sql: Sql,
  asked: { id: string; settings: string; now: Date; retryAt: Date },
): Promise<void> {
  await sql`
    UPDATE websub_subscriptions
    SET settings = ${asked.settings}, attempts = attempts + 1, last_error = NULL,
        waiting_since = least(waiting_since, ${asked.now}), next_attempt_at = ${asked.retryAt}
    WHERE id = ${asked.id}
  `;
}

/** The hub did not take what was asked; the next try is due at `retryAt`. */
export async function recordWebSubFailure(
  sql: Sql,
  failure: { id: string; error: string; retryAt: Date },
): Promise<void> {
  // Without a try to its name it has been confirmed meanwhile: the request did arrive.
  await sql`
    UPDATE websub_subscriptions
    SET last_error = ${failure.error.slice(0, 300)}, next_attempt_at = ${failure.retryAt}
    WHERE id = ${failure.id} AND attempts > 0
  `;
}

/**
 * The hub asks whether we want a subscription: it delivers from now on, for as long as the lease,
 * and is due again when half of that is over. False when it is not on our list, or no longer
 * wanted, and the hub should hear so.
 */
export async function confirmWebSub(
  sql: Sql,
  lease: { callbackId: string; channelId: string; seconds: number; now: Date },
): Promise<boolean> {
  const after = (seconds: number) => new Date(lease.now.getTime() + seconds * 1000);
  const updated = await sql`
    UPDATE websub_subscriptions s
    SET confirmed_at = ${lease.now}, lease_until = ${after(lease.seconds)}, attempts = 0,
        waiting_since = ${after(lease.seconds / 2)}, next_attempt_at = ${after(lease.seconds / 2)},
        last_error = NULL
    FROM creators c
    WHERE c.id = s.creator_id AND c.status <> 'closed' AND s.wanted
      AND s.callback_id = ${lease.callbackId} AND s.channel_id = ${lease.channelId}
  `;
  return updated.count === 1;
}

/**
 * The hub says that it does not, or no longer, deliver a subscription. It is asked again when it
 * was going to be, and one that had been confirmed at once.
 */
export async function denyWebSub(
  sql: Sql,
  denied: { callbackId: string; channelId: string; reason: string; now: Date },
): Promise<boolean> {
  const updated = await sql`
    UPDATE websub_subscriptions
    SET confirmed_at = NULL, lease_until = NULL, last_error = ${denied.reason.slice(0, 300)},
        waiting_since = least(waiting_since, ${denied.now}),
        next_attempt_at = CASE WHEN attempts > 0 THEN next_attempt_at ELSE ${denied.now} END
    WHERE callback_id = ${denied.callbackId} AND channel_id = ${denied.channelId}
  `;
  return updated.count === 1;
}

/**
 * The hub asks whether a subscription may end. It may unless we still want it, and then its row
 * goes. One we know nothing of may end too: nothing here waits for what it brings.
 */
export async function endWebSub(
  sql: Sql,
  ended: { callbackId: string; channelId: string },
): Promise<boolean> {
  await sql`
    DELETE FROM websub_subscriptions
    WHERE callback_id = ${ended.callbackId} AND channel_id = ${ended.channelId} AND NOT wanted
  `;
  const [kept] = await sql`
    SELECT 1 FROM websub_subscriptions WHERE callback_id = ${ended.callbackId}
  `;
  return kept === undefined;
}

/**
 * Deletes what nobody wants and the hub no longer delivers: subscriptions whose lease is over, and
 * those it never confirmed, which it will now be told we do not want.
 */
export async function dropEndedWebSubs(sql: Sql, now: Date): Promise<number> {
  const deleted = await sql`
    DELETE FROM websub_subscriptions
    WHERE NOT wanted AND (lease_until IS NULL OR lease_until <= ${now})
  `;
  return deleted.count;
}

export interface WebSubHealth {
  /** Wanted subscriptions the hub should have confirmed before the given time, and has not. */
  late: number;
  /** Since when the oldest of them has been due. */
  lateSince: Date | null;
  /** When the first of them stops delivering, or did; null when none was ever confirmed. */
  leaseUntil: Date | null;
  /** What the hub, or the network, said at the latest failed try of a late one. */
  lastError: string | null;
}

export async function webSubHealth(sql: Sql, lateBefore: Date): Promise<WebSubHealth> {
  const [row] = await sql<WebSubHealth[]>`
    SELECT count(*)::int AS late, min(waiting_since) AS "lateSince",
           min(lease_until) AS "leaseUntil",
           (array_agg(last_error ORDER BY next_attempt_at DESC)
             FILTER (WHERE last_error IS NOT NULL))[1] AS "lastError"
    FROM websub_subscriptions
    WHERE wanted AND waiting_since < ${lateBefore}
  `;
  return row ?? { late: 0, lateSince: null, leaseUntil: null, lastError: null };
}
