import {
  checkReferrals,
  findOwnPurchases,
  followReferrals,
  lateIdentityChecks,
  MATCH_WORDS,
  type Alerter,
  type CaseWords,
  type ReferralMatch,
  type TransactionalQueue,
} from '@sp/db';
import { referralQuestion, referralReleasedNotice, referralVoidedNotice } from '@sp/emails';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/** Who is who (plan 12.3, 13; Creator Terms 8.3 and 36): the checks, and what comes of them. */

export interface ReferralJobDeps {
  sql: postgres.Sql;
  queue: TransactionalQueue;
  alerter: Alerter;
  /** Our own site, for the notices. */
  origin: string;
  clock?: () => Date;
}

const words = (matches: readonly ReferralMatch[]) => matches.map((match) => MATCH_WORDS[match]);

const caseWords = (origin: string): CaseWords => ({
  ask: ({ matches, since, until }) =>
    referralQuestion({ common: words(matches), since, until, origin }),
  released: ({ matches }) => referralReleasedNotice({ common: words(matches) }),
  voided: ({ match }) => referralVoidedNotice({ by: match, origin }),
});

/**
 * Every day: compares each streamer with who invited them, and the sales of the last days with their
 * streamers. The first is done again before every batch of payouts is drafted. A founder has 30 days
 * for a match (Creator Terms 36.21), and hears of it a week before they are over.
 */
export const identityChecksJob = ({
  sql,
  alerter,
  clock = () => new Date(),
}: Pick<ReferralJobDeps, 'sql' | 'alerter' | 'clock'>) =>
  defineJob({
    name: 'identity-checks',
    cron: '38 5 * * *',
    retryLimit: 2,
    retryDelaySeconds: 600,
    handler: async (_payload, { log }) => {
      const pairs = await checkReferrals(sql, clock());
      const sales = await findOwnPurchases(sql, clock());
      // Counts only: never who, nor what they have in common.
      const { checked, changed } = pairs;
      log.info({ checked, changed, ownPurchases: sales.found }, 'compared streamers and buyers');
      const late = await lateIdentityChecks(sql, clock());
      if (late === 0) await alerter.clear('identity_checks_late');
      else {
        await alerter.raise({
          key: 'identity_checks_late',
          title: 'Identity checks wait for a decision',
          detail: {
            cases: late,
            fix: 'Open them in the founder queue: “Release the share” or “Ask the inviter”. The Creator Terms promise a decision within 30 days (36.21).',
          },
        });
      }
      for (const { recruitId, error } of pairs.failed) {
        log.error({ recruitId, err: error }, 'a comparison went wrong');
      }
      for (const { orderId, error } of sales.failed) {
        log.error({ orderId, err: error }, 'a comparison went wrong');
      }
      const failed = pairs.failed.length + sales.failed.length;
      if (failed > 0) throw new Error(`${failed} comparisons went wrong`);
    },
  });

/**
 * Every hour: does what a founder decided about an invitation. The inviter is asked, or told the result,
 * and the shares of an invitation that was voided go to the platform.
 */
export const followReferralsJob = ({
  sql,
  queue,
  origin,
  clock = () => new Date(),
}: Omit<ReferralJobDeps, 'alerter'>) =>
  defineJob({
    name: 'referral-cases',
    cron: '12 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    handler: async (_payload, { log, requestId }) => {
      const run = await followReferrals(sql, {
        ...{ queue, requestId, words: caseWords(origin), now: clock() },
      });
      const { failed, ...done } = run;
      if (done.asked + done.told + done.moved > 0)
        log.info(done, 'followed the founders’ decisions');
      for (const { subject, error } of failed)
        log.error({ subject, err: error }, 'a case went wrong');
      if (failed.length > 0) throw new Error(`${failed.length} cases went wrong`);
    },
  });
