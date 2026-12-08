import { applyResendEvent, RESEND_EVENT_JOB, RESEND_EVENT_POLICY } from '@sp/db';
import { parseResendEvent, suppressionFromEvent } from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Applies a stored Resend event (plan 3.7): a complaint, or a permanent bounce, suppresses its
 * recipients at once. Queued by the api's `/webhooks/resend` in the transaction that stored the
 * event; running it twice changes nothing.
 */
export const resendEventJob = (sql: postgres.Sql) =>
  defineJob<{ eventId: string }>({
    name: RESEND_EVENT_JOB,
    ...RESEND_EVENT_POLICY,
    handler: async ({ eventId }, context) => {
      const result = await applyResendEvent(sql, eventId, (payload) => {
        const event = parseResendEvent(payload);
        return event ? suppressionFromEvent(event) : null;
      });
      context.log.info(
        {
          eventId,
          status: result.status,
          suppressed: result.status === 'applied' ? result.suppressed.length : 0,
        },
        'applied a Resend event',
      );
    },
  });
