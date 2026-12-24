import {
  dropEndedWebSubs,
  dueWebSubs,
  recordWebSubAsked,
  recordWebSubFailure,
  webSubHealth,
  type Alerter,
  type DueWebSub,
} from '@sp/db';
import { webSubSettings, type WebSubHub } from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';
import { backoffMs, inLanes } from './lanes';

/**
 * Keeps our WebSub subscriptions at YouTube's hub as our list has them (plan 10.2). Every minute the
 * `websub-sync` job asks for the ones that are due: new channels, leases that are half over, those
 * the hub has not called back about, and those made with another secret or address. It asks the hub
 * to end the ones nobody wants any more. Only the hub's call to our callback says that something
 * came of it, so a request that is lost anywhere is simply made again.
 */

export const WEBSUB_SYNC_JOB = 'websub-sync';

const MINUTE = 60_000;

/** How long the hub has to call back before it is asked again. */
export const WEBSUB_CONFIRM_MINUTES = 10;

/** A subscription the hub has not confirmed this long after it was due is an alert (plan 3.8). */
export const WEBSUB_LATE_MINUTES = 60;

const WEBSUB_ALERT = 'websub_renewal';

/** Subscriptions looked at in one run. */
const BATCH = 500;

export interface WebSubDeps {
  sql: postgres.Sql;
  hub: WebSubHub;
  alerter: Alerter;
  /** `webSubCallbacks(PUBLIC_ORIGIN)` */
  callbacks: string;
  /** YOUTUBE_WEBSUB_SECRET */
  secret: string;
  clock?: () => Date;
  /** A run starts nothing new after this long. */
  budgetMs?: number;
}

export interface WebSubSync {
  /** What the hub took: subscriptions asked for, new or again, and asked to end. */
  asked: number;
  ending: number;
  failed: number;
}

export async function syncWebSub(deps: WebSubDeps, signal?: AbortSignal): Promise<WebSubSync> {
  const { sql, hub, callbacks, secret } = deps;
  const clock = deps.clock ?? (() => new Date());
  const from = (ms: number) => new Date(clock().getTime() + ms);
  const settings = webSubSettings(secret, callbacks);
  const result: WebSubSync = { asked: 0, ending: 0, failed: 0 };

  const ask = async ({ id, channelId, callbackId, wanted, attempts }: DueWebSub): Promise<void> => {
    const retryAt = from(Math.max(WEBSUB_CONFIRM_MINUTES * MINUTE, backoffMs(attempts)));
    await recordWebSubAsked(sql, { id, settings, now: clock(), retryAt });
    const mode = wanted ? 'subscribe' : 'unsubscribe';
    await hub.ask({ mode, channelId, callback: `${callbacks}/${callbackId}`, secret }, { signal });
    result[wanted ? 'asked' : 'ending'] += 1;
  };

  await dropEndedWebSubs(sql, clock());
  await inLanes(await dueWebSubs(sql, { now: clock(), settings, limit: BATCH }), {
    work: ask,
    failed: async ({ id, attempts }, error) => {
      result.failed += 1;
      await recordWebSubFailure(sql, {
        id,
        error: error instanceof Error ? error.message : String(error),
        retryAt: from(backoffMs(attempts)),
      });
    },
    budgetMs: deps.budgetMs ?? 40_000,
    signal,
  });
  await reportHealth(deps, clock());
  return result;
}

/** Tells the founders of channels we are about to stop hearing about, or never have (plan 3.8). */
async function reportHealth({ sql, alerter }: WebSubDeps, now: Date): Promise<void> {
  const lateBefore = new Date(now.getTime() - WEBSUB_LATE_MINUTES * MINUTE);
  const { late, lateSince, leaseUntil, lastError } = await webSubHealth(sql, lateBefore);
  if (late === 0) {
    await alerter.clear(WEBSUB_ALERT);
    return;
  }
  await alerter.raise({
    key: WEBSUB_ALERT,
    title: `YouTube monitoring: the hub has not confirmed ${late} of our subscriptions for over an hour`,
    detail: {
      channels: late,
      since: lateSince?.toISOString() ?? null,
      firstLeaseEnds: leaseUntil?.toISOString() ?? 'never had one',
      lastError: lastError ?? 'The hub never called us back, or our answer failed',
    },
  });
}

export const webSubSyncJob = (deps: WebSubDeps) =>
  defineJob<Record<string, never>>({
    name: WEBSUB_SYNC_JOB,
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    // Beyond its own budget: the calls it has started, each of which may time out.
    expireInSeconds: 120,
    handler: async (_payload, context) => {
      const result = await syncWebSub(deps, context.signal);
      if (result.asked > 0 || result.ending > 0 || result.failed > 0) {
        context.log.info(result, 'WebSub subscriptions');
      }
    },
  });
