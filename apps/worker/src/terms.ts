import {
  NEWS_AT_ONCE,
  tellAboutNews,
  tellAboutTerms,
  TERMS_NOTICES_AT_ONCE,
  type TransactionalQueue,
} from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Every minute: tells the next creators about new Creator Terms that a founder announced (Creator
 * Terms 29.2), by email and on their dashboard, and the next people with an account about a new
 * Privacy Policy or a game that moves to another company (`account-news.ts`). Whoever could not be told is tried again a minute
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
      const by = { requestId, now: clock() };
      const told = await tellAboutTerms(sql, queue, { ...by, limit: TERMS_NOTICES_AT_ONCE });
      // A count only: never whom.
      if (told > 0) log.info({ told }, 'creators told of new terms');
      const heard = await tellAboutNews(sql, queue, { ...by, limit: NEWS_AT_ONCE });
      if (heard > 0) log.info({ told: heard }, 'people told of what was announced');
    },
  });
