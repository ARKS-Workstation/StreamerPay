import {
  clearMatched,
  failingChecks,
  moneyCheck,
  runMoneyChecks,
  type Alert,
  type Alerter,
  type CheckRun,
  type FailingCheck,
  type MoneyCheckRun,
} from '@sp/db';
import type postgres from 'postgres';

import { keepAlerts } from './alerts';
import { defineJob, type JobDefinition } from './jobs';

/**
 * The checks of the money (plan 5.7, 3.8): every hour over the orders that have changed, and every night
 * over everything. What is wrong waits for a founder in the queue, and the founders are told once for
 * each check that fails. Both end by themselves once the check finds nothing wrong any more, and so does
 * what only one side had, once both have it.
 */

const ALERTS = 'ledger_check:';

export interface MoneyCheckDeps {
  sql: postgres.Sql;
  alerter: Alerter;
  /** PUBLIC_ORIGIN, where the console is. */
  origin: string;
  clock?: () => Date;
}

const alertAbout = ({ check, count, ids }: FailingCheck, origin: string): Alert => {
  const { of, title, help } = moneyCheck(check);
  return {
    key: `${ALERTS}${check}`,
    title: `Ledger check: ${title}`,
    detail: {
      found: count,
      [`${of}s`]: ids,
      what: help,
      look: new URL('/console/reconciliation', origin).href,
    },
  };
};

export interface MoneyChecked extends MoneyCheckRun {
  /** Items about what only one side had, which closed since both have it. */
  matched: number;
}

/** Runs the checks, and keeps the founders' alerts in step with what waits in the queue. */
export async function checkMoney(
  { sql, alerter, origin, clock = () => new Date() }: MoneyCheckDeps,
  run: CheckRun,
  signal?: AbortSignal,
): Promise<MoneyChecked> {
  const matched = await clearMatched(sql, clock());
  const result = await runMoneyChecks(sql, { run, clock, ...(signal ? { signal } : {}) });
  const failing = await failingChecks(sql);
  await keepAlerts(
    alerter,
    [ALERTS],
    failing.map((one) => alertAbout(one, origin)),
  );
  return { ...result, matched };
}

const job = (
  deps: MoneyCheckDeps,
  run: CheckRun,
  schedule: Pick<JobDefinition<never>, 'name' | 'cron' | 'expireInSeconds'>,
) =>
  defineJob<Record<string, never>>({
    ...schedule,
    retryLimit: 2,
    retryDelaySeconds: 120,
    handler: async (_payload, { log, signal }) => {
      const { failed, ...done } = await checkMoney(deps, run, signal);
      // Counts only: what is wrong, and with which order, is in the console.
      if (done.faults > 0) log.warn(done, 'the money does not add up');
      else log.info(done, 'the money adds up');
      for (const { check, error } of failed) log.error({ check, err: error }, 'a check broke');
      if (failed.length > 0) throw new Error(`${failed.length} ledger checks could not be made`);
    },
  });

/**
 * Hourly at :22, after sales have cleared (:07) and what founders decided about invitations is done
 * (:12); and at 05:43 UTC, after Stripe's movements of the day were read (05:17).
 */
export const moneyCheckJobs = (deps: MoneyCheckDeps): JobDefinition<never>[] => [
  job(deps, 'changed', { name: 'order-checks', cron: '22 * * * *', expireInSeconds: 900 }),
  job(deps, 'all', { name: 'ledger-checks', cron: '43 5 * * *', expireInSeconds: 3600 }),
];
