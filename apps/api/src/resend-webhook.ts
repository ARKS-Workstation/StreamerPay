import { RESEND_EVENT_JOB, storeProviderEvent } from '@sp/db';
import { isActionable, parseResendEvent, verifySvix } from '@sp/integrations';
import type postgres from 'postgres';

import { ApiError } from './errors';
import type { JobQueue } from './queue';
import type { ApiServer } from './server';

export interface ResendWebhookDeps {
  sql: postgres.Sql;
  queue: JobQueue;
  /** RESEND_WEBHOOK_SECRET (`whsec_...`). */
  secret: string;
  clock?: () => Date;
}

const header = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/**
 * `POST /webhooks/resend` (plan 3.3, 3.7): checks the Svix signature on the exact bytes received,
 * stores a bounce or complaint once under its Svix message ID, and queues the job that writes
 * `suppressions`, in one transaction, then answers 200. A replay (the same message ID) stores and
 * queues nothing. Other event types are acknowledged and dropped.
 */
export function resendWebhook(deps: ResendWebhookDeps) {
  return (scope: ApiServer) => {
    scope.post('/resend', async (request) => {
      const now = (deps.clock ?? (() => new Date()))();
      const body = request.rawBody ?? Buffer.alloc(0);
      const verified = verifySvix(
        body,
        {
          id: header(request.headers['svix-id']),
          timestamp: header(request.headers['svix-timestamp']),
          signature: header(request.headers['svix-signature']),
        },
        deps.secret,
        Math.floor(now.getTime() / 1000),
      );
      if (!verified.ok) {
        request.log.warn({ reason: verified.reason }, 'refused a Resend webhook');
        throw new ApiError(400, 'invalid_signature', 'The webhook signature did not verify.');
      }

      let payload: unknown;
      try {
        payload = JSON.parse(body.toString('utf8'));
      } catch {
        throw new ApiError(400, 'invalid_request', 'The webhook body is not JSON.');
      }
      const event = parseResendEvent(payload);
      if (!event || !/^[A-Za-z0-9_.:-]{1,128}$/.test(verified.id)) {
        throw new ApiError(400, 'invalid_request', 'The webhook body is not a Resend event.');
      }
      if (!isActionable(event)) return { received: true, stored: false };

      const stored = await deps.sql.begin(async (tx) => {
        const first = await storeProviderEvent(tx, {
          provider: 'resend',
          eventId: verified.id,
          type: event.type,
          payload: payload as object,
          now,
        });
        if (first) {
          await deps.queue.send(
            RESEND_EVENT_JOB,
            { requestId: request.id, payload: { eventId: verified.id } },
            tx,
          );
        }
        return first;
      });
      request.log.info({ svixId: verified.id, type: event.type, stored }, 'Resend webhook');
      return { received: true, stored };
    });
  };
}
