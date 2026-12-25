import { reportHarmfulVariants } from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Every hour: puts the approved variants that do harm before the founders (plan 11.6, P25), who
 * retire them or keep them. An email counts once its 72 hours are over.
 */
export const variantHarmJob = (sql: postgres.Sql, clock: () => Date = () => new Date()) =>
  defineJob<Record<string, never>>({
    name: 'variant-harm',
    cron: '41 * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 300,
    handler: async (_payload, context) => {
      const variants = await reportHarmfulVariants(sql, clock());
      if (variants.length > 0) context.log.warn({ variants }, 'wordings that do harm');
    },
  });
