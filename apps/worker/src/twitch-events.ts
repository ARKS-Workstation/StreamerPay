import {
  finishTwitchEvent,
  pendingTwitchEvent,
  pruneTwitchEvents,
  TWITCH_EVENT_JOB,
  TWITCH_EVENT_POLICY,
} from '@sp/db';
import { readStoredTwitchEvent, type TwitchEvent } from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/** What became of an event: done, in a few words for the log, or to be looked at again later. */
export type TwitchEventOutcome = string | { again: number; why: string };

/**
 * What to do about each kind of event. One may come late, twice or out of order, so a handler run
 * again changes nothing. `again` (in seconds) keeps the event for another look.
 */
export type TwitchEventHandlers = {
  [Type in TwitchEvent['type']]?: (
    event: Extract<TwitchEvent, { type: Type }>,
  ) => Promise<TwitchEventOutcome>;
};

type TwitchEventHandler = (event: TwitchEvent) => Promise<TwitchEventOutcome>;

export interface TwitchEventDeps {
  sql: postgres.Sql;
  handlers: TwitchEventHandlers;
  /** Queues this job again, `seconds` from now. */
  again: (payload: { eventId: string }, requestId: string, seconds: number) => Promise<unknown>;
  clock?: () => Date;
}

/**
 * Handles a Twitch event the api stored (plan 3.3, 10.1), then marks it handled and empties it:
 * nothing of what a channel did stays behind here (10.6). A handler that fails leaves the event as
 * it is, and the job is tried again.
 */
export const twitchEventJob = ({
  sql,
  handlers,
  again,
  clock = () => new Date(),
}: TwitchEventDeps) =>
  defineJob<{ eventId: string }>({
    name: TWITCH_EVENT_JOB,
    ...TWITCH_EVENT_POLICY,
    // Streams start on the hour: a queue that takes one event every two seconds would fall behind.
    concurrency: 4,
    handler: async ({ eventId }, context) => {
      const stored = await pendingTwitchEvent(sql, eventId);
      if (!stored) {
        context.log.info({ eventId }, 'no Twitch event to handle');
        return;
      }
      const { type } = stored;
      const event = readStoredTwitchEvent(type, stored.payload);
      const handler = event && (handlers[event.type] as TwitchEventHandler | undefined);
      const outcome = event && handler ? await handler(event) : 'nothing to do';
      if (typeof outcome !== 'string') {
        // By a new job rather than a retry: nothing has failed.
        await again({ eventId }, context.requestId, outcome.again);
        context.log.info({ eventId, type, outcome: outcome.why }, 'a Twitch event waits');
        return;
      }
      await finishTwitchEvent(sql, eventId, clock());
      context.log.info({ eventId, type, outcome }, 'handled a Twitch event');
    },
  });

/** Deletes day-old Twitch events, at 27 minutes past each hour. */
export const twitchEventPruneJob = (sql: postgres.Sql, clock: () => Date = () => new Date()) =>
  defineJob<Record<string, never>>({
    name: 'twitch-event-prune',
    cron: '27 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    handler: async (_payload, context) => {
      const pruned = await pruneTwitchEvents(sql, clock());
      context.log.info(pruned, 'pruned day-old Twitch events');
    },
  });
