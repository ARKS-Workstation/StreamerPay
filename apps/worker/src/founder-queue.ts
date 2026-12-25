import {
  applyQueueRules,
  digestWeek,
  foundersAwaitingDigest,
  openCaseItems,
  openLicenceItems,
  openReplyChecks,
  queueDigest,
  queueItemTitle,
  recordFounderDigest,
  urgentQueueItems,
  type Alerter,
} from '@sp/db';
import type { DigestSender } from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * What the founder queue does by itself (plan 14.2, P36): the rules decide what is past its
 * deadline, the founders hear at once about what cannot wait, and once a week they get a digest,
 * with a few of the replies that Claude sorted to check and the cases about streamers' accounts.
 */

/** The prefix of the incidents that tell the founders about an urgent item. */
export const QUEUE_URGENT_ALERT = 'queue_urgent:';

/**
 * Every minute: decides each item whose deadline has passed by its own rule (P36 part 1: a review
 * refund is approved after three days). One that fails is tried again the next minute, and fails
 * the run, which alerts the founders (3.8); the others are decided all the same.
 */
export const queueRulesJob = (sql: postgres.Sql, clock: () => Date = () => new Date()) =>
  defineJob<Record<string, never>>({
    name: 'founder-queue-rules',
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 50,
    handler: async (_payload, context) => {
      const { decided, failures } = await applyQueueRules(sql, clock());
      // IDs, kinds and decisions: never what an item is about.
      if (decided.length > 0) context.log.info({ decided }, 'queue items decided by their rule');
      if (failures.length > 0) {
        throw new AggregateError(failures, 'a queue item could not be decided by its rule');
      }
    },
  });

export interface UrgentQueueDeps {
  sql: postgres.Sql;
  alerter: Alerter;
  /** PUBLIC_ORIGIN, where the console is. */
  origin: string;
}

/**
 * Tells the founders about each urgent item once (P36 part 3: legal and press replies), through
 * the one alert notifier, and closes its incident once it is decided. The email names the kind of
 * item and links to it; what the person wrote stays in the console.
 */
export async function runUrgentQueue({ sql, alerter, origin }: UrgentQueueDeps) {
  const urgent = await urgentQueueItems(sql);
  const keys = new Set(urgent.map((item) => `${QUEUE_URGENT_ALERT}${item.id}`));
  const told: string[] = [];
  const failures: unknown[] = [];
  for (const item of urgent) {
    try {
      const { notified } = await alerter.raise({
        key: `${QUEUE_URGENT_ALERT}${item.id}`,
        title: `${queueItemTitle(item)} in the founder queue`,
        detail: { decide: new URL(`/console/queue/${item.id}`, origin).href },
      });
      if (notified) told.push(item.id);
    } catch (error) {
      failures.push(error);
    }
  }
  for (const incident of await alerter.open([QUEUE_URGENT_ALERT])) {
    if (keys.has(incident.key)) continue;
    try {
      await alerter.clear(incident.key);
    } catch (error) {
      failures.push(error);
    }
  }
  // A notification that could not go out fails the run; the next run tries it again.
  if (failures.length > 0) {
    throw new AggregateError(failures, 'the founders could not be told about an urgent item');
  }
  return told;
}

export const urgentQueueJob = (deps: UrgentQueueDeps) =>
  defineJob<Record<string, never>>({
    name: 'founder-queue-urgent',
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 50,
    handler: async (_payload, context) => {
      const told = await runUrgentQueue(deps);
      if (told.length > 0) context.log.info({ items: told }, 'founders told about urgent items');
    },
  });

export interface FounderDigestDeps {
  sql: postgres.Sql;
  send: DigestSender;
  clock?: () => Date;
}

const WEEK_MS = 7 * 24 * 3600 * 1000;

/**
 * Sends this week's digest to every founder who has not had it: normally on Monday at 07:00 UTC, or
 * as soon after as the worker and the mail work again. Each founder is recorded on their own, so a
 * failure is tried again for them alone.
 */
export async function runFounderDigest(deps: FounderDigestDeps) {
  const now = (deps.clock ?? (() => new Date()))();
  const due = digestWeek(now);
  const founders = await foundersAwaitingDigest(deps.sql, due);
  const outcomes = { sent: 0, unreachable: 0 };
  if (founders.length === 0) return { week: due.week, ...outcomes };
  const digest = await queueDigest(deps.sql, new Date(due.at.getTime() - WEEK_MS));
  const failures: unknown[] = [];
  for (const { founderId, email } of founders) {
    try {
      const sent = await deps.send(email, digest, due.week);
      const outcome = sent === 'delivered' ? 'sent' : 'unreachable';
      await recordFounderDigest(deps.sql, { week: due.week, founderId, outcome, now });
      outcomes[outcome] += 1;
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'some founders have not had their digest yet');
  }
  return { week: due.week, ...outcomes };
}

/** Looks every hour, so a digest that could not go on Monday morning goes when it can. */
export const founderDigestJob = (deps: FounderDigestDeps) =>
  defineJob<Record<string, never>>({
    name: 'founder-digest',
    cron: '0 * * * *',
    retryLimit: 3,
    retryDelaySeconds: 60,
    expireInSeconds: 300,
    handler: async (_payload, context) => {
      const result = await runFounderDigest(deps);
      if (result.unreachable > 0) context.log.warn(result, 'a founder cannot be emailed');
      else if (result.sent > 0) context.log.info(result, 'founder digest sent');
    },
  });

/**
 * Every day: puts what is missing of this week's checks on Claude's sorting in the queue (P23). On
 * a Monday that is before the digest.
 */
export const replyChecksJob = (sql: postgres.Sql, clock: () => Date = () => new Date()) =>
  defineJob<Record<string, never>>({
    name: 'reply-checks',
    cron: '23 5 * * *',
    retryLimit: 3,
    retryDelaySeconds: 60,
    expireInSeconds: 60,
    handler: async (_payload, context) => {
      const opened = await openReplyChecks(sql, clock());
      if (opened > 0) context.log.info({ opened }, 'replies to check are in the queue');
    },
  });

/**
 * Daily at 05:37 UTC: puts the cases that wait for a founder into the queue, on a Monday before the
 * digest goes out at 07:00: those about streamers' accounts (Creator Terms 27.3, 27.12), and those
 * about a licence whose days are over (Game Licence 14.2).
 */
export const accountCasesJob = (sql: postgres.Sql, clock: () => Date = () => new Date()) =>
  defineJob<Record<string, never>>({
    name: 'account-cases',
    cron: '37 5 * * *',
    retryLimit: 3,
    retryDelaySeconds: 60,
    expireInSeconds: 60,
    handler: async (_payload, context) => {
      const accounts = await openCaseItems(sql, clock());
      const licences = await openLicenceItems(sql, clock());
      if (accounts + licences > 0) {
        context.log.info({ accounts, licences }, 'cases that wait for a founder are in the queue');
      }
    },
  });
