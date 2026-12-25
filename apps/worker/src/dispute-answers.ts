import {
  answerDisputes,
  followPayment,
  openDisputes,
  unansweredDisputes,
  type Alerter,
  type DisputeDeps,
} from '@sp/db';

import { defineJob } from './jobs';

/** Answers to banks about disputed payments (plan 6.7, P36 part 2; Refund Policy 14.4). */

export type DisputeJobDeps = DisputeDeps & { alerter: Alerter };

/**
 * Every ten minutes: answers whoever waits, with our evidence or by letting the buyer keep the money. A
 * founder hears of what they have to answer at Stripe themselves, with the day until which they can.
 */
export const disputeAnswersJob = (deps: DisputeJobDeps) =>
  defineJob({
    name: 'dispute-answers',
    cron: '4-59/10 * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    handler: async (_payload, { log, requestId }) => {
      const { sql, alerter, clock = () => new Date() } = deps;
      const { failed, ...done } = await answerDisputes(deps, requestId);
      if (done.evidence + done.accepted + done.refused > 0) log.info(done, 'answered disputes');
      for (const { disputeId, error } of failed) {
        log.error({ disputeId, err: error }, 'a dispute was not answered');
      }
      const unanswered = await unansweredDisputes(sql, clock());
      if (!unanswered) await alerter.clear('disputes_unanswered');
      else {
        const { disputes, answerBy } = unanswered;
        await alerter.raise({
          key: 'disputes_unanswered',
          title: 'A disputed payment waits for an answer from you',
          detail: {
            disputes,
            ...(answerBy ? { answerBy: answerBy.toISOString() } : {}),
            fix: 'Open Disputes in the console. It says why ours did not go. Answer in Stripe’s dashboard before that day, or the money is lost.',
          },
        });
      }
      if (failed.length > 0) throw new Error(`${failed.length} disputes were not answered`);
    },
  });

/**
 * Every night: asks Stripe about each dispute that is not decided, in case it decided one and we never
 * heard. A buyer whose bank has found for us would wait for their game else.
 */
export const openDisputesJob = (deps: DisputeJobDeps) =>
  defineJob({
    name: 'open-disputes',
    cron: '19 3 * * *',
    retryLimit: 2,
    retryDelaySeconds: 600,
    handler: async (_payload, { log, requestId }) => {
      let failed = 0;
      for (const payment of await openDisputes(deps.sql)) {
        try {
          await followPayment(deps, payment, requestId);
        } catch (error) {
          failed += 1;
          log.error({ err: error }, 'a disputed payment could not be looked at');
        }
      }
      if (failed > 0) throw new Error(`${failed} disputed payments could not be looked at`);
    },
  });
