import {
  balanceReadTo,
  noteBalanceRead,
  openQueueItem,
  storeBalanceTransactions,
  unmatchedMoney,
} from '@sp/db';
import type { StripeClient } from '@sp/integrations/stripe';
import type postgres from 'postgres';

import { defineJob } from './jobs';

const DAY = 86_400_000;
/** Read again each time, since Stripe can list a movement later than it happened. */
const READ_AGAIN_DAYS = 2;
/** More than this at once, of either side, is one trouble and not a hundred. The rest comes later. */
const UNMATCHED_AT_ONCE = 50;

export interface StripeBalanceDeps {
  sql: postgres.Sql;
  stripe: Pick<StripeClient, 'balanceTransactions'>;
  clock?: () => Date;
}

export interface BalanceReading {
  /** How many movements Stripe listed, and how many of them were new. */
  read: number;
  stored: number;
  /** What came to the founders because one side has it and the other has not. */
  unmatched: number;
}

/**
 * Stores what moved on our balance at Stripe since the last time (plan 5.7), and brings what does
 * not match to the founders. Stripe lists the newest first, so only a reading that came to its end
 * counts as one: one that stopped half-way is done again, and stores nothing twice.
 */
export async function readStripeBalance(
  { sql, stripe, clock = () => new Date() }: StripeBalanceDeps,
  signal?: AbortSignal,
): Promise<BalanceReading> {
  const began = clock();
  const last = await balanceReadTo(sql);
  const since = last && new Date(last.getTime() - READ_AGAIN_DAYS * DAY);
  let [read, stored] = [0, 0];
  for await (const page of stripe.balanceTransactions(since)) {
    signal?.throwIfAborted();
    read += page.length;
    stored += await storeBalanceTransactions(sql, page, clock());
  }
  await noteBalanceRead(sql, began, clock());

  const unmatched = await unmatchedMoney(sql, { readTo: began, limit: UNMATCHED_AT_ONCE });
  for (const item of unmatched) {
    await openQueueItem(sql, { kind: 'reconciliation', ...item, now: clock() });
  }
  return { read, stored, unmatched: unmatched.length };
}

/** Daily at 05:17 UTC, before the ledger checks, which compare our fees with these. */
export const stripeBalanceJob = (deps: StripeBalanceDeps) =>
  defineJob<Record<string, never>>({
    name: 'stripe-balance',
    cron: '17 5 * * *',
    retryLimit: 5,
    retryDelaySeconds: 300,
    // The first time reads all there ever was.
    expireInSeconds: 3600,
    handler: async (_payload, { log, signal }) => {
      log.info(await readStripeBalance(deps, signal), 'Stripe balance read');
    },
  });
