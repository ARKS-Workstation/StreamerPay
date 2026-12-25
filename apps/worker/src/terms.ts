import { tellAboutTerms, TERMS_NOTICES_AT_ONCE, type TransactionalQueue } from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Every minute: tells the next creators about new Creator Terms that a founder announced (Creator
 * Terms 29.2), by email and on their dashboard. Whoever could not be told is tried again a minute
 * later, and the run fails, so that the failure is seen.
 */
export const termsNoticesJob = (
  sql: postgres.Sql,
  queue: TransactionalQueue,
  clock: () => Date = () => new Date(),
) =>
  defineJob<Record<string, never>>({
    name: 'terms-notices',
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 50,
    handler: async (_payload, { requestId, log }) => {
      const limit = TERMS_NOTICES_AT_ONCE;
      const told = await tellAboutTerms(sql, queue, { limit, requestId, now: clock() });
      // A count only: never whom.
      if (told > 0) log.info({ told }, 'creators told of new terms');
    },
  });
