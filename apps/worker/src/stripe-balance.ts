import {
  balanceReadTo,
  followPayment,
  noteBalanceRead,
  openQueueItem,
  storeBalanceTransactions,
  unheardPayments,
  unmatchedMoney,
  type PaymentDeps,
} from '@sp/db';
import type { Logger } from '@sp/domain';
import { StripeApiError, type StripeClient } from '@sp/integrations/stripe';

import { defineJob } from './jobs';

const DAY = 86_400_000;
/** Read again each time, since Stripe can list a movement later than it happened. */
const READ_AGAIN_DAYS = 2;
/** More than this at once, of either side, is one trouble and not a hundred. The rest comes later. */
const UNMATCHED_AT_ONCE = 50;

export interface StripeBalanceDeps extends PaymentDeps {
  stripe: PaymentDeps['stripe'] & Pick<StripeClient, 'balanceTransactions'>;
}

interface Context {
  requestId: string;
  log: Logger;
  signal?: AbortSignal;
}

export interface BalanceReading {
  /** How many movements Stripe listed, and how many of them were new. */
  read: number;
  stored: number;
  /** Payments that Stripe had not told us of, and that are in our books now. */
  found: number;
  /** What came to the founders because one side has it and the other has not. */
  unmatched: number;
}

/** Stripe did not say: the same question can have an answer in a while. */
const noAnswer = (error: unknown): boolean =>
  error instanceof StripeApiError &&
  (error.status === null || error.status === 429 || error.status >= 500);

/**
 * Looks at the payments that our books lack: Stripe's message about one can get lost, and the sweep
 * asks only about pages whose order is still open. So a buyer who paid twice has their money again
 * without a founder. What is no payment of our checkout, or cannot be, stays for one. Gives back those
 * that Stripe gave no answer about, which the next reading asks about again.
 */
async function followUnheard(
  deps: StripeBalanceDeps,
  { requestId, log, signal }: Context,
): Promise<{ found: number; unanswered: Set<string> }> {
  let found = 0;
  const unanswered = new Set<string>();
  for (const { chargeId, subject } of await unheardPayments(deps.sql, UNMATCHED_AT_ONCE)) {
    signal?.throwIfAborted();
    try {
      const outcome = await followPayment(deps, { chargeId }, requestId);
      if (outcome.result !== 'synced') continue;
      found += 1;
      const { orderId, changes } = outcome;
      log.warn({ chargeId, orderId, changes }, 'found a payment that Stripe had not told us of');
    } catch (error) {
      if (noAnswer(error)) unanswered.add(subject);
      log.error({ err: error, chargeId }, 'a payment on the balance could not be looked at');
    }
  }
  return { found, unanswered };
}

/**
 * Stores what moved on our balance at Stripe since the last time (plan 5.7), follows the payments that
 * we had not heard of, and brings what does not match then to the founders. Stripe lists the newest
 * first, so only a reading that came to its end counts as one: one that stopped half-way is done again,
 * and stores nothing twice.
 */
export async function readStripeBalance(
  deps: StripeBalanceDeps,
  context: Context,
): Promise<BalanceReading> {
  const { sql, stripe, clock = () => new Date() } = deps;
  const { signal } = context;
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

  const { found, unanswered } = await followUnheard(deps, context);
  const alone = await unmatchedMoney(sql, { readTo: began, limit: UNMATCHED_AT_ONCE });
  const unmatched = alone.filter(({ subject }) => !unanswered.has(subject));
  for (const item of unmatched) {
    await openQueueItem(sql, { kind: 'reconciliation', ...item, now: clock() });
  }
  if (unanswered.size > 0) {
    throw new Error(`Stripe gave no answer about ${unanswered.size} payments on the balance`);
  }
  return { read, stored, found, unmatched: unmatched.length };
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
    handler: async (_payload, context) => {
      context.log.info(await readStripeBalance(deps, context), 'Stripe balance read');
    },
  });
