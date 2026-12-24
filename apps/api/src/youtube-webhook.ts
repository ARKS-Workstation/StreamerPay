import {
  channelNoticed,
  confirmWebSub,
  denyWebSub,
  endWebSub,
  noticedChannel,
  storeProviderEvent,
  YOUTUBE_NOTICE_JOB,
} from '@sp/db';
import { isUuid } from '@sp/domain';
import {
  readWebSubCheck,
  readYouTubeNotice,
  verifyWebSub,
  youTubeNoticeKey,
  type WebSubCheck,
  type YouTubeNotice,
} from '@sp/integrations';
import type postgres from 'postgres';

import { ApiError } from './errors';
import type { JobQueue } from './queue';
import type { ApiServer } from './server';

export interface YouTubeWebhookDeps {
  sql: postgres.Sql;
  queue: JobQueue;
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
 * - `POST`: a notice that videos of the channel were published, changed or deleted. Its signature is
 *   checked on the exact bytes received; what fails gets 400. Which videos they are is stored once,
 *   its streamer is maybe live from now on, and the job that looks the videos up is queued, in one
 *   transaction. Nobody can know yet what they are about, so nothing the notice says of them is
 *   kept or logged, and the worker forgets their IDs too once they have been looked up (10.6).
 *   Whatever else was really signed is acknowledged and dropped: the hub would only send it again.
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

    scope.post<{ Params: { id: string } }>('/youtube/:id', async (request) => {
      const body = request.rawBody ?? Buffer.alloc(0);
      const signature = header(request.headers['x-hub-signature']);
      const checked = verifyWebSub(body, signature, deps.secret);
      if (!checked.ok) {
        request.log.warn({ reason: checked.reason }, 'refused a YouTube notice');
        throw new ApiError(400, 'invalid_signature', 'The webhook signature did not verify.');
      }

      const { id } = request.params;
      const channelId = isUuid(id) ? await noticedChannel(deps.sql, id) : null;
      const videos = channelId ? readYouTubeNotice(body, channelId) : [];
      if (!videos) request.log.warn('could not read a YouTube notice');
      if (!channelId || !videos?.length) {
        request.log.info({ watched: channelId !== null }, 'dropped a YouTube notice');
        return { received: true, stored: false };
      }
      const eventId = youTubeNoticeKey(deps.secret, body);
      const notice: YouTubeNotice = { channelId, videos };
      const now = clock();
      const stored = await deps.sql.begin(async (tx) => {
        const first = await storeProviderEvent(tx, {
          ...{ provider: 'youtube', eventId, type: 'notice', payload: notice, now },
        });
        if (first) {
          await channelNoticed(tx, { channelId, at: now });
          const envelope = { requestId: request.id, payload: { eventId } };
          await deps.queue.send(YOUTUBE_NOTICE_JOB, envelope, tx);
        }
        return first;
      });
      request.log.info({ eventId, stored }, 'YouTube webhook');
      return { received: true, stored };
    });
  };
}
