import type postgres from 'postgres';

import type { MessageCancelReason } from './schema/messages';

/**
 * The pre-engagement sequence's database side (plan 11.2, T31, P21): waves, when each lead's next
 * step is due, and whether its sequence has stopped. The worker's sequence job starts the steps
 * and the send job sends them; both ask `lead_sequence_stop()` (migration 0028), so a stop
 * recorded any way at all holds for both.
 */

/** The templates of the dated steps, by step: E3 is sent by the playtest or launch (M3a.25). */
export const SEQUENCE_TEMPLATE_IDS = { 1: 'lead.e1', 2: 'lead.e2' } as const;

/** Why a lead's sequence stopped (11.2); 'suppressed' is a founder's manual suppression. */
export type SequenceStop =
  | 'engaged'
  | 'signed_up'
  | 'unsubscribed'
  | 'bounced'
  | 'complained'
  | 'not_a_streamer'
  | 'suppressed';

/** How a queued sequence email that a stop makes moot is recorded. */
export const SEQUENCE_STOP_CANCEL_REASON: Readonly<
  Record<SequenceStop, Exclude<MessageCancelReason, 'refused'>>
> = {
  engaged: 'streamer_action',
  signed_up: 'streamer_action',
  unsubscribed: 'unsubscribed',
  bounced: 'bounce',
  complained: 'complaint',
  not_a_streamer: 'not_a_streamer',
  suppressed: 'manual',
};

const STOPS = new Set<string>(Object.keys(SEQUENCE_STOP_CANCEL_REASON));

/**
 * Why the lead's sequence has stopped, or null while it runs. Locks the lead row for share, so a
 * sign-up or status change that updates the lead waits for the caller's transaction (a send) to
 * finish, rather than slipping in between the check and the send.
 */
export async function leadSequenceStop(
  tx: postgres.TransactionSql,
  leadId: string,
): Promise<SequenceStop | null> {
  const [row] = await tx<{ stop: string | null }[]>`
    SELECT lead_sequence_stop(id) AS stop FROM leads WHERE id = ${leadId} FOR SHARE
  `;
  if (!row) return 'suppressed';
  if (row.stop === null) return null;
  // A status this code does not know still stops the sequence; it is reported as a founder's stop.
  return STOPS.has(row.stop) ? (row.stop as SequenceStop) : 'suppressed';
}

/**
 * Schedules a wave starting at `startsAt` with the given leads: only leads still waiting for
 * their first email (imported, in no wave) join it. Returns the wave and the leads that joined.
 */
export async function createLeadWave(
  tx: postgres.TransactionSql,
  input: { startsAt: Date; leadIds: readonly string[]; createdBy: string | null; now: Date },
): Promise<{ id: string; leadIds: string[] }> {
  const [wave] = await tx<{ id: string }[]>`
    INSERT INTO lead_waves (starts_at, created_by, created_at)
    VALUES (${input.startsAt}, ${input.createdBy}, ${input.now})
    RETURNING id
  `;
  if (!wave) throw new Error('the wave was not created');
  const joined = await tx<{ id: string }[]>`
    UPDATE leads SET wave_id = ${wave.id}
    WHERE id = ANY(${[...input.leadIds]}::uuid[]) AND wave_id IS NULL AND status = 'imported'
    RETURNING id
  `;
  return { id: wave.id, leadIds: joined.map((row) => row.id) };
}

/** A lead whose next sequence email is due. */
export interface DueStep {
  leadId: string;
  email: string;
  step: 1 | 2;
  /** The lead's form date (YYYY-MM-DD), for E1's `{{form_date}}`. */
  formDate: string | null;
}

/**
 * The leads whose next step is due at `now`, oldest wave first, at most `limit` of them, locked
 * for the caller's transaction (rows another tick holds are skipped, and so are `skip`):
 * - E1 once the lead's wave has started, unless the lead has had one;
 * - E2 once E1 was sent `e2AfterE1Days` ago, unless the lead has had one;
 * - never E3: it waits for a new-value moment (M3a.25), never a date;
 * - never to a lead whose sequence has stopped.
 */
export async function dueSequenceSteps(
  tx: postgres.TransactionSql,
  input: { now: Date; e2AfterE1Days: number; limit: number; skip?: readonly string[] },
): Promise<DueStep[]> {
  const skip = [...(input.skip ?? [])];
  const e1 = await tx<DueStep[]>`
    SELECT l.id AS "leadId", l.email, 1 AS step, l.form_date::text AS "formDate"
    FROM leads l JOIN lead_waves w ON w.id = l.wave_id
    WHERE w.starts_at <= ${input.now} AND l.status = 'imported' AND l.id <> ALL(${skip}::uuid[])
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.lead_id = l.id AND m.sequence_step = 1)
      AND lead_sequence_stop(l.id) IS NULL
    ORDER BY w.starts_at, l.id
    LIMIT ${input.limit}
    FOR UPDATE OF l SKIP LOCKED
  `;
  const room = input.limit - e1.length;
  if (room <= 0) return e1;
  const e2 = await tx<DueStep[]>`
    SELECT l.id AS "leadId", l.email, 2 AS step, l.form_date::text AS "formDate"
    FROM leads l JOIN messages m1 ON m1.lead_id = l.id AND m1.sequence_step = 1
    WHERE m1.sent_at IS NOT NULL
      AND m1.sent_at <= ${input.now}::timestamptz - make_interval(days => ${input.e2AfterE1Days})
      AND l.status = 'in_sequence' AND l.id <> ALL(${skip}::uuid[])
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.lead_id = l.id AND m.sequence_step = 2)
      AND lead_sequence_stop(l.id) IS NULL
    ORDER BY m1.sent_at, l.id
    LIMIT ${room}
    FOR UPDATE OF l SKIP LOCKED
  `;
  return [...e1, ...e2];
}

/** A lead whose E1 is queued is in the sequence. */
export async function markLeadInSequence(
  tx: postgres.TransactionSql,
  leadId: string,
): Promise<void> {
  await tx`UPDATE leads SET status = 'in_sequence' WHERE id = ${leadId} AND status = 'imported'`;
}

/** An approved variant the sequence can send, with how many emails have used it. */
export interface SequenceVariant {
  id: string;
  step: string;
  slot: number;
  subject: string;
  preheader: string;
  body: string;
  /**
   * Sequence emails queued with it since the step's newest approval: approved variants rotate
   * equally (P25), so a newly approved variant takes turns with the others from then on rather
   * than taking every send until it has caught up.
   */
  uses: number;
}

/** The approved variants for `steps`, by step and slot. */
export async function approvedSequenceVariants(
  tx: postgres.TransactionSql,
  steps: readonly string[],
): Promise<SequenceVariant[]> {
  return tx<SequenceVariant[]>`
    WITH approved AS (
      SELECT v.*, max(v.approved_at) OVER (PARTITION BY v.step) AS round_from
      FROM message_variants v
      WHERE v.status = 'approved' AND v.step = ANY(${[...steps]}::text[])
        AND v.preheader_template IS NOT NULL AND v.signature IS NOT NULL
    )
    SELECT a.id, a.step, a.slot, a.subject_template AS subject, a.preheader_template AS preheader,
           a.body_template AS body,
           (SELECT count(*)::int FROM messages m
            WHERE m.variant_id = a.id AND m.created_at >= a.round_from) AS uses
    FROM approved a
    ORDER BY a.step, a.slot
  `;
}

/** A variant as a sequence email renders it; null if there is none. */
export interface SentVariant {
  step: string;
  status: 'draft' | 'approved' | 'retired';
  subject: string;
  preheader: string | null;
  body: string;
  signature: string | null;
}

export async function sequenceVariant(
  sql: postgres.Sql | postgres.TransactionSql,
  id: string,
): Promise<SentVariant | null> {
  const [row] = await sql<SentVariant[]>`
    SELECT step, status, subject_template AS subject, preheader_template AS preheader,
           body_template AS body, signature
    FROM message_variants WHERE id = ${id}
  `;
  return row ?? null;
}

/** A lead's form date (YYYY-MM-DD), or null; undefined if there is no such lead. */
export async function leadFormDate(
  sql: postgres.Sql | postgres.TransactionSql,
  leadId: string,
): Promise<string | null | undefined> {
  const [row] = await sql<{ formDate: string | null }[]>`
    SELECT form_date::text AS "formDate" FROM leads WHERE id = ${leadId}
  `;
  return row ? row.formDate : undefined;
}
