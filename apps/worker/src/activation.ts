import { checkEndedStreams } from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';
import { offerLinkFix, type LinkFixDeps } from './link-fix';

/**
 * Every minute: looks whether the streams of ours that have ended made their streamers active
 * (plan 10.3), within a minute of their end, and again until two hours after. It reads what we have
 * written down of visits and streams, and asks nobody else. One whose link nobody has used has an
 * email offered to its streamer (10.4). A stream whose look fails is looked at again the next
 * minute, and fails the run, which alerts the founders (3.8); the others are looked at all the same.
 */
export const activationCheckJob = ({
  sql,
  clock = () => new Date(),
  ...email
}: LinkFixDeps & { sql: postgres.Sql; clock?: () => Date }) =>
  defineJob<Record<string, never>>({
    name: 'activation-check',
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 50,
    handler: async (_payload, { requestId, log }) => {
      const { failures, ...looks } = await checkEndedStreams(
        sql,
        clock(),
        offerLinkFix(email, requestId),
      );
      if (looks.looked > 0) log.info(looks, 'looked for visits to the streams that ended');
      if (failures.length > 0) {
        throw new AggregateError(failures, 'a stream that ended could not be looked at');
      }
    },
  });
