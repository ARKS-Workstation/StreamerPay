import { CLOSED_ACCOUNT_DAYS, RETENTION_DAYS } from '@sp/config';
import {
  closeUnfinishedSignups,
  dropAgedChannels,
  dropAgedVideos,
  dropCrashReports,
  emptyClosedCreators,
  emptyDeletedAccounts,
  foldVisits,
  forgetAccountCases,
  forgetAssistantCosts,
  forgetClosedCounts,
  forgetDownloads,
  forgetEmailNotices,
  forgetGoneGames,
  forgetLaunchSignups,
  forgetLeads,
  forgetLeftLeads,
  forgetOrderNetworks,
  forgetOrderTraces,
  forgetPaymentMessages,
  forgetPlaySessions,
  forgetQueueItems,
  forgetReplies,
  forgetReviewAccounts,
  forgetSightings,
  forgetSignupNetworks,
  forgetSupport,
  forgetUnconfirmedSignups,
} from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Deletes what we keep for a time only, once that time is over (plan 10.2, 10.6, P20). The periods
 * are the Privacy Policy's (`RETENTION_DAYS` in @sp/config). To give something else a period, add
 * it there and to `PERIODS`.
 */

const DAY = 86_400_000;

export interface Period {
  /** What it is about, for the log. */
  what: string;
  days: number;
  /** Deletes what is older than `before`, the oldest first and `limit` at most; says how much. */
  remove: (sql: postgres.Sql, old: { before: Date; now: Date; limit: number }) => Promise<number>;
}

/** Two days early: YouTube's 30 days are a limit, the next run is a day away, and it may fail. */
const YOUTUBE_DAYS = RETENTION_DAYS.youTube - 2;

export const PERIODS: readonly Period[] = [
  { what: 'visits', days: RETENTION_DAYS.visits, remove: foldVisits },
  { what: 'crash reports', days: RETENTION_DAYS.crashReports, remove: dropCrashReports },
  { what: 'YouTube channels', days: YOUTUBE_DAYS, remove: dropAgedChannels },
  { what: 'YouTube videos', days: YOUTUBE_DAYS, remove: dropAgedVideos },
  { what: 'dashboard sightings', days: RETENTION_DAYS.sightings, remove: forgetSightings },
  {
    what: 'unconfirmed notify-me sign-ups',
    days: RETENTION_DAYS.unconfirmedSignups,
    remove: forgetUnconfirmedSignups,
  },
  { what: 'notify-me sign-ups', days: RETENTION_DAYS.launchSignups, remove: forgetLaunchSignups },
  {
    what: 'networks of notify-me sign-ups',
    days: RETENTION_DAYS.signupNetworks,
    remove: forgetSignupNetworks,
  },
  // Before the leads, since the lead of a sign-up that stopped is one again.
  {
    what: 'unfinished sign-ups',
    days: RETENTION_DAYS.unfinishedSignups,
    remove: closeUnfinishedSignups,
  },
  {
    what: 'accounts for a review copy',
    days: RETENTION_DAYS.reviewAccounts,
    remove: forgetReviewAccounts,
  },
  { what: 'leads', days: RETENTION_DAYS.leads, remove: forgetLeads },
  { what: 'leads who left', days: RETENTION_DAYS.leads, remove: forgetLeftLeads },
  { what: 'replies', days: RETENTION_DAYS.replies, remove: forgetReplies },
  { what: 'support conversations', days: RETENTION_DAYS.support, remove: forgetSupport },
  { what: 'email notices', days: RETENTION_DAYS.notices, remove: forgetEmailNotices },
  { what: 'founder-queue items', days: RETENTION_DAYS.queueItems, remove: forgetQueueItems },
  {
    what: 'cases about accounts',
    days: RETENTION_DAYS.accountCases,
    remove: forgetAccountCases,
  },
  {
    what: 'totals of closed accounts',
    days: RETENTION_DAYS.closedCounts,
    remove: forgetClosedCounts,
  },
  { what: 'networks of orders', days: RETENTION_DAYS.orderNetworks, remove: forgetOrderNetworks },
  {
    what: 'devices, countries and cards of orders',
    days: RETENTION_DAYS.orderTraces,
    remove: forgetOrderTraces,
  },
  {
    what: 'messages from Stripe',
    days: RETENTION_DAYS.paymentMessages,
    remove: forgetPaymentMessages,
  },
  { what: 'downloads', days: RETENTION_DAYS.downloads, remove: forgetDownloads },
  // Before the games that are gone, which take the number of these minutes with them.
  { what: 'play sessions', days: RETENTION_DAYS.playSessions, remove: forgetPlaySessions },
  { what: 'games that are gone', days: RETENTION_DAYS.goneGames, remove: forgetGoneGames },
  // Of nobody. The limits look back for a day.
  { what: 'costs of the assistant', days: 2, remove: forgetAssistantCosts },
  { what: 'what closed accounts left', days: CLOSED_ACCOUNT_DAYS, remove: emptyClosedCreators },
  {
    what: 'addresses of deleted accounts',
    days: CLOSED_ACCOUNT_DAYS,
    remove: emptyDeletedAccounts,
  },
];

export interface RetentionOptions {
  periods?: readonly Period[];
  clock?: () => Date;
  /** Things deleted at once. */
  batch?: number;
  /** Nothing new is started after this long. What is left is the next run's. */
  budgetMs?: number;
  signal?: AbortSignal;
}

export interface Removed {
  /** How much of each there was to delete. */
  removed: Record<string, number>;
  /** What could not be deleted, one error each. */
  failures: Error[];
}

/**
 * Deletes everything whose period is over. They take turns, a batch each, so that a great deal of
 * one never keeps another waiting, and one that fails does not stop the others.
 */
export async function removeExpired(
  sql: postgres.Sql,
  options: RetentionOptions = {},
): Promise<Removed> {
  const { periods = PERIODS, batch: limit = 1000, signal } = options;
  const now = (options.clock ?? (() => new Date()))();
  const deadline = performance.now() + (options.budgetMs ?? 10 * 60_000);
  const removed = Object.fromEntries(periods.map(({ what }) => [what, 0]));
  const failures: Error[] = [];
  const turns = [...periods];
  while (!signal?.aborted && performance.now() < deadline) {
    const period = turns.shift();
    if (!period) break;
    const { what, days, remove } = period;
    try {
      const count = await remove(sql, { before: new Date(now.getTime() - days * DAY), now, limit });
      removed[what] = (removed[what] ?? 0) + count;
      if (count >= limit) turns.push(period);
    } catch (error) {
      failures.push(new Error(`${what} are kept for longer than ${days} days`, { cause: error }));
    }
  }
  return { removed, failures };
}

/** Daily at 04:53 UTC. */
export const retentionJob = (sql: postgres.Sql, options: RetentionOptions = {}) =>
  defineJob<Record<string, never>>({
    name: 'retention',
    cron: '53 4 * * *',
    retryLimit: 2,
    retryDelaySeconds: 300,
    handler: async (_payload, { log, signal }) => {
      const { removed, failures } = await removeExpired(sql, { ...options, signal });
      log.info(removed, 'deleted what was kept long enough');
      if (failures.length > 0) throw new AggregateError(failures, 'not all of it could be deleted');
    },
  });
