import type { StripeEnvironment } from '@sp/config';
import type { Alerter, TransactionalQueue } from '@sp/db';
import type { Logger } from '@sp/domain';
import { stripeClient } from '@sp/integrations/stripe';
import type { PgBoss } from 'pg-boss';
import type postgres from 'postgres';

import { disputeAnswersJob, openDisputesJob } from './dispute-answers';
import { enqueue, type JobDefinition } from './jobs';
import {
  cardFeeJob,
  deletedPagesJob,
  paymentSweepJob,
  stripeEventJob,
  type PaymentJobDeps,
} from './payments';
import { stripeBalanceJob } from './stripe-balance';
import { stripeEndpointJob } from './stripe-endpoint';

export interface StripeJobDeps {
  env: StripeEnvironment;
  /** PUBLIC_ORIGIN, whose `/webhooks/stripe` Stripe delivers to. */
  origin: string;
  sql: postgres.Sql;
  boss: PgBoss;
  /** Takes the emails to buyers: the send job must be known to it. */
  queue: TransactionalQueue;
  alerter: Alerter;
  log: Logger;
}

/**
 * The jobs that ask Stripe something (plan 3.3, 5, 6.4). Without a key nothing can be sold, so there
 * is nothing to ask, and the log says so.
 */
export function stripeJobs({
  env,
  origin,
  sql,
  boss,
  queue,
  alerter,
  log,
}: StripeJobDeps): JobDefinition<never>[] {
  const { STRIPE_SECRET_KEY: secretKey, STRIPE_API_ORIGIN: apiOrigin } = env;
  if (!secretKey) {
    log.warn('STRIPE_SECRET_KEY is not set: no payment is taken or looked at (docs/secrets.md)');
    return [];
  }
  const stripe = stripeClient({ secretKey, ...(apiOrigin ? { origin: apiOrigin } : {}) });
  const payments: PaymentJobDeps = {
    ...{ sql, stripe, queue, alerter },
    lookAgain: (look, requestId, startAfterSeconds) =>
      enqueue(boss, feeJob, look, requestId, { startAfterSeconds }),
  };
  const feeJob = cardFeeJob(payments);
  return [
    // Before the jobs that queue it.
    feeJob,
    stripeEventJob(payments),
    paymentSweepJob(payments),
    deletedPagesJob(payments),
    stripeBalanceJob({ sql, stripe, queue }),
    disputeAnswersJob({ sql, stripe, queue, alerter }),
    openDisputesJob({ sql, stripe, queue, alerter }),
    // Stripe delivers to https addresses only; a computer at home gets its events another way.
    ...(origin.startsWith('https://')
      ? [stripeEndpointJob({ stripe, alerter, url: `${origin}/webhooks/stripe` })]
      : []),
  ];
}
