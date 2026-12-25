import { SUPPORT_DAYS } from '@sp/config';
import { supportWaiting, type Alerter } from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * We say that we aim to answer within seven days (Buyer Terms 19.4), and founders look at their
 * queue once a week (P36). Whoever writes on a Monday noon would be read on the seventh day, so the
 * founders hear of a buyer who has waited for five.
 */
export const SUPPORT_WAITING_ALERT = 'support_waiting';
const REMIND_AFTER_DAYS = SUPPORT_DAYS.answer - 2;

export interface SupportWaitingDeps {
  sql: postgres.Sql;
  alerter: Alerter;
  /** PUBLIC_ORIGIN, where the console is. */
  origin: string;
  clock?: () => Date;
}

/** Tells the founders about a buyer who waits for long, once, until nobody does. */
export async function remindOfSupport(deps: SupportWaitingDeps): Promise<boolean> {
  const now = (deps.clock ?? (() => new Date()))();
  const waits = await supportWaiting(deps.sql);
  const days = waits ? Math.floor((now.getTime() - waits.since.getTime()) / 86_400_000) : 0;
  if (!waits || days < REMIND_AFTER_DAYS) {
    await deps.alerter.clear(SUPPORT_WAITING_ALERT);
    return false;
  }
  await deps.alerter.raise({
    key: SUPPORT_WAITING_ALERT,
    title: `Somebody has waited ${days} days for an answer from support`,
    detail: {
      waiting: waits.waiting,
      promised: `We say that we aim to answer within ${SUPPORT_DAYS.answer} days.`,
      answer: new URL('/console/queue', deps.origin).href,
    },
  });
  return true;
}

export const supportWaitingJob = (deps: SupportWaitingDeps) =>
  defineJob<Record<string, never>>({
    name: 'support-waiting',
    cron: '20 * * * *',
    retryLimit: 1,
    retryDelaySeconds: 60,
    handler: async (_payload, { log }) => {
      if (await remindOfSupport(deps)) log.info('somebody waits long for an answer from support');
    },
  });
