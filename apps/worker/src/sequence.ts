import { E2_AFTER_E1_DAYS } from '@sp/config';
import {
  approvedSequenceVariants,
  dueSequenceSteps,
  markLeadInSequence,
  queueMessage,
  SEQUENCE_TEMPLATE_IDS,
  type Alerter,
  type TransactionalQueue,
} from '@sp/db';
import { recipientSlotValues, slotsIn, termSlotValues } from '@sp/emails';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * The pre-engagement sequence (plan 11.2, T31, P21). Every minute this job queues the emails that
 * are due: E1 to each lead whose wave has started, E2 four days after a lead's E1 was sent. It
 * never queues E3, which waits for the first playtest or the launch (M3a.25), and never queues
 * anything for a lead whose sequence has stopped (engagement, sign-up, unsubscribe, bounce,
 * complaint, "not a streamer"); the send job checks that again as it sends. The `lead_waves`
 * kill switch holds every step while it is off.
 */

export const SEQUENCE_TICK_JOB = 'sequence-tick';

/** Emails queued per run: a wave of 300 starts within three minutes. */
export const SEQUENCE_BATCH = 100;

/** Reads of due leads per run, when leads no variant fits are passed over. */
const MAX_ROUNDS = 5;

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
  step: 1 | 2;
  variantId: string;
  messageId: string;
}

export interface TickResult {
  /** The `lead_waves` switch is off: nothing was queued. */
  paused: boolean;
  queued: QueuedStep[];
  /** Leads due a step that no approved variant of it can be filled for. */
  waiting: Record<1 | 2, number>;
}

const STEP_NAME = { 1: 'E1', 2: 'E2' } as const;

/** The alert raised while leads wait for a variant of a step (plan 3.8). */
export const waitingAlertKey = (step: 1 | 2) => `sequence_waiting:e${step}`;

/** Queues the sequence emails due at the job's clock; see the module comment. */
export async function runSequenceTick(deps: SequenceDeps, requestId: string): Promise<TickResult> {
  const now = (deps.clock ?? (() => new Date()))();
  const terms = termSlotValues();
  const result = await deps.sql.begin(async (tx): Promise<TickResult> => {
    const waiting: Record<1 | 2, number> = { 1: 0, 2: 0 };
    const [waves] = await tx<{ is_on: boolean }[]>`
      SELECT is_on FROM runtime_switches WHERE name = 'lead_waves'
    `;
    if (!waves?.is_on) return { paused: true, queued: [], waiting };

    const batch = deps.batch ?? SEQUENCE_BATCH;
    const variants = await approvedSequenceVariants(tx, ['e1', 'e2']);
    const queued: QueuedStep[] = [];
    // Leads no variant fits are passed over, so they never hold up the leads behind them.
    const seen: string[] = [];
    for (let round = 0; round < MAX_ROUNDS && queued.length < batch; round += 1) {
      const due = await dueSequenceSteps(tx, {
        now,
        e2AfterE1Days: E2_AFTER_E1_DAYS,
        limit: batch - queued.length,
        skip: seen,
      });
      if (due.length === 0) break;
      for (const lead of due) {
        seen.push(lead.leadId);
        // A variant whose every slot has a value for this lead: E1 quotes the form date, and a
        // lead imported without one gets a variant that does not.
        const known = new Set(
          Object.keys({
            ...terms,
            ...recipientSlotValues({
              formDate: lead.formDate ? new Date(`${lead.formDate}T00:00:00Z`) : null,
            }),
          }),
        );
        const fits = variants.filter(
          (v) =>
            v.step === `e${lead.step}` &&
            [v.subject, v.preheader, v.body].every((text) =>
              slotsIn(text).every((key) => known.has(key)),
            ),
        );
        // Approved variants rotate equally (P25): the least used, then the lowest slot.
        const variant = fits.sort((a, b) => a.uses - b.uses || a.slot - b.slot)[0];
        if (!variant) {
          waiting[lead.step] += 1;
          continue;
        }
        const message = await queueMessage(tx, deps.queue, {
          kind: 'lead',
          recipient: lead.email,
          templateId: SEQUENCE_TEMPLATE_IDS[lead.step],
          idempotencyKey: `sequence:e${lead.step}:${lead.leadId}`,
          leadId: lead.leadId,
          sequenceStep: lead.step,
          variantId: variant.id,
          requestId,
        });
        if (lead.step === 1) await markLeadInSequence(tx, lead.leadId);
        variant.uses += 1;
        queued.push({
          leadId: lead.leadId,
          step: lead.step,
          variantId: variant.id,
          messageId: message.id,
        });
      }
    }
    return { paused: false, queued, waiting };
  });

  // Alerts after the commit: the founders hear once while leads wait, and again if it recurs.
  if (!result.paused) {
    for (const step of [1, 2] as const) {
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
          waiting: result.waiting,
        },
        'sequence tick',
      );
    },
  });
