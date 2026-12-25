import {
  dueEventSubs,
  eventSubByTwitchId,
  eventSubGone,
  eventSubHealth,
  forgetTwitchChannel,
  lastTwitchSignIn,
  listEventSubs,
  recordEventSubFailure,
  recordEventSubMade,
  type Alerter,
  type DueEventSub,
  type EventSubType,
  type ListedEventSub,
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
import { backoffMs, inLanes } from './lanes';
import type { TwitchEventOutcome } from './twitch-events';

/**
 * Keeps our EventSub subscriptions at Twitch as our list has them (plan 10.1). Every minute the
 * `eventsub-sync` job makes the ones that are missing and deletes the ones nobody wants any more.
 * No transaction is held while Twitch is asked, so every step can stop halfway and be found again
 * at the next run: a subscription that was made but never recorded comes back as "exists". Once a
 * day `eventsub-reconcile` compares the list with what Twitch really has.
 */

export const EVENTSUB_SYNC_JOB = 'eventsub-sync';
export const EVENTSUB_RECONCILE_JOB = 'eventsub-reconcile';

const MINUTE = 60_000;

/** How long Twitch has to check our callback before the subscription is made again. */
export const EVENTSUB_CONFIRM_MINUTES = 10;

/** A wanted subscription that has not delivered for this long is an alert. */
export const EVENTSUB_LATE_MINUTES = 60;

/** Subscriptions looked at in one run. */
const BATCH = 500;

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
    const wait = Math.max(EVENTSUB_CONFIRM_MINUTES * MINUTE, backoffMs(row.attempts));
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
  await inLanes(due, {
    work: settle,
    ends: (error) => (limited ||= error instanceof EventSubLimitError),
    failed: async (row, error) => {
      result.failed += 1;
      await recordEventSubFailure(sql, {
        id: row.id,
        error: error instanceof Error ? error.message : String(error),
        nextAttemptAt: new Date(clock().getTime() + backoffMs(row.attempts)),
      });
    },
    budgetMs: deps.budgetMs ?? 40_000,
    signal,
  });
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
 * while it lasts, and it is made again where that is allowed. Where it is not, the account or its
 * permission is gone, and with it what watching it had stored. Our application's own subscription
 * depends on no account, so it always comes back.
 */
export async function handleRevocation(
  { sql, alerter }: Pick<EventSubDeps, 'sql' | 'alerter'>,
  { subscriptionId, reason }: Extract<TwitchEvent, { type: 'revocation' }>,
  now: Date,
): Promise<string> {
  const row = await eventSubByTwitchId(sql, subscriptionId);
  if (!row) return 'no longer ours';
  const { twitchUserId } = row;
  const leaving = twitchUserId !== null && isFinalRevocation(reason);
  // Told first: once the row has changed, a second try would find nothing to tell.
  if (row.wanted) {
    await alerter.raise({
      key: `eventsub_revoked:${reason}`,
      title: `Twitch revoked an EventSub subscription (${reason.replaceAll('_', ' ')})`,
      detail: {
        subscription: row.type,
        reason,
        next: leaving
          ? 'We stop watching the channel: the account, or its permission, is gone.'
          : reason === 'version_removed'
            ? 'It is made again once EVENTSUB_VERSIONS names a version Twitch still has.'
            : 'It is being made again.',
      },
    });
  }
  if (leaving) await sql.begin((tx) => forgetTwitchChannel(tx, { twitchUserId, now }));
  const error = `Twitch revoked it: ${reason}`;
  await eventSubGone(sql, { id: row.id, twitchId: subscriptionId, now, error });
  return leaving ? 'no longer watched' : 'to be made again';
}

/** How long after a sign-in word of a revocation may be about the token we ended ourselves. */
export const SIGN_IN_ECHO_MINUTES = 10;

/**
 * Somebody revoked our application (plan 10.1, "leaving users"): their subscriptions and what
 * watching them had stored are deleted. A later sign-in has already undone it.
 *
 * Every sign-in ends with us revoking its token (10.6), and Twitch does not say whether that sends
 * this event too. So one sent just after a sign-in is looked at again once the subscriptions are
 * surely made: they cost nothing for as long as their owner authorizes us.
 */
export async function handleAuthorizationRevoke(
  { sql, helix }: Pick<EventSubDeps, 'sql' | 'helix'>,
  { userId, at }: Extract<TwitchEvent, { type: 'user.authorization.revoke' }>,
  now: Date,
): Promise<TwitchEventOutcome> {
  const signedInAt = await lastTwitchSignIn(sql, userId);
  if (signedInAt && at <= signedInAt) return 'signed in again since';
  const settled = (signedInAt?.getTime() ?? 0) + SIGN_IN_ECHO_MINUTES * MINUTE;
  if (at.getTime() < settled) {
    const wait = Math.ceil((settled - now.getTime()) / 1000);
    if (wait > 0) return { again: wait, why: 'sent just after a sign-in' };
    const { subscriptions } = await helix.subscriptions({ userId });
    if (!subscriptions.some(({ cost }) => cost > 0)) return 'still authorized';
  }
  const watched = await sql.begin((tx) => forgetTwitchChannel(tx, { twitchUserId: userId, now }));
  return watched ? 'no longer watched' : 'was not watched';
}

/** Above this share of what Twitch allows our application, the founders are told. */
const COST_ALERT_SHARE = 0.8;

/**
 * More streamers than this, and more than this share of all, do not disconnect us within a day
 * without a word from Twitch, and never all of them. If it looks so, we rather read Twitch wrong,
 * and nobody is forgotten.
 */
const LEAVING_AT_ONCE = { channels: 5, share: 0.1 } as const;

export interface EventSubReconcile {
  /** On our list and working as far as we knew, but not at Twitch: to be made again. */
  missing: number;
  /** At Twitch for our callback, but not on our list: deleted. */
  strays: number;
  /** Channels whose owners disconnected us without our hearing of it: watched no longer. */
  left: number;
}

/**
 * Forgets the channels whose owners no longer authorize us (Creator Terms 25.5). Twitch says so in
 * a message (`handleAuthorizationRevoke`), which may be lost. What tells as well is that their
 * subscriptions cost something from then on. Gives the channels that are watched no longer.
 */
async function forgetThoseWhoLeft(
  { sql, alerter }: Pick<EventSubDeps, 'sql' | 'alerter'>,
  rows: readonly ListedEventSub[],
  atTwitch: ReadonlyMap<string, { cost: number }>,
  now: Date,
): Promise<Set<string>> {
  const watched = new Set<string>();
  const leaving = new Set<string>();
  for (const { wanted, twitchUserId, twitchId } of rows) {
    if (!wanted || !twitchUserId) continue;
    watched.add(twitchUserId);
    if ((atTwitch.get(twitchId ?? '')?.cost ?? 0) > 0) leaving.add(twitchUserId);
  }
  const { channels, share } = LEAVING_AT_ONCE;
  const all = leaving.size > 0 && leaving.size === watched.size;
  if (all || leaving.size > Math.max(channels, watched.size * share)) {
    await alerter.raise({
      key: 'eventsub_unauthorized',
      title: 'Twitch says that many streamers do not authorize us any more',
      detail: {
        channels: `${leaving.size} of ${watched.size}`,
        next: 'We go on watching all of them until somebody has looked into it.',
      },
    });
    return new Set();
  }
  await alerter.clear('eventsub_unauthorized');
  const justNow = new Date(now.getTime() - SIGN_IN_ECHO_MINUTES * MINUTE);
  const left = new Set<string>();
  for (const twitchUserId of leaving) {
    // Their subscriptions may not have been made anew yet.
    const signedInAt = await lastTwitchSignIn(sql, twitchUserId);
    if (signedInAt && signedInAt > justNow) continue;
    await sql.begin((tx) => forgetTwitchChannel(tx, { twitchUserId, now }));
    left.add(twitchUserId);
  }
  return left;
}

/**
 * Compares our list with Get EventSub Subscriptions (plan 10.1, daily). What Twitch no longer has,
 * or has but does not deliver, is due again at once and made by the next `eventsub-sync`. Whoever
 * disconnected us at Twitch is watched no longer.
 */
export async function reconcileEventSub(
  deps: EventSubDeps,
  signal?: AbortSignal,
): Promise<EventSubReconcile> {
  const { sql, helix, alerter } = deps;
  const clock = deps.clock ?? (() => new Date());
  const options = { signal };
  // One that is younger than this may still be on its way between Twitch, our api and the list.
  const young = new Date(clock().getTime() - EVENTSUB_CONFIRM_MINUTES * MINUTE);
  const { subscriptions, cost } = await helix.subscriptions(options);
  const rows = await listEventSubs(sql);
  const atTwitch = new Map(subscriptions.map((one) => [one.id, one]));
  const left = await forgetThoseWhoLeft(deps, rows, atTwitch, clock());
  const result: EventSubReconcile = { missing: 0, strays: 0, left: left.size };

  for (const { id, type, twitchUserId, twitchId, confirmedAt } of rows) {
    if (!twitchId || !confirmedAt || confirmedAt > young) continue;
    // The next sync ends these.
    if (twitchUserId && left.has(twitchUserId)) continue;
    const one = atTwitch.get(twitchId);
    if (
      one?.status === 'enabled' &&
      one.callback === deps.callback &&
      one.version === EVENTSUB_VERSIONS[type]
    ) {
      continue;
    }
    if (one) await helix.deleteSubscription(twitchId, options);
    const wrong = one?.status === 'enabled' ? 'made with other settings' : one?.status;
    const error = wrong ? `Twitch had it, but not working: ${wrong}` : 'Twitch no longer had it';
    await eventSubGone(sql, { id, twitchId, now: clock(), error });
    result.missing += 1;
  }

  // By what they watch, not by ID: one the sync has just made is on the list, its ID not yet.
  const watched = new Set(rows.map((row) => `${row.type} ${row.twitchUserId ?? ''}`));
  for (const { id, type, condition, callback } of subscriptions) {
    if (callback !== deps.callback) continue;
    if (watched.has(`${type} ${condition.broadcaster_user_id ?? ''}`)) continue;
    await helix.deleteSubscription(id, options);
    result.strays += 1;
  }

  if (cost.maxTotalCost > 0 && cost.totalCost >= cost.maxTotalCost * COST_ALERT_SHARE) {
    await alerter.raise({
      key: 'eventsub_cost',
      title: 'Our EventSub subscriptions are close to Twitch’s limit',
      detail: {
        cost: `${cost.totalCost} of ${cost.maxTotalCost}`,
        fix: 'Ask Twitch for a higher limit: at the limit even free subscriptions fail.',
      },
    });
  } else {
    await alerter.clear('eventsub_cost');
  }
  return result;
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

export const eventSubReconcileJob = (deps: EventSubDeps) =>
  defineJob<Record<string, never>>({
    name: EVENTSUB_RECONCILE_JOB,
    cron: '13 4 * * *',
    retryLimit: 3,
    retryDelaySeconds: 300,
    handler: async (_payload, context) => {
      const result = await reconcileEventSub(deps, context.signal);
      context.log.info(result, 'compared our EventSub subscriptions with Twitch’s');
    },
  });
