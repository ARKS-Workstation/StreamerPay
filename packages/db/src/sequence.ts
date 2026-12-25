import { E2_AFTER_E1_DAYS, E3_AFTER_E2_DAYS, E3_NEEDS_DAYS_LEFT } from '@sp/config';
import { sendPolicy } from '@sp/domain';
import type postgres from 'postgres';

import { E3_LAUNCH_STEP, launchForLeads, launchIsOver } from './launch';
import { E3_PLAYTEST_STEP, playtestForLeads, playtestIsOver } from './playtest-mail';
import type { MessageCancelReason } from './schema/messages';
import { recipientState } from './suppressions';

/**
 * The pre-engagement sequence's database side (plan 11.2, T31, P21): waves, when each lead's next
 * step is due, and whether its sequence has stopped. The worker's sequence job starts the steps
 * and the send job sends them; both ask `lead_sequence_stop()` (migration 0028), so a stop
 * recorded any way at all holds for both.
 */

/** Tries at a step before a lead is given up on: refused tries count, and each alerts. */
export const SEQUENCE_STEP_ATTEMPTS = 3;

/** After a failure, minutes before one lead is sent as a probe of whether the step works again. */
export const SEQUENCE_PROBE_MINUTES = 15;

/** The templates of the steps. */
export const SEQUENCE_TEMPLATE_IDS = { 1: 'lead.e1', 2: 'lead.e2', 3: 'lead.e3' } as const;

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

type Sql = postgres.Sql | postgres.TransactionSql;

const STOPS = new Set<string>(Object.keys(SEQUENCE_STOP_CANCEL_REASON));

/** What `lead_sequence_stop()` said. A reason this code does not know still stops the sequence. */
const asStop = (stop: string | null): SequenceStop | null =>
  stop === null ? null : STOPS.has(stop) ? (stop as SequenceStop) : 'suppressed';

/**
 * Why the lead's sequence has stopped, or null while it runs. Locks the lead row for share first,
 * then asks in a second statement, so the answer is read after any transaction that was changing
 * the lead (a sign-up linking it, a reply marking it engaged or "not a streamer", an unsubscribe)
 * has committed: under READ COMMITTED each statement reads what was committed when it started,
 * and a function in the locking statement would still read the snapshot from before the wait.
 * A stop recorded without touching the lead row (a creator signing up with the same address, a
 * `lead.engaged` event) is seen if it committed before the second statement; its writers should
 * also update the lead (M1a.22, the reply job) so that they wait for a send in progress.
 */
export async function leadSequenceStop(
  tx: postgres.TransactionSql,
  leadId: string,
): Promise<SequenceStop | null> {
  const locked = await tx`SELECT 1 FROM leads WHERE id = ${leadId} FOR SHARE`;
  if (locked.length === 0) return 'suppressed';
  const [row] = await tx<{ stop: string | null }[]>`
    SELECT lead_sequence_stop(${leadId}::uuid) AS stop
  `;
  return asStop(row?.stop ?? null);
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

/** The steps that the sequence job starts: E1 on the wave's day 0, E2 after E1, and E3 with news. */
export type SequenceStep = 1 | 2 | 3;

/** A lead whose next sequence email is due. */
export interface DueStep {
  leadId: string;
  email: string;
  step: SequenceStep;
  /** The lead's form date (YYYY-MM-DD), for E1's `{{form_date}}`. */
  formDate: string | null;
  /** This try at the step: 1, or more after refused tries. */
  attempt: number;
}

export interface DueInput {
  now: Date;
  e2AfterE1Days: number;
  e3AfterE2Days: number;
  /** Tries at a step before the lead is given up on (refused tries count). */
  maxAttempts: number;
}

/**
 * The leads a step is due for at `now`, as a FROM and WHERE: E1 once the lead's wave has started,
 * E2 once E1 was sent `e2AfterE1Days` ago; never a step the lead has had (a refused try does not
 * count) or has been refused `maxAttempts` times; never a lead whose sequence has stopped, or who
 * wrote to us and still waits for what follows from it (11.3). E3 waits for news: this says only
 * that E2 was sent `e3AfterE2Days` ago, and the caller asks whether there is any (`newsForLeads`).
 */
const dueLeads = (sql: Sql, step: SequenceStep, input: DueInput) => {
  // A refused try and a try held back by a pause were never received; only refusals count
  // against the tries a step gets.
  const notHad = sql`
    NOT EXISTS (
      SELECT 1 FROM messages m
      WHERE m.lead_id = l.id AND m.sequence_step = ${step}
        AND (m.cancel_reason IS NULL OR m.cancel_reason NOT IN ('refused', 'paused'))
    )
    AND (
      SELECT count(*) FROM messages m
      WHERE m.lead_id = l.id AND m.sequence_step = ${step} AND m.cancel_reason = 'refused'
    ) < ${input.maxAttempts}
    AND lead_sequence_stop(l.id) IS NULL
    AND NOT EXISTS (SELECT 1 FROM inbound_replies r WHERE r.lead_id = l.id AND r.settled_at IS NULL)
  `;
  // A paused wave's leads wait until it resumes.
  if (step === 1) {
    return sql`
      FROM leads l JOIN lead_waves w ON w.id = l.wave_id AND w.paused_at IS NULL
      WHERE w.starts_at <= ${input.now} AND l.status IN ('imported', 'in_sequence') AND ${notHad}
    `;
  }
  const days = step === 2 ? input.e2AfterE1Days : input.e3AfterE2Days;
  return sql`
    FROM leads l
    JOIN lead_waves w ON w.id = l.wave_id AND w.paused_at IS NULL
    JOIN messages last
      ON last.lead_id = l.id AND last.sequence_step = ${step - 1} AND last.sent_at IS NOT NULL
    WHERE last.sent_at <= ${input.now}::timestamptz - make_interval(days => ${days})
      AND l.status = 'in_sequence' AND ${notHad}
  `;
};

/**
 * Up to `limit` leads due `step` at `now`, first tries first and then the oldest, locked for the
 * caller's transaction (rows another run holds are skipped). With `withFormDate`, only leads that
 * have a form date: when every approved variant of the step quotes it.
 */
export async function dueSequenceLeads(
  tx: postgres.TransactionSql,
  step: SequenceStep,
  input: DueInput & { limit: number; withFormDate: boolean },
): Promise<DueStep[]> {
  const order = step === 1 ? tx`w.starts_at` : tx`last.sent_at`;
  return tx<DueStep[]>`
    SELECT l.id AS "leadId", l.email, ${step}::int AS step, l.form_date::text AS "formDate",
           (SELECT count(*)::int + 1 FROM messages m
            WHERE m.lead_id = l.id AND m.sequence_step = ${step}) AS attempt
    ${dueLeads(tx, step, input)}
      AND (${!input.withFormDate} OR l.form_date IS NOT NULL)
    ORDER BY attempt, ${order}, l.id
    LIMIT ${input.limit}
    FOR UPDATE OF l SKIP LOCKED
  `;
}

/**
 * How many leads are due `step` but cannot get it for want of a variant: all of them when the
 * step has no approved variant, or those without a form date when every approved one quotes it.
 */
export async function waitingSequenceLeads(
  sql: Sql,
  step: SequenceStep,
  input: DueInput & { only: 'all' | 'without_form_date' },
): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count
    ${dueLeads(sql, step, input)}
      AND (${input.only === 'all'} OR l.form_date IS NULL)
  `;
  return row?.count ?? 0;
}

/** What a lead's E3 is about: the launch of a game, or its playtest. */
export interface LeadNews {
  about: 'launch' | 'playtest';
  gameId: string;
  /** Since when we tell people of it. */
  toldAt: Date;
}

/** Whose wordings E3 has, as `message_variants` steps, by what it is about. */
export const E3_STEPS: Readonly<Record<LeadNews['about'], string>> = {
  launch: E3_LAUNCH_STEP,
  playtest: E3_PLAYTEST_STEP,
};

/**
 * The news that E3 is due for now, if any (11.2). A lead gets it once, so it is about the best there
 * is: a game that is on sale, whose code can earn, before one that streamers can only try.
 */
export async function newsForLeads(sql: Sql, now: Date): Promise<LeadNews | null> {
  const launch = await launchForLeads(sql, now);
  if (launch) return { about: 'launch', ...launch };
  const playtest = await playtestForLeads(sql, { now, daysLeft: E3_NEEDS_DAYS_LEFT });
  return playtest && { about: 'playtest', ...playtest };
}

/** Why no lead gets E3 about a playtest or a launch: they get one for good, so it is not wasted. */
export type NoE3 =
  /** Nobody has approved words for it. */
  | 'no_wording'
  /** It ends too soon. */
  | 'ends_soon'
  /** Another one runs that people were told of first. */
  | 'other_playtest'
  /** A game is on sale, which is the better news. */
  | 'launch';

const approvedWording = async (sql: Sql, step: string): Promise<boolean> => {
  const [wording] = await sql`
    SELECT 1 FROM message_variants WHERE step = ${step} AND status = 'approved' LIMIT 1
  `;
  return wording !== undefined;
};

/** How many leads are due E3 at once when there is news. */
const leadsDueE3 = (sql: Sql, now: Date): Promise<number> =>
  waitingSequenceLeads(sql, 3, {
    ...{ now, only: 'all', maxAttempts: SEQUENCE_STEP_ATTEMPTS },
    ...{ e2AfterE1Days: E2_AFTER_E1_DAYS, e3AfterE2Days: E3_AFTER_E2_DAYS },
  });

/** How many leads get E3 about a launch at once, if a game goes on sale now, or why none does. */
export const e3LaunchOutlook = async (sql: Sql, now: Date): Promise<number | 'no_wording'> =>
  (await approvedWording(sql, E3_LAUNCH_STEP)) ? leadsDueE3(sql, now) : 'no_wording';

/** How many leads get E3 about a playtest at once, if we tell people of it now, or why none does. */
export async function e3Outlook(
  sql: Sql,
  { endsAt, now }: { endsAt: Date; now: Date },
): Promise<number | NoE3> {
  if (await launchForLeads(sql, now)) return 'launch';
  if (!(await approvedWording(sql, E3_PLAYTEST_STEP))) return 'no_wording';
  const daysLeft = E3_NEEDS_DAYS_LEFT;
  if (endsAt.getTime() - now.getTime() <= daysLeft * 86_400_000) return 'ends_soon';
  if (await playtestForLeads(sql, { now, daysLeft })) return 'other_playtest';
  return leadsDueE3(sql, now);
}

/** How a step's template has fared: whether the sequence job may queue it now, and how many. */
export interface StepGate {
  state: 'open' | 'probe' | 'held';
  /** Emails it may queue now. */
  room: number;
}

/**
 * Hours after which an unsent message no longer counts as on its way: well past the send job's
 * whole retry window (MESSAGE_SEND_POLICY, about three hours with every try timing out), after
 * which the job has given it up. Only a message whose job was lost stays unsent that long.
 */
export const SEND_WINDOW_HOURS = 4;

/** The outcomes that say a template, or Resend, is not working. */
const FAILED = ['refused', 'refused_maybe_sent', 'send_failed'];

/**
 * Whether a job may queue a template now, the sequence job or the one that tells creators of a
 * playtest, so that a fault costs one batch, never a wave:
 * - emails of it still on their way count against `batch`, so while Resend is down or slow no
 *   more are queued than one batch;
 * - after a failure (a refusal, or a message given up after every retry), the step is held for
 *   `probeMinutes`, then one lead is sent as a probe, and nothing more while that probe is on its
 *   way; a probe that goes out opens the step again, and leads refused meanwhile are tried again;
 * - with `perHour`, no more than that many are queued within an hour.
 * Unsent messages queued before the failure, or longer ago than SEND_WINDOW_HOURS, are not
 * waited for: their jobs have finished or were lost.
 */
export async function sequenceStepGate(
  tx: postgres.TransactionSql,
  templateId: string,
  input: { now: Date; probeMinutes: number; batch: number; perHour?: number },
): Promise<StepGate> {
  const [last] = await tx<{ id: string; failed: boolean; at: Date }[]>`
    SELECT id, cancel_reason IS NOT NULL AS failed, coalesce(sent_at, cancelled_at) AS at
    FROM messages
    WHERE template_id = ${templateId}
      AND (sent_at IS NOT NULL OR cancel_reason = ANY(${FAILED}::text[]))
    ORDER BY coalesce(sent_at, cancelled_at) DESC, id DESC
    LIMIT 1
  `;
  // Compared in SQL: created_at has microseconds, which a JavaScript Date would lose.
  const failedId = last?.failed ? last.id : null;
  const [row] = await tx<{ pending: number; lastHour: number }[]>`
    SELECT count(*) FILTER (
             WHERE sent_at IS NULL AND cancelled_at IS NULL
               AND (${failedId}::uuid IS NULL
                    OR created_at > (SELECT created_at FROM messages WHERE id = ${failedId}::uuid))
           )::int AS pending,
           count(*) FILTER (
             WHERE created_at > now() - interval '1 hour' AND cancel_reason IS DISTINCT FROM 'paused'
           )::int AS "lastHour"
    FROM messages
    WHERE template_id = ${templateId}
      AND created_at > now() - make_interval(hours => ${SEND_WINDOW_HOURS})
  `;
  const { pending, lastHour } = row ?? { pending: 0, lastHour: 0 };
  const left = Math.max(0, (input.perHour ?? Infinity) - lastHour);
  if (!last?.failed) {
    const room = Math.min(Math.max(0, input.batch - pending), left);
    return { state: room > 0 ? 'open' : 'held', room };
  }
  const probeAt = last.at.getTime() + input.probeMinutes * 60_000;
  if (input.now.getTime() < probeAt || pending > 0 || left === 0) return { state: 'held', room: 0 };
  return { state: 'probe', room: 1 };
}

export type SequenceHold = 'switch' | 'wave' | 'reply' | 'news';

/** Whether `lead_waves` lets out what leaves from the lead-mail subdomain (3.8): also launches and playtests. */
export async function leadMailRuns(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ on: boolean }[]>`
    SELECT is_on AS on FROM runtime_switches WHERE name = 'lead_waves'
  `;
  return row?.on ?? false;
}

/**
 * Why a lead's sequence emails are held back for now, or null: the `lead_waves` kill switch is
 * off, the lead's wave is paused, they wrote to us and it is not settled yet what follows from it
 * (11.3), or what their E3 was about is over (a playtest, or the game left the store), so that it
 * waits for the next news.
 * Unlike a stop, a hold ends: the email goes once it lifts.
 */
export async function sequenceHold(
  sql: Sql,
  leadId: string,
  /** The email about to go, when there is one. */
  email: { id: string; now: Date } | null = null,
): Promise<SequenceHold | null> {
  const [row] = await sql<
    { switchOn: boolean | null; wavePaused: boolean | null; replied: boolean; over: boolean }[]
  >`
    SELECT (SELECT is_on FROM runtime_switches WHERE name = 'lead_waves') AS "switchOn",
           (SELECT w.paused_at IS NOT NULL FROM leads l JOIN lead_waves w ON w.id = l.wave_id
            WHERE l.id = ${leadId}) AS "wavePaused",
           EXISTS (SELECT 1 FROM inbound_replies
                   WHERE lead_id = ${leadId} AND settled_at IS NULL) AS replied,
           ${
             email
               ? sql`(${playtestIsOver(sql, email.id, email.now)} OR ${launchIsOver(sql, email.id)})`
               : sql`false`
           } AS over
  `;
  if (!row?.switchOn) return 'switch';
  if (row.wavePaused) return 'wave';
  if (row.replied) return 'reply';
  return row.over ? 'news' : null;
}

/** Where a lead stands in the sequence, for whoever reads about it (plan 14.2 Leads). */
export type LeadNext =
  /** Nothing more of it goes. */
  | { state: 'stopped'; why: SequenceStop }
  /** They turned invitations off: whatever comes due is cancelled. */
  | { state: 'opted_out' }
  /** It is in no wave yet. */
  | { state: 'no_wave' }
  /** `step` goes at `at`, or with the next run when that is past, once nothing holds it. */
  | { state: 'due'; step: SequenceStep; at: Date; held: SequenceHold | null }
  /** On its way to the send job, or waiting there for what holds it. */
  | { state: 'queued'; step: SequenceStep; held: SequenceHold | null }
  /** It did not go and is not tried again, so nothing comes after it. */
  | { state: 'failed'; step: SequenceStep }
  /** Both dated emails went: E3 goes with the first playtest or the launch. */
  | { state: 'waits_for_e3' }
  /** All three went. */
  | { state: 'finished' };

/**
 * What a lead gets next, by the rules that the sequence job goes by (`dueLeads`); null when there is
 * no such lead. It holds nothing: the job decides again when the time comes.
 */
export async function leadNextStep(sql: Sql, leadId: string, now: Date): Promise<LeadNext | null> {
  const [lead] = await sql<{ email: string; stop: string | null; startsAt: Date | null }[]>`
    SELECT l.email, lead_sequence_stop(l.id) AS stop, w.starts_at AS "startsAt"
    FROM leads l LEFT JOIN lead_waves w ON w.id = l.wave_id WHERE l.id = ${leadId}
  `;
  if (!lead) return null;
  const why = asStop(lead.stop);
  if (why) return { state: 'stopped', why };
  if (!sendPolicy('lead', await recipientState(sql, lead.email, now)).send) {
    return { state: 'opted_out' };
  }
  if (!lead.startsAt) return { state: 'no_wave' };
  const tries = await sql<
    {
      id: string;
      step: SequenceStep;
      sentAt: Date | null;
      cancelReason: MessageCancelReason | null;
    }[]
  >`
    SELECT id, sequence_step AS step, sent_at AS "sentAt", cancel_reason AS "cancelReason"
    FROM messages
    WHERE lead_id = ${leadId} AND sequence_step IS NOT NULL
      AND cancel_reason IS DISTINCT FROM 'paused'
  `;
  const news = await newsForLeads(sql, now);
  let due: Date | null = lead.startsAt;
  for (const step of [1, 2, 3] as const) {
    const ours = tries.filter((one) => one.step === step);
    const had = ours.find(({ cancelReason }) => cancelReason !== 'refused');
    if (had?.sentAt) {
      const days = step === 1 ? E2_AFTER_E1_DAYS : E3_AFTER_E2_DAYS;
      due = new Date(had.sentAt.getTime() + days * 86_400_000);
      // E3 waits for news as well.
      if (step === 2) due = news && new Date(Math.max(due.getTime(), news.toldAt.getTime()));
      continue;
    }
    if (had) {
      if (had.cancelReason) return { state: 'failed', step };
      return { state: 'queued', step, held: await sequenceHold(sql, leadId, { id: had.id, now }) };
    }
    if (!due) return { state: 'waits_for_e3' };
    if (ours.length >= SEQUENCE_STEP_ATTEMPTS) return { state: 'failed', step };
    return { state: 'due', step, at: due, held: await sequenceHold(sql, leadId) };
  }
  return { state: 'finished' };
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
  tx: Sql,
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

export async function sequenceVariant(sql: Sql, id: string): Promise<SentVariant | null> {
  const [row] = await sql<SentVariant[]>`
    SELECT step, status, subject_template AS subject, preheader_template AS preheader,
           body_template AS body, signature
    FROM message_variants WHERE id = ${id}
  `;
  return row ?? null;
}

/** A lead's form date (YYYY-MM-DD), or null; undefined if there is no such lead. */
export async function leadFormDate(sql: Sql, leadId: string): Promise<string | null | undefined> {
  const [row] = await sql<{ formDate: string | null }[]>`
    SELECT form_date::text AS "formDate" FROM leads WHERE id = ${leadId}
  `;
  return row ? row.formDate : undefined;
}
