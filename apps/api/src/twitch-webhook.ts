import {
  confirmEventSub,
  eventSubByTwitchId,
  expectsTwitchEvent,
  storeProviderEvent,
  streamFacts,
  TWITCH_EVENT_JOB,
} from '@sp/db';
import { matchStream } from '@sp/domain';
import {
  eventSubMessageKey,
  eventSubSettings,
  readEventSub,
  storedTwitchEvent,
  verifyEventSub,
  type EventSubMessage,
  type TwitchEvent,
} from '@sp/integrations';
import type postgres from 'postgres';

import { ApiError } from './errors';
import type { JobQueue } from './queue';
import type { ApiServer } from './server';

export interface TwitchWebhookDeps {
  sql: postgres.Sql;
  queue: JobQueue;
  /** TWITCH_EVENTSUB_SECRET, with which every subscription is made. */
  secret: string;
  clock?: () => Date;
}

const header = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/** A type as Twitch writes one, for our log; anything else is not repeated there. */
const typeForLog = (type: string): string =>
  /^[a-z0-9_.]{1,64}$/.test(type) ? type : '(not a type)';

/**
 * What may be kept of an event (plan 10.6); null when nothing may. Of a channel's title and
 * category that is only what is about one of our games: every other `channel.update` is dropped
 * before it is stored, queued or logged, and one that is ours by its title keeps no category of
 * somebody else's.
 */
async function toKeep(
  tx: postgres.TransactionSql,
  event: TwitchEvent,
): Promise<TwitchEvent | null> {
  if (event.type !== 'channel.update') return event;
  const facts = await streamFacts(tx, event.userId);
  const match = facts && matchStream(event, facts);
  if (!match) return null;
  const ours = match.reasons.some(({ by }) => by === 'category');
  return { ...event, categoryId: ours ? event.categoryId : null };
}

/**
 * `POST /webhooks/twitch` (plan 3.3, 10.1): EventSub's messages.
 *
 * - The signature is checked on the exact bytes received, then the time. What fails gets 400.
 * - A check of our callback is answered at once with the challenge as plain text; that it was is
 *   recorded after the answer has gone, so a slow database cannot fail the check.
 * - An event of a channel we watch is stored once under its message ID and its job queued, in one
 *   transaction, then answered with 200. A repeat, two copies at once included, stores and queues
 *   nothing. Only the fields we act on are stored (`storedTwitchEvent`), nothing of another game
 *   among them (`toKeep`), and the worker empties them once the event is handled (10.6).
 * - Anything else that Twitch really signed is acknowledged and dropped: it would only be sent
 *   again otherwise, and a callback that keeps refusing loses its subscriptions.
 */
export function twitchWebhook(deps: TwitchWebhookDeps) {
  const confirm = ({ subscription }: EventSubMessage & { kind: 'challenge' }) =>
    confirmEventSub(deps.sql, {
      type: subscription.type,
      twitchUserId: subscription.condition.broadcaster_user_id ?? null,
      twitchId: subscription.id,
      settings: eventSubSettings(deps.secret, subscription),
      now: (deps.clock ?? (() => new Date()))(),
    });

  const expected = async (tx: postgres.TransactionSql, event: TwitchEvent): Promise<boolean> =>
    event.type === 'revocation'
      ? (await eventSubByTwitchId(tx, event.subscriptionId)) !== null
      : expectsTwitchEvent(tx, event.type, event.userId);

  return (scope: ApiServer) => {
    scope.post('/twitch', async (request, reply) => {
      const now = (deps.clock ?? (() => new Date()))();
      const body = request.rawBody ?? Buffer.alloc(0);
      const checked = verifyEventSub(
        body,
        {
          id: header(request.headers['twitch-eventsub-message-id']),
          timestamp: header(request.headers['twitch-eventsub-message-timestamp']),
          signature: header(request.headers['twitch-eventsub-message-signature']),
        },
        deps.secret,
        now,
      );
      if (!checked.ok) {
        request.log.warn({ reason: checked.reason }, 'refused a Twitch webhook');
        if (checked.reason === 'stale_timestamp') {
          throw new ApiError(400, 'stale_message', 'The message is more than ten minutes old.');
        }
        throw new ApiError(400, 'invalid_signature', 'The webhook signature did not verify.');
      }

      const messageId = eventSubMessageKey(checked.id);
      const message = readEventSub(body, checked.sentAt);
      if (message?.kind === 'challenge') {
        await reply.type('text/plain').send(message.challenge);
        const type = typeForLog(message.subscription.type);
        try {
          const known = await confirm(message);
          request.log.info({ messageId, type, known }, 'answered a Twitch callback check');
        } catch (error) {
          // The worker makes an unconfirmed subscription again, so this only costs time.
          request.log.error({ err: error, messageId, type }, 'a callback check was not recorded');
        }
        return reply;
      }
      if (message?.kind !== 'event') {
        const type = message ? typeForLog(message.type) : null;
        request.log.warn({ messageId, type }, 'dropped a Twitch message we do not act on');
        return { received: true, stored: false };
      }

      const { event } = message;
      const stored = await deps.sql.begin(async (tx) => {
        const kept = (await expected(tx, event)) ? await toKeep(tx, event) : null;
        if (!kept) return false;
        const first = await storeProviderEvent(tx, {
          provider: 'twitch',
          eventId: messageId,
          type: kept.type,
          payload: storedTwitchEvent(kept),
          now,
        });
        if (first) {
          await deps.queue.send(
            TWITCH_EVENT_JOB,
            { requestId: request.id, payload: { eventId: messageId } },
            tx,
          );
        }
        return first;
      });
      request.log.info({ messageId, type: event.type, stored }, 'Twitch webhook');
      return { received: true, stored };
    });
  };
}
