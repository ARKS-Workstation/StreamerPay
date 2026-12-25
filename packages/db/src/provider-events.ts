import { RETENTION_DAYS } from '@sp/config';
import { normalizeEmail } from '@sp/domain';
import type postgres from 'postgres';

/**
 * Inbound webhook events (plan 3.3): stored once by provider and message ID before any work, then
 * applied by a worker job (migration 0019).
 */

export type Provider = 'resend' | 'twitch' | 'youtube';

/** The job that applies a stored Resend event; `{ eventId }` is its payload. */
export const RESEND_EVENT_JOB = 'resend-event';

/**
 * Its retry policy. The worker registers the queue with it, and the api's jobs carry it too, so
 * a job queued before the worker ever started (or the api creating the queue first) still gets it.
 */
export const RESEND_EVENT_POLICY = {
  retryLimit: 10,
  retryDelaySeconds: 10,
  retryDelayMaxSeconds: 3600,
  expireInSeconds: 900,
} as const;

/** A policy in pg-boss's terms, for a queue or a single job. */
export function pgBossPolicy(policy: {
  retryLimit: number;
  retryDelaySeconds: number;
  retryDelayMaxSeconds?: number;
  expireInSeconds?: number;
}) {
  return {
    retryLimit: policy.retryLimit,
    retryDelay: policy.retryDelaySeconds,
    retryBackoff: true,
    retryDelayMax: policy.retryDelayMaxSeconds ?? 3600,
    expireInSeconds: policy.expireInSeconds ?? 900,
  };
}

/** Processed events are kept this long, then deleted (they hold email addresses). */
export const PROVIDER_EVENT_RETENTION_DAYS = RETENTION_DAYS.notices;

/**
 * The value with every string made storable as jsonb: PostgreSQL refuses the NUL character and
 * unpaired UTF-16 surrogates, both of which valid JSON may carry (a remote mail server's bounce
 * text, for one). They become U+FFFD, so a signed event is always stored rather than refused on
 * every retry.
 */
const UNPAIRED_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function jsonbSafe(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(UNPAIRED_SURROGATE, '\ufffd').replaceAll('\u0000', '\ufffd');
  }
  if (Array.isArray(value)) return value.map(jsonbSafe);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [jsonbSafe(key) as string, jsonbSafe(item)]),
    );
  }
  return value;
}

/** Stores an event unless it is already stored. True for the first delivery, false for a replay. */
export async function storeProviderEvent(
  sql: postgres.Sql | postgres.TransactionSql,
  event: { provider: Provider; eventId: string; type: string; payload: object; now: Date },
): Promise<boolean> {
  const stored = await sql`
    INSERT INTO provider_events (provider, event_id, type, payload, received_at)
    VALUES (${event.provider}, ${event.eventId}, ${event.type},
            ${sql.json(jsonbSafe(event.payload) as postgres.JSONValue)}, ${event.now})
    ON CONFLICT (provider, event_id) DO NOTHING
  `;
  return stored.count === 1;
}

export interface SuppressionDecision {
  reason: 'bounce' | 'complaint';
  recipients: string[];
  /** Resend's ID for the email it is about; null when the event does not name one. */
  emailId: string | null;
}

export type ApplyResult =
  | { status: 'applied'; suppressed: string[] }
  | { status: 'already_processed' }
  | { status: 'missing' };

/**
 * Stops all of our mail to a simplified address, in the caller's transaction. An unsubscribe that is
 * there becomes the stricter reason, and any other block stays as it is. False when it was one.
 */
export async function blockAddress(
  tx: postgres.TransactionSql,
  block: { address: string; reason: 'bounce' | 'complaint' | 'manual'; source: string; now: Date },
): Promise<boolean> {
  const { address, reason, source, now } = block;
  const stopped = await tx`
    INSERT INTO suppressions (email_normalized, reason, source, created_at)
    VALUES (${address}, ${reason}, ${source}, ${now})
    ON CONFLICT (email_normalized) DO UPDATE
      SET reason = EXCLUDED.reason, source = EXCLUDED.source
      WHERE suppressions.reason = 'unsubscribe'
  `;
  // A bounce or complaint ends the lead's sequence (11.2); lead_sequence_stop() also reads the
  // suppression, so this is the status the console shows.
  if (reason !== 'manual') {
    await tx`
      UPDATE leads SET status = ${reason === 'complaint' ? 'complained' : 'bounced'}
      WHERE email_normalized = ${address}
        AND status IN ('imported', 'in_sequence', 'engaged', 'unsubscribed')
    `;
  }
  return stopped.count > 0;
}

/**
 * Applies a stored Resend event once: writes `suppressions` for what `decide` reads from it (a
 * bounce or complaint, with its recipients), records it against the email it is about
 * (`email_harm`, which a wave's pause counts), and marks the event processed, in one transaction.
 * An existing unsubscribe becomes the stricter reason; any other suppression stays as it is.
 */
export async function applyResendEvent(
  sql: postgres.Sql,
  eventId: string,
  decide: (payload: unknown) => SuppressionDecision | null,
  now: Date = new Date(),
): Promise<ApplyResult> {
  return sql.begin(async (tx) => {
    const [event] = await tx<{ payload: unknown; processed_at: Date | null }[]>`
      SELECT payload, processed_at FROM provider_events
      WHERE provider = 'resend' AND event_id = ${eventId} FOR UPDATE
    `;
    if (!event) return { status: 'missing' } as const;
    if (event.processed_at) return { status: 'already_processed' } as const;

    const decision = decide(event.payload);
    const suppressed: string[] = [];
    for (const recipient of decision?.recipients ?? []) {
      let normalized: string;
      try {
        normalized = normalizeEmail(recipient);
      } catch {
        continue;
      }
      if (suppressed.includes(normalized)) continue;
      const reason = decision?.reason ?? 'bounce';
      await blockAddress(tx, { address: normalized, reason, source: `resend:${eventId}`, now });
      suppressed.push(normalized);
    }
    if (decision?.emailId) {
      await tx`
        INSERT INTO email_harm (provider_id, reason, at)
        VALUES (${decision.emailId}, ${decision.reason}, ${now})
        ON CONFLICT (provider_id, reason) DO NOTHING
      `;
    }
    await tx`
      UPDATE provider_events SET processed_at = ${now}
      WHERE provider = 'resend' AND event_id = ${eventId}
    `;
    return { status: 'applied', suppressed } as const;
  }) as Promise<ApplyResult>;
}

/** Deletes processed events older than PROVIDER_EVENT_RETENTION_DAYS. */
export async function pruneProviderEvents(
  sql: postgres.Sql,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - PROVIDER_EVENT_RETENTION_DAYS * 86_400_000);
  const deleted = await sql`
    DELETE FROM provider_events WHERE processed_at IS NOT NULL AND processed_at < ${cutoff}
  `;
  return deleted.count;
}

/** Those who tell us what our streamers' channels do. Theirs are the events of `/webhooks`. */
export type ChannelProvider = 'twitch' | 'youtube';

export interface PendingEvent {
  type: string;
  payload: unknown;
  receivedAt: Date;
}

/** A stored event nobody has handled yet; null when it has been, or is not there. */
export async function pendingEvent(
  sql: postgres.Sql | postgres.TransactionSql,
  provider: ChannelProvider,
  eventId: string,
): Promise<PendingEvent | null> {
  const [event] = await sql<PendingEvent[]>`
    SELECT type, payload, received_at AS "receivedAt" FROM provider_events
    WHERE provider = ${provider} AND event_id = ${eventId} AND processed_at IS NULL
  `;
  return event ?? null;
}

/** The events of a provider that wait to be handled besides these, the oldest first. */
export async function otherPendingEvents(
  sql: postgres.Sql | postgres.TransactionSql,
  provider: ChannelProvider,
  { besides, limit }: { besides: readonly string[]; limit: number },
): Promise<(PendingEvent & { eventId: string })[]> {
  const events = await sql<(PendingEvent & { eventId: string })[]>`
    SELECT event_id AS "eventId", type, payload, received_at AS "receivedAt" FROM provider_events
    WHERE provider = ${provider} AND event_id <> ALL (${[...besides]}) AND processed_at IS NULL
    ORDER BY received_at, event_id LIMIT ${limit}
  `;
  return [...events];
}

/**
 * Marks an event handled and forgets what it said (10.6). The row stays for its message ID alone,
 * so a repeat is still known for one.
 */
export async function finishEvent(
  sql: postgres.Sql | postgres.TransactionSql,
  provider: ChannelProvider,
  eventId: string,
  now: Date,
): Promise<void> {
  await sql`
    UPDATE provider_events SET processed_at = ${now}, payload = '{}'
    WHERE provider = ${provider} AND event_id = ${eventId} AND processed_at IS NULL
  `;
}

/**
 * For how many hours they are kept, handled or not. Twitch's: a repeat is refused by its time after
 * ten minutes, and what a channel did yesterday is of no use to anyone. YouTube's may have to wait
 * for the next day's quota.
 */
export const EVENT_RETENTION_HOURS: Record<ChannelProvider, number> = { twitch: 24, youtube: 72 };

/** Deletes the events that are older than that. */
export async function pruneEvents(
  sql: postgres.Sql | postgres.TransactionSql,
  provider: ChannelProvider,
  now: Date,
): Promise<{ deleted: number; unhandled: number }> {
  const cutoff = new Date(now.getTime() - EVENT_RETENTION_HOURS[provider] * 3_600_000);
  const rows = await sql<{ unhandled: boolean }[]>`
    DELETE FROM provider_events WHERE provider = ${provider} AND received_at < ${cutoff}
    RETURNING processed_at IS NULL AS unhandled
  `;
  return { deleted: rows.length, unhandled: rows.filter((row) => row.unhandled).length };
}
