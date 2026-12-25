import { E2_AFTER_E1_DAYS, E3_AFTER_E2_DAYS, E3_PER_HOUR } from '@sp/config';
import {
  approvedSequenceVariants,
  autoPauseWaves,
  selfPausedWaves,
  WAVE_PAUSED_ALERT,
  wavePausedAlertKey,
  waveTime,
  type AutoPause,
  dueSequenceLeads,
  E3_STEPS,
  markLeadInSequence,
  newsForLeads,
  noteLaunchMail,
  notePlaytestMail,
  queueMessage,
  SEQUENCE_PROBE_MINUTES,
  SEQUENCE_STEP_ATTEMPTS,
  SEQUENCE_TEMPLATE_IDS,
  sequenceStepGate,
  waitingSequenceLeads,
  type Alerter,
  type DueInput,
  type SequenceStep,
  type SequenceVariant,
  type TransactionalQueue,
} from '@sp/db';
import { newsSlots, slotsIn, termSlotValues } from '@sp/emails';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * The pre-engagement sequence (plan 11.2, T31, P21). Every minute this job queues the emails that
 * are due: E2 four days after a lead's E1 was sent, E1 to each lead whose wave has started, and E3
 * once there is news: a game on sale, or a playtest that a founder has us tell people of. Every lead who
 * had E2 is due that at once, so it goes to `E3_PER_HOUR` an hour. It never queues anything
 * for a lead whose sequence has stopped (engagement, sign-up, unsubscribe, bounce, complaint, "not a
 * streamer"), or whose reply still waits for what follows from it (11.3); the send job checks that
 * again as it sends. The `lead_waves` kill switch holds every step while it is off, and a wave whose
 * bounces or complaints pass their limit pauses itself and alerts the founders (P21), its leads held
 * until a founder resumes it.
 */

export const SEQUENCE_TICK_JOB = 'sequence-tick';

/** Emails queued per step per run: a wave of 300 starts within three minutes. */
export const SEQUENCE_BATCH = 100;

export { SEQUENCE_PROBE_MINUTES, SEQUENCE_STEP_ATTEMPTS } from '@sp/db';

export interface SequenceDeps {
  sql: postgres.Sql;
  /** Queues the send job in the same transaction as the message row. */
  queue: TransactionalQueue;
  alerter: Alerter;
  clock?: () => Date;
  batch?: number;
}

export interface QueuedStep {
  leadId: string;
  step: SequenceStep;
  attempt: number;
  variantId: string;
  messageId: string;
}

export interface TickResult {
  /** The `lead_waves` switch is off: nothing was queued. */
  paused: boolean;
  queued: QueuedStep[];
  /** Leads due a step that no approved variant of it can be filled for. */
  waiting: Record<SequenceStep, number>;
  /**
   * Steps held: a batch still on its way, as many as an hour takes, or a failure until a probe goes
   * out (`sequenceStepGate`).
   */
  held: SequenceStep[];
  /** Waves that paused themselves on this run (bounces or complaints past their limit). */
  wavesPaused: AutoPause[];
}

const STEP_NAME = { 1: 'E1', 2: 'E2', 3: 'E3' } as const;

/** Whose wordings the dated steps send, by their step in `message_variants`. E3's go by its news. */
const WORDINGS = { 1: 'e1', 2: 'e2' } as const;

/** The alert raised while leads wait for a variant of a step (plan 3.8). */
export const waitingAlertKey = (step: SequenceStep) => `sequence_waiting:e${step}`;

/** An approved variant that a lead can be sent, and what it needs from them beyond the terms. */
export interface UsableVariant {
  variant: SequenceVariant;
  needs: 'nothing' | 'form_date';
}

/** Leaves out a variant with a slot no lead has (a ledger slot), which is never sent. */
export function usableVariants(
  variants: readonly SequenceVariant[],
  /** Slots that the step fills for every lead. */
  own: readonly string[] = [],
): UsableVariant[] {
  const termKeys = new Set([...Object.keys(termSlotValues()), ...own]);
  return variants.flatMap((variant): UsableVariant[] => {
    const needs = new Set(
      [variant.subject, variant.preheader, variant.body]
        .flatMap((text) => slotsIn(text))
        .filter((key) => !termKeys.has(key)),
    );
    if (needs.size === 0) return [{ variant, needs: 'nothing' }];
    return needs.size === 1 && needs.has('form_date') ? [{ variant, needs: 'form_date' }] : [];
  });
}

/**
 * Approved variants rotate equally (P25): of those that fit, the least used, then the lowest slot.
 * Null when none does.
 */
export const leastUsed = (fitting: readonly SequenceVariant[]): SequenceVariant | null =>
  [...fitting].sort((a, b) => a.uses - b.uses || a.slot - b.slot)[0] ?? null;

/** A lead without a form date gets a variant that does not quote it, or none. */
export const pickVariant = (
  usable: readonly UsableVariant[],
  lead: { formDate: string | null },
): SequenceVariant | null =>
  leastUsed(
    usable.filter((c) => c.needs === 'nothing' || lead.formDate !== null).map((c) => c.variant),
  );

/** Queues the sequence emails due at the job's clock; see the module comment. */
export async function runSequenceTick(deps: SequenceDeps, requestId: string): Promise<TickResult> {
  const now = (deps.clock ?? (() => new Date()))();
  const batch = deps.batch ?? SEQUENCE_BATCH;
  const due: DueInput = {
    now,
    e2AfterE1Days: E2_AFTER_E1_DAYS,
    e3AfterE2Days: E3_AFTER_E2_DAYS,
    maxAttempts: SEQUENCE_STEP_ATTEMPTS,
  };
  const result = await deps.sql.begin(async (tx): Promise<TickResult> => {
    const waiting: Record<SequenceStep, number> = { 1: 0, 2: 0, 3: 0 };
    const held: SequenceStep[] = [];
    // A wave whose bounces or complaints have passed their limit pauses before anything more of
    // it is queued (P21); bounces from earlier sends still count while the switch is off.
    const wavesPaused = await autoPauseWaves(tx, now);
    const [waves] = await tx<{ is_on: boolean }[]>`
      SELECT is_on FROM runtime_switches WHERE name = 'lead_waves'
    `;
    if (!waves?.is_on) return { paused: true, queued: [], waiting, held, wavesPaused };

    const news = await newsForLeads(tx, now);
    const wordings = { ...WORDINGS, 3: news && E3_STEPS[news.about] };
    const variants = await approvedSequenceVariants(
      tx,
      Object.values(wordings).filter((step) => step !== null),
    );
    const queued: QueuedStep[] = [];
    // E2 first: those leads are mid-sequence and their day is set. Each step has its own batch,
    // so none can use up another's.
    for (const step of [2, 1, 3] as const) {
      const wording = wordings[step];
      if (!wording) continue;
      const usable = usableVariants(
        variants.filter((v) => v.step === wording),
        newsSlots(wording),
      );
      // Leads no variant fits are counted, not read: they never hold up the leads behind them.
      if (usable.length === 0) {
        waiting[step] = await waitingSequenceLeads(tx, step, { ...due, only: 'all' });
        continue;
      }
      const undated = usable.some((c) => c.needs === 'nothing');
      if (!undated) {
        waiting[step] = await waitingSequenceLeads(tx, step, { ...due, only: 'without_form_date' });
      }
      const gate = await sequenceStepGate(tx, SEQUENCE_TEMPLATE_IDS[step], {
        now,
        probeMinutes: SEQUENCE_PROBE_MINUTES,
        batch,
        ...(step === 3 ? { perHour: E3_PER_HOUR } : {}),
      });
      if (gate.state === 'held') {
        held.push(step);
        continue;
      }
      const leads = await dueSequenceLeads(tx, step, {
        ...due,
        limit: gate.room,
        withFormDate: !undated,
      });
      for (const lead of leads) {
        const pick = pickVariant(usable, lead);
        if (!pick) continue;
        const message = await queueMessage(tx, deps.queue, {
          kind: 'lead',
          recipient: lead.email,
          templateId: SEQUENCE_TEMPLATE_IDS[step],
          // One key per try: a refused try is a record, and the next is a new email.
          idempotencyKey:
            lead.attempt === 1
              ? `sequence:e${step}:${lead.leadId}`
              : `sequence:e${step}:${lead.leadId}:${lead.attempt}`,
          leadId: lead.leadId,
          sequenceStep: step,
          variantId: pick.id,
          requestId,
        });
        if (step === 1) await markLeadInSequence(tx, lead.leadId);
        if (step === 3 && news) {
          const note = news.about === 'launch' ? noteLaunchMail : notePlaytestMail;
          await note(tx, { messageId: message.id, gameId: news.gameId });
        }
        pick.uses += 1;
        queued.push({
          leadId: lead.leadId,
          step,
          attempt: lead.attempt,
          variantId: pick.id,
          messageId: message.id,
        });
      }
    }
    return { paused: false, queued, waiting, held, wavesPaused };
  });

  // Every wave that paused itself and is still paused has its alert, raised on each run, so a
  // notification that failed is tried again; each pause has its own, closed once the wave runs.
  // One failure does not stop the others: they are thrown together at the end.
  const failures: unknown[] = [];
  const selfPaused = await selfPausedWaves(deps.sql);
  const keys = new Set(selfPaused.map(wavePausedAlertKey));
  for (const wave of selfPaused) {
    try {
      await deps.alerter.raise({
        key: wavePausedAlertKey(wave),
        title: `The wave of ${waveTime(wave.startsAt, now)} paused itself`,
        detail: {
          reason: wave.pauseReason,
          fix: 'Resume it from the console (Leads) once it is safe.',
        },
      });
    } catch (error) {
      failures.push(error);
    }
  }
  for (const incident of await deps.alerter.open([WAVE_PAUSED_ALERT])) {
    if (keys.has(incident.key)) continue;
    try {
      await deps.alerter.clear(incident.key);
    } catch (error) {
      failures.push(error);
    }
  }

  // Alerts after the commit, from counts of every waiting lead, not only this run's batch: the
  // founders hear once while leads wait, and again only if it recurs.
  if (!result.paused) {
    for (const step of [1, 2, 3] as const) {
      const count = result.waiting[step];
      if (count > 0) {
        await deps.alerter.raise({
          key: waitingAlertKey(step),
          title: `Leads are due ${STEP_NAME[step]}, but no approved ${STEP_NAME[step]} variant fits them`,
          detail: {
            leads: count,
            fix: `Approve an ${STEP_NAME[step]} variant in the console; one without {{form_date}} fits leads imported without a form date.`,
          },
        });
      } else {
        await deps.alerter.clear(waitingAlertKey(step));
      }
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'a wave alert could not be raised');
  return result;
}

export const sequenceTickJob = (deps: SequenceDeps) =>
  defineJob<Record<string, never>>({
    name: SEQUENCE_TICK_JOB,
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 50,
    handler: async (_payload, context) => {
      const result = await runSequenceTick(deps, context.requestId);
      // Counts only: never an address.
      context.log.info(
        {
          paused: result.paused,
          e1: result.queued.filter((q) => q.step === 1).length,
          e2: result.queued.filter((q) => q.step === 2).length,
          e3: result.queued.filter((q) => q.step === 3).length,
          waiting: result.waiting,
          held: result.held,
          wavesPaused: result.wavesPaused.map((w) => w.waveId),
        },
        'sequence tick',
      );
    },
  });
