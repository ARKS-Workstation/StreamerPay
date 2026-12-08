import { normalizeEmail } from '@sp/domain';
import type postgres from 'postgres';

/**
 * Inbound webhook events (plan 3.3): stored once by provider and message ID before any work, then
 * applied by a worker job (migration 0019).
 */

export type Provider = 'resend' | 'twitch' | 'youtube';

/** The job that applies a stored Resend event; `{ eventId }` is its payload. */
export const RESEND_EVENT_JOB = 'resend-event';

/** Processed events are kept this long, then deleted (they hold email addresses). */
export const PROVIDER_EVENT_RETENTION_DAYS = 90;

/** Stores an event unless it is already stored. True for the first delivery, false for a replay. */
export async function storeProviderEvent(
  sql: postgres.Sql | postgres.TransactionSql,
  event: { provider: Provider; eventId: string; type: string; payload: object; now: Date },
): Promise<boolean> {
  const stored = await sql`
    INSERT INTO provider_events (provider, event_id, type, payload, received_at)
    VALUES (${event.provider}, ${event.eventId}, ${event.type},
            ${sql.json(event.payload as postgres.JSONValue)}, ${event.now})
    ON CONFLICT (provider, event_id) DO NOTHING
  `;
  return stored.count === 1;
}

export interface SuppressionDecision {
  reason: 'bounce' | 'complaint';
  recipients: string[];
}

export type ApplyResult =
  | { status: 'applied'; suppressed: string[] }
  | { status: 'already_processed' }
  | { status: 'missing' };

/**
 * Applies a stored Resend event once: writes `suppressions` for what `decide` reads from it (a
 * bounce or complaint, with its recipients), and marks the event processed, in one transaction.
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
      await tx`
        INSERT INTO suppressions (email_normalized, reason, source, created_at)
        VALUES (${normalized}, ${decision?.reason ?? 'bounce'}, ${`resend:${eventId}`}, ${now})
        ON CONFLICT (email_normalized) DO UPDATE
          SET reason = EXCLUDED.reason, source = EXCLUDED.source
          WHERE suppressions.reason = 'unsubscribe'
      `;
      suppressed.push(normalized);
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
