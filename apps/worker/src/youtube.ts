import type { YouTubeMonitoringEnvironment } from '@sp/config';
import type { Alerter } from '@sp/db';
import type { Logger } from '@sp/domain';
import { webSubCallbacks, webSubHub } from '@sp/integrations';
import type postgres from 'postgres';

import type { JobDefinition } from './jobs';
import { webSubSyncJob } from './websub';

export interface YouTubeMonitoringDeps {
  env: YouTubeMonitoringEnvironment;
  /** PUBLIC_ORIGIN, whose `/webhooks/youtube` the hub delivers to. */
  origin: string;
  sql: postgres.Sql;
  alerter: Alerter;
  log: Logger;
}

/**
 * The jobs that watch our streamers' YouTube channels (plan 10.2). They need the secret the hub
 * signs with and an address it can reach; without either (production refuses to start then)
 * monitoring is off, and the log says what is missing.
 */
export function youTubeJobs({
  env,
  origin,
  sql,
  alerter,
  log,
}: YouTubeMonitoringDeps): JobDefinition<never>[] {
  const { YOUTUBE_WEBSUB_SECRET: secret } = env;
  const callbacks = webSubCallbacks(origin);
  if (!secret || !callbacks) {
    const missing = [
      ...(secret ? [] : ['YOUTUBE_WEBSUB_SECRET']),
      ...(callbacks ? [] : ['a PUBLIC_ORIGIN on https']),
    ];
    log.warn({ missing }, 'YouTube monitoring is off');
    return [];
  }
  return [webSubSyncJob({ sql, hub: webSubHub(), alerter, callbacks, secret })];
}
