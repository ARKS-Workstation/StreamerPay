import { STRIPE_EVENT_JOB, storeStripeEvent } from '@sp/db';
import { isHandledStripeEvent, readStripeWebhook } from '@sp/integrations/stripe';
import type postgres from 'postgres';

import { ApiError } from './errors';
import type { JobQueue } from './queue';
import type { ApiServer } from './server';

export interface StripeWebhookDeps {
  sql: postgres.Sql;
  queue: JobQueue;
  /** STRIPE_WEBHOOK_SECRET (`whsec_...`). */
  secret: string;
  clock?: () => Date;
}

/**
 * `POST /webhooks/stripe` (plan 3.3, 6.4): checks Stripe's signature on the exact bytes received,
 * stores the event once under its ID, and queues the job that brings its order up to date, in one
 * transaction, then answers 200. A repeat stores and queues nothing. Types we do not handle are
 * acknowledged and dropped. While we cannot store an event the answer is an error, and Stripe sends
 * it again.
 */
export function stripeWebhook(deps: StripeWebhookDeps) {
  return (scope: ApiServer) => {
    scope.post('/stripe', async (request) => {
      const now = (deps.clock ?? (() => new Date()))();
      const signature = [request.headers['stripe-signature']].flat()[0];
      const read = readStripeWebhook(
        request.rawBody ?? Buffer.alloc(0),
        signature,
        deps.secret,
        now,
      );
      if (!read.ok) {
        request.log.warn({ reason: read.reason }, 'refused a Stripe webhook');
        throw read.reason === 'signature'
          ? new ApiError(400, 'invalid_signature', 'The webhook signature did not verify.')
          : new ApiError(400, 'invalid_request', 'The webhook body is not a Stripe event.');
      }
      const { id: eventId, type, payload } = read.event;
      if (!isHandledStripeEvent(type)) return { received: true, stored: false };

      const stored = await deps.sql.begin(async (tx) => {
        const first = await storeStripeEvent(tx, { eventId, type, payload, now });
        if (first) {
          await deps.queue.send(
            STRIPE_EVENT_JOB,
            { requestId: request.id, payload: { eventId } },
            tx,
          );
        }
        return first;
      });
      // The ID and the type only: the event itself holds the buyer's name and address.
      request.log.info({ eventId, type, stored }, 'Stripe webhook');
      return { received: true, stored };
    });
  };
}
