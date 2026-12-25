import type postgres from 'postgres';

import { jsonbSafe } from './provider-events';

/**
 * Stripe's events on their way in (plan 3.3, 6.4): the api stores each one once and queues its job,
 * in one transaction, and the worker does what it says.
 */

/** The job that brings the order of a stored event up to date; `{ eventId }` is its payload. */
export const STRIPE_EVENT_JOB = 'stripe-event';

/**
 * Its retry policy, for the worker's queue and the api's jobs alike. The tries spread over a day,
 * so that an outage of Stripe's own API or of ours costs time and never a sale; an event nobody has
 * handled after 15 minutes is an alert long before that (plan 3.8).
 */
export const STRIPE_EVENT_POLICY = {
  retryLimit: 32,
  retryDelaySeconds: 5,
  retryDelayMaxSeconds: 3600,
  expireInSeconds: 300,
} as const;

/** Stores an event unless it is already stored. True for the first delivery, false for a repeat. */
export async function storeStripeEvent(
  sql: postgres.Sql | postgres.TransactionSql,
  event: { eventId: string; type: string; payload: object; now: Date },
): Promise<boolean> {
  const stored = await sql`
    INSERT INTO stripe_events (event_id, type, payload, received_at)
    VALUES (${event.eventId}, ${event.type}, ${sql.json(jsonbSafe(event.payload) as postgres.JSONValue)},
            ${event.now})
    ON CONFLICT (event_id) DO NOTHING
  `;
  return stored.count === 1;
}

export interface PendingStripeEvent {
  eventId: string;
  type: string;
  payload: unknown;
}

/** A stored event nobody has handled yet; null when it has been, or is not there. */
export async function pendingStripeEvent(
  sql: postgres.Sql,
  eventId: string,
): Promise<PendingStripeEvent | null> {
  const [event] = await sql<PendingStripeEvent[]>`
    SELECT event_id AS "eventId", type, payload FROM stripe_events
    WHERE event_id = ${eventId} AND processed_at IS NULL
  `;
  return event ?? null;
}

/** The oldest events that came before `before` and that nobody has handled. */
export async function overdueStripeEvents(
  sql: postgres.Sql,
  before: Date,
  limit: number,
): Promise<string[]> {
  const events = await sql<{ eventId: string }[]>`
    SELECT event_id AS "eventId" FROM stripe_events
    WHERE processed_at IS NULL AND received_at < ${before}
    ORDER BY received_at LIMIT ${limit}
  `;
  return events.map(({ eventId }) => eventId);
}

/** Marks an event handled. What it said stays: it is evidence, for as long as it is kept. */
export async function finishStripeEvent(
  sql: postgres.Sql,
  eventId: string,
  now: Date,
): Promise<void> {
  await sql`
    UPDATE stripe_events SET processed_at = ${now}
    WHERE event_id = ${eventId} AND processed_at IS NULL
  `;
}
