import { YOUTUBE_MONITORING_UNITS, type YouTubeMonitoringEnvironment } from '@sp/config';
import { youTubeMeter, type Alerter, type TransactionalQueue } from '@sp/db';
import type { Logger } from '@sp/domain';
import { linkChecker, shortsPage, webSubCallbacks, webSubHub, youTubeApi } from '@sp/integrations';
import type { PgBoss } from 'pg-boss';
import type postgres from 'postgres';

import { enqueue, type JobDefinition } from './jobs';
import { tierJob, youTubeTiers } from './tiers';
import { webSubSyncJob } from './websub';
import { linkCheckJob } from './youtube-links';
import { youTubeLiveJob } from './youtube-live';
import { youTubeNoticeJob, youTubeNoticePruneJob } from './youtube-notices';
import { youTubeRefreshJob } from './youtube-refresh';
import { uploadPollJob } from './youtube-uploads';

export interface YouTubeMonitoringDeps {
  env: YouTubeMonitoringEnvironment;
  /** PUBLIC_ORIGIN, whose `/webhooks/youtube` the hub delivers to. */
  origin: string;
  /** `ourHosts` in @sp/config: a link to one of them is a link to us. */
  ourHosts: readonly string[];
  sql: postgres.Sql;
  boss: PgBoss;
  /** Takes the send job, for the email about a missing link (10.4). */
  queue: TransactionalQueue;
  alerter: Alerter;
  log: Logger;
}

/**
 * The jobs that watch our streamers' YouTube channels (plan 10.2). They need the API key that looks
 * videos up, the secret the hub signs with and an address it can reach; without any of these (which
 * production refuses to start with) monitoring is off, and the log says what is missing.
 */
export function youTubeJobs({
  env,
  origin,
  ourHosts,
  sql,
  boss,
  queue,
  alerter,
  log,
}: YouTubeMonitoringDeps): JobDefinition<never>[] {
  const { YOUTUBE_API_KEY: apiKey, YOUTUBE_WEBSUB_SECRET: secret } = env;
  const callbacks = webSubCallbacks(origin);
  if (!apiKey || !secret || !callbacks) {
    const missing = [
      ...(apiKey ? [] : ['YOUTUBE_API_KEY']),
      ...(secret ? [] : ['YOUTUBE_WEBSUB_SECRET']),
      ...(callbacks ? [] : ['a PUBLIC_ORIGIN on https']),
    ];
    log.warn({ missing }, 'YouTube monitoring is off');
    return [];
  }
  const youTube = youTubeApi({
    apiKey,
    meter: youTubeMeter(sql, { log, most: YOUTUBE_MONITORING_UNITS }),
    ...(env.YOUTUBE_API_ORIGIN ? { apiOrigin: env.YOUTUBE_API_ORIGIN } : {}),
  });
  const noticeJob = youTubeNoticeJob({
    sql,
    youTube,
    again: (payload, requestId, startAfterSeconds) =>
      enqueue(boss, noticeJob, payload, requestId, { startAfterSeconds }),
  });
  return [
    noticeJob,
    webSubSyncJob({ sql, hub: webSubHub(), alerter, callbacks, secret }),
    youTubeLiveJob({ sql, youTube }),
    uploadPollJob({ sql, youTube }),
    linkCheckJob({
      ...{ sql, queue, origin, youTube, ourHosts },
      opensAsShort: shortsPage(),
      follow: linkChecker({ ourHosts }),
    }),
    tierJob({ sql, source: youTubeTiers(youTube), alerter }),
    youTubeRefreshJob({ sql, youTube, alerter }),
    youTubeNoticePruneJob(sql),
  ];
}
