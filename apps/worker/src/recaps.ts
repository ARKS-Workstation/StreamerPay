import { dueFollowups, makeStreamRecap, makeVideoRecaps } from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Every five minutes: makes the recaps that are due (plan 9.10), of the streams that ended an hour
 * ago and of the videos we have found since. It reads what is written down and asks nobody else.
 */

/** Streams in one run. */
const LOT = 500;

export interface RecapDeps {
  sql: postgres.Sql;
  clock?: () => Date;
}

/** What a run did. */
export interface RecapRun {
  streams: number;
  videos: number;
  /** Of the streams whose recap failed. They are still due, and stopped no other. */
  failures: unknown[];
}

export async function runRecaps({ sql, clock = () => new Date() }: RecapDeps): Promise<RecapRun> {
  const now = clock();
  const run: RecapRun = { streams: 0, videos: 0, failures: [] };
  for (const streamId of await dueFollowups(sql, { kind: 'recap', now, limit: LOT })) {
    try {
      if (await makeStreamRecap(sql, { streamId, now })) run.streams += 1;
    } catch (error) {
      run.failures.push(error);
    }
  }
  run.videos = await makeVideoRecaps(sql, now);
  return run;
}

export const recapJob = (deps: RecapDeps) =>
  defineJob<Record<string, never>>({
    name: 'recaps',
    cron: '*/5 * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 280,
    handler: async (_payload, { log }) => {
      const { failures, ...made } = await runRecaps(deps);
      if (made.streams + made.videos > 0) log.info(made, 'made recaps');
      if (failures.length > 0) {
        throw new AggregateError(failures, 'a recap could not be made');
      }
    },
  });
