import { confirmWebSub, denyWebSub, endWebSub } from '@sp/db';
import { isUuid } from '@sp/domain';
import { readWebSubCheck, verifyWebSub, type WebSubCheck } from '@sp/integrations';
import type postgres from 'postgres';

import { ApiError } from './errors';
import type { ApiServer } from './server';

export interface YouTubeWebhookDeps {
  sql: postgres.Sql;
  /** YOUTUBE_WEBSUB_SECRET, with which every subscription is made. */
  secret: string;
  clock?: () => Date;
}

const header = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/**
 * `/webhooks/youtube/<id>` (plan 3.3, 10.2): what Google's WebSub hub asks and tells us about one
 * subscription. The ID is random, and only the hub has it from us, so it is never logged.
 *
 * - `GET`: the hub asks whether we want the subscription, or its end. We do when our list says so;
 *   then the answer is its challenge as plain text, and the lease it gives is written down. For
 *   anything else it is 404, and the hub leaves things as they were.
 * - `POST`: a notice. Its signature is checked on the exact bytes received; what fails gets 400.
 */
export function youTubeWebhook(deps: YouTubeWebhookDeps) {
  const clock = deps.clock ?? (() => new Date());

  /** Whether the hub's question gets a yes. */
  const agrees = (callbackId: string, check: WebSubCheck & { challenge: string }) => {
    const { channelId } = check;
    return check.mode === 'subscribe'
      ? confirmWebSub(deps.sql, {
          callbackId,
          channelId,
          seconds: check.leaseSeconds,
          now: clock(),
        })
      : endWebSub(deps.sql, { callbackId, channelId });
  };

  return (scope: ApiServer) => {
    scope.get<{ Params: { id: string } }>('/youtube/:id', async (request, reply) => {
      const { id } = request.params;
      const check = isUuid(id) ? readWebSubCheck(request.query) : null;
      reply.header('cache-control', 'no-store');
      if (check?.mode === 'denied') {
        const reason = `the hub denied it${check.reason ? `: ${check.reason}` : ''}`;
        const { channelId } = check;
        const known = await denyWebSub(deps.sql, {
          callbackId: id,
          channelId,
          reason,
          now: clock(),
        });
        request.log.warn({ known, reason }, 'the hub denied a YouTube subscription');
        return { received: true };
      }
      const agreed = check !== null && (await agrees(id, check));
      request.log.info({ mode: check?.mode ?? null, agreed }, 'a YouTube callback check');
      if (!agreed) throw new ApiError(404, 'not_found', 'No such subscription.');
      // Sent back as it came: never to be taken for a page.
      reply.header('x-content-type-options', 'nosniff');
      return reply.type('text/plain').send(check.challenge);
    });

    scope.post('/youtube/:id', async (request) => {
      const body = request.rawBody ?? Buffer.alloc(0);
      const signature = header(request.headers['x-hub-signature']);
      const checked = verifyWebSub(body, signature, deps.secret);
      if (!checked.ok) {
        request.log.warn({ reason: checked.reason }, 'refused a YouTube notice');
        throw new ApiError(400, 'invalid_signature', 'The webhook signature did not verify.');
      }
      request.log.info('a YouTube notice');
      return { received: true };
    });
  };
}
