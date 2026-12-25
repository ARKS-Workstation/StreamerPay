import type { TwitchMonitoringEnvironment } from '@sp/config';
import type { Alerter } from '@sp/db';
import type { Logger } from '@sp/domain';
import { eventSubCallback, twitchHelix } from '@sp/integrations';
import type { PgBoss } from 'pg-boss';
import type postgres from 'postgres';

import {
  eventSubReconcileJob,
  eventSubSyncJob,
  handleAuthorizationRevoke,
  handleRevocation,
  type EventSubDeps,
} from './eventsub';
import { followerCountJob } from './followers';
import { enqueue, type JobDefinition } from './jobs';
import { streamPollJob } from './stream-poll';
import { handleOffline, handleOnline, handleUpdate } from './streams';
import { tierJob, twitchTiers } from './tiers';
import { twitchEventJob, twitchEventPruneJob, type TwitchEventHandlers } from './twitch-events';
import { twitchRefreshJob } from './twitch-refresh';

export interface TwitchMonitoringDeps {
  env: TwitchMonitoringEnvironment;
  /** PUBLIC_ORIGIN, whose `/webhooks/twitch` Twitch delivers to. */
  origin: string;
  sql: postgres.Sql;
  boss: PgBoss;
  alerter: Alerter;
  log: Logger;
}

/** What we do about each event that Twitch sends us. */
export function twitchEventHandlers(deps: EventSubDeps): TwitchEventHandlers {
  const clock = deps.clock ?? (() => new Date());
  return {
    'stream.online': (event) => handleOnline(deps, event, clock()),
    'channel.update': (event) => handleUpdate(deps, event, clock()),
    'stream.offline': (event) => handleOffline(deps, event, clock()),
    'user.authorization.revoke': (event) => handleAuthorizationRevoke(deps, event, clock()),
    revocation: (event) => handleRevocation(deps, event, clock()),
  };
}

/**
 * The jobs that watch our streamers' Twitch channels (plan 10.1). They need the Twitch application,
 * the EventSub secret and an address Twitch can reach; without any of these (which production
 * refuses to start with) monitoring is off, and the log says what is missing.
 */
export function twitchJobs({
  env,
  origin,
  sql,
  boss,
  alerter,
  log,
}: TwitchMonitoringDeps): JobDefinition<never>[] {
  const {
    TWITCH_CLIENT_ID: clientId,
    TWITCH_CLIENT_SECRET: clientSecret,
    TWITCH_EVENTSUB_SECRET: secret,
  } = env;
  const callback = eventSubCallback(origin);
  if (!clientId || !clientSecret || !secret || !callback) {
    if (env.APP_ENV === 'production') {
      throw new Error('PUBLIC_ORIGIN is not on port 443, where alone Twitch delivers events');
    }
    const missing = [
      ...(clientId && clientSecret ? [] : ['TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET']),
      ...(secret ? [] : ['TWITCH_EVENTSUB_SECRET']),
      ...(callback ? [] : ['a PUBLIC_ORIGIN on https and port 443']),
    ];
    log.warn({ missing }, 'Twitch monitoring is off');
    return [];
  }
  const helix = twitchHelix({
    clientId,
    clientSecret,
    ...(env.TWITCH_ID_ORIGIN ? { idOrigin: env.TWITCH_ID_ORIGIN } : {}),
    ...(env.TWITCH_API_ORIGIN ? { apiOrigin: env.TWITCH_API_ORIGIN } : {}),
  });
  const eventSub: EventSubDeps = { sql, helix, alerter, clientId, callback, secret };
  const eventJob = twitchEventJob({
    sql,
    handlers: twitchEventHandlers(eventSub),
    again: (payload, requestId, startAfterSeconds) =>
      enqueue(boss, eventJob, payload, requestId, { startAfterSeconds }),
  });
  return [
    eventJob,
    eventSubSyncJob(eventSub),
    eventSubReconcileJob(eventSub),
    streamPollJob({ sql, helix }),
    tierJob({ sql, source: twitchTiers(helix), alerter }),
    twitchRefreshJob({ sql, helix }),
    followerCountJob({ sql, helix }),
    twitchEventPruneJob(sql),
  ];
}
