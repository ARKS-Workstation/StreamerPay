import {
  deleteEventSub,
  dueEventSubs,
  eventSubByTwitchId,
  eventSubGone,
  eventSubHealth,
  recordEventSubFailure,
  recordEventSubMade,
  type Alerter,
  type DueEventSub,
  type EventSubType,
} from '@sp/db';
import {
  EVENTSUB_VERSIONS,
  eventSubSettings,
  isFinalRevocation,
  type EventSubSubscription,
  type TwitchEvent,
  type TwitchHelix,
} from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Keeps our EventSub subscriptions at Twitch as our list has them (plan 10.1). Every minute the
 * `eventsub-sync` job makes the ones that are missing and deletes the ones nobody wants any more.
 * No transaction is held while Twitch is asked, so every step can stop halfway and be found again
 * at the next run: a subscription that was made but never recorded comes back as "exists".
 */

export const EVENTSUB_SYNC_JOB = 'eventsub-sync';

const MINUTE = 60_000;

/** How long Twitch has to check our callback before the subscription is made again. */
export const EVENTSUB_CONFIRM_MINUTES = 10;

/** A wanted subscription that has not delivered for this long is an alert. */
export const EVENTSUB_LATE_MINUTES = 60;

/** Subscriptions looked at in one run, and calls made to Twitch at once. */
const BATCH = 500;
const LANES = 5;

/** Failures in a row after which a run stops: whatever is wrong is not about one subscription. */
const MAX_STREAK = 3;

export interface EventSubDeps {
  sql: postgres.Sql;
  helix: TwitchHelix;
  alerter: Alerter;
  clientId: string;
  /** `eventSubCallback(PUBLIC_ORIGIN)` */
  callback: string;
  /** TWITCH_EVENTSUB_SECRET */
  secret: string;
  clock?: () => Date;
  /** A run starts nothing new after this long. */
  budgetMs?: number;
}

export interface EventSubSync {
  made: number;
  removed: number;
  failed: number;
}

/** The wait after the nth failed try: a minute, doubling to an hour. */
const backoff = (attempts: number): number => Math.min(2 ** Math.min(attempts, 10), 60) * MINUTE;

/** What makes a subscription ours: its version, our callback and our secret. */
const settingsOf = ({ secret, callback }: EventSubDeps, type: EventSubType): string =>
  eventSubSettings(secret, { type, version: EVENTSUB_VERSIONS[type], callback });

const conditionOf = (
  { clientId }: EventSubDeps,
  { twitchUserId }: Pick<DueEventSub, 'twitchUserId'>,
): Record<string, string> =>
  twitchUserId === null ? { client_id: clientId } : { broadcaster_user_id: twitchUserId };

/** The application has as many subscriptions as Twitch allows it. */
class EventSubLimitError extends Error {
  constructor() {
    super('the application is at its EventSub limit');
    this.name = 'EventSubLimitError';
  }
}

export async function syncEventSub(
  deps: EventSubDeps,
  signal?: AbortSignal,
): Promise<EventSubSync> {
  const { sql, helix } = deps;
  const clock = deps.clock ?? (() => new Date());
  const options = { signal };
  const deadline = performance.now() + (deps.budgetMs ?? 40_000);
  const result: EventSubSync = { made: 0, removed: 0, failed: 0 };

  // Asked for at most once a run, and only when Twitch has something we do not know of.
  let listing: Promise<EventSubSubscription[]> | undefined;
  const listed = () =>
    (listing ??= helix.subscriptions(options).then(({ subscriptions }) => subscriptions));

  const make = async (row: DueEventSub): Promise<void> => {
    const { type } = row;
    const condition = conditionOf(deps, row);
    const create = () =>
      helix.createSubscription(
        {
          type,
          version: EVENTSUB_VERSIONS[type],
          condition,
          callback: deps.callback,
          secret: deps.secret,
        },
        options,
      );
    let made = await create();
    if (made.outcome === 'exists') {
      // Made by us without our having recorded it: which secret it has, nobody knows, so it goes.
      const same = (await listed()).find(
        (one) =>
          one.type === type &&
          Object.entries(condition).every(([key, value]) => one.condition[key] === value),
      );
      if (!same) throw new Error('Twitch has this subscription already, and does not list it');
      if (same.callback !== deps.callback) {
        throw new Error('this subscription delivers elsewhere: another deployment shares our app');
      }
      await helix.deleteSubscription(same.id, options);
      made = await create();
    }
    if (made.outcome === 'limit') throw new EventSubLimitError();
    if (made.outcome === 'exists') throw new Error('Twitch has this subscription already, still');
    const wait = Math.max(EVENTSUB_CONFIRM_MINUTES * MINUTE, backoff(row.attempts));
    const recorded = await recordEventSubMade(sql, {
      id: row.id,
      twitchId: made.subscription.id,
      settings: settingsOf(deps, type),
      confirmBy: new Date(clock().getTime() + wait),
    });
    if (!recorded) await helix.deleteSubscription(made.subscription.id, options);
  };

  const settle = async (row: DueEventSub): Promise<void> => {
    if (row.twitchId) await helix.deleteSubscription(row.twitchId, options);
    if (row.twitchId || !row.wanted) {
      await eventSubGone(sql, { id: row.id, twitchId: row.twitchId, now: clock() });
    }
    if (row.wanted) {
      await make(row);
      result.made += 1;
    } else {
      result.removed += 1;
    }
  };

  const due = await dueEventSubs(sql, {
    now: clock(),
    settings: (Object.keys(EVENTSUB_VERSIONS) as EventSubType[]).map((type) =>
      settingsOf(deps, type),
    ),
    limit: BATCH,
  });
  let limited = false;
  let streak = 0;
  const lane = async (): Promise<void> => {
    while (!limited && streak < MAX_STREAK && !signal?.aborted && performance.now() < deadline) {
      const row = due.shift();
      if (!row) return;
      try {
        await settle(row);
        streak = 0;
      } catch (error) {
        if (error instanceof EventSubLimitError) limited = true;
        else streak += 1;
        result.failed += 1;
        await recordEventSubFailure(sql, {
          id: row.id,
          error: error instanceof Error ? error.message : String(error),
          nextAttemptAt: new Date(clock().getTime() + backoff(row.attempts)),
        });
      }
    }
  };
  await Promise.all(Array.from({ length: LANES }, lane));
  await reportHealth(deps, clock(), limited, result.made);
  return result;
}

/** Raises what needs a founder, and clears what no longer does (plan 3.8). */
async function reportHealth(
  { sql, alerter }: EventSubDeps,
  now: Date,
  limited: boolean,
  made: number,
): Promise<void> {
  const lateBefore = new Date(now.getTime() - EVENTSUB_LATE_MINUTES * MINUTE);
  const { waiting, late, lateSince, lastError } = await eventSubHealth(sql, lateBefore);
  if (late > 0) {
    await alerter.raise({
      key: 'eventsub_missing',
      title: `Twitch monitoring: ${late} subscriptions have not worked for over an hour`,
      detail: {
        subscriptions: late,
        since: lateSince?.toISOString() ?? null,
        lastError: lastError ?? 'Twitch never checked our callback, or our answer failed',
      },
    });
  }
  if (limited) {
    await alerter.raise({
      key: 'eventsub_limit',
      title: 'Twitch takes no more EventSub subscriptions from us',
      detail: { waiting, fix: 'Ask Twitch for a higher limit, or see why so many cost something.' },
    });
  }
  for (const { key, lastSeenAt } of await alerter.open(['eventsub_'])) {
    const over =
      key === 'eventsub_missing'
        ? late === 0
        : key === 'eventsub_limit'
          ? !limited && (made > 0 || waiting === 0)
          : // A revocation is over once everything delivers again and an hour has been quiet.
            key.startsWith('eventsub_revoked:') && waiting === 0 && lastSeenAt < lateBefore;
    if (over) await alerter.clear(key);
  }
}

/**
 * Twitch ended one of our subscriptions (plan 3.8, 10.1): the founders are told, once per reason
 * while it lasts, and it is made again where that is allowed. Our application's own subscription
 * depends on no account, so it always comes back.
 */
export async function handleRevocation(
  { sql, alerter }: Pick<EventSubDeps, 'sql' | 'alerter'>,
  { subscriptionId, reason }: Extract<TwitchEvent, { type: 'revocation' }>,
  now: Date,
): Promise<string> {
  const row = await eventSubByTwitchId(sql, subscriptionId);
  if (!row) return 'no longer ours';
  const final = row.twitchUserId !== null && isFinalRevocation(reason);
  // Told first: once the row has changed, a second try would find nothing to tell.
  if (row.wanted) {
    await alerter.raise({
      key: `eventsub_revoked:${reason}`,
      title: `Twitch revoked an EventSub subscription (${reason.replaceAll('_', ' ')})`,
      detail: {
        subscription: row.type,
        reason,
        next: final
          ? 'It is not made again: the account, or its permission, is gone.'
          : reason === 'version_removed'
            ? 'It is made again once EVENTSUB_VERSIONS names a version Twitch still has.'
            : 'It is being made again.',
      },
    });
  }
  if (final) {
    await deleteEventSub(sql, row.id);
    return 'not made again';
  }
  const error = `Twitch revoked it: ${reason}`;
  await eventSubGone(sql, { id: row.id, twitchId: subscriptionId, now, error });
  return 'to be made again';
}

export const eventSubSyncJob = (deps: EventSubDeps) =>
  defineJob<Record<string, never>>({
    name: EVENTSUB_SYNC_JOB,
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    // Beyond its own budget: the calls it has started, each of which may wait for the rate limit.
    expireInSeconds: 180,
    handler: async (_payload, context) => {
      const result = await syncEventSub(deps, context.signal);
      if (result.made > 0 || result.removed > 0 || result.failed > 0) {
        context.log.info(result, 'EventSub subscriptions');
      }
    },
  });
