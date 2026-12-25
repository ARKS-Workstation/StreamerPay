import type { StripeEnvironment } from '@sp/config';
import type { Alerter } from '@sp/db';
import type { Logger } from '@sp/domain';
import { stripeClient } from '@sp/integrations/stripe';

import type { JobDefinition } from './jobs';
import { stripeEndpointJob } from './stripe-endpoint';

export interface StripeJobDeps {
  env: StripeEnvironment;
  /** PUBLIC_ORIGIN, whose `/webhooks/stripe` Stripe delivers to. */
  origin: string;
  alerter: Alerter;
  log: Logger;
}

/**
 * The jobs that ask Stripe something (plan 3.3, 5, 6.4). Without a key nothing can be sold, so there
 * is nothing to ask, and the log says so.
 */
export function stripeJobs({ env, origin, alerter, log }: StripeJobDeps): JobDefinition<never>[] {
  const { STRIPE_SECRET_KEY: secretKey, STRIPE_API_ORIGIN: apiOrigin } = env;
  if (!secretKey) {
    log.warn('STRIPE_SECRET_KEY is not set: no payment is taken or looked at (docs/secrets.md)');
    return [];
  }
  const stripe = stripeClient({ secretKey, ...(apiOrigin ? { origin: apiOrigin } : {}) });
  return [
    // Stripe delivers to https addresses only; a computer at home gets its events another way.
    ...(origin.startsWith('https://')
      ? [stripeEndpointJob({ stripe, alerter, url: `${origin}/webhooks/stripe` })]
      : []),
  ];
}
