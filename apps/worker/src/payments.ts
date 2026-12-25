import {
  expireAbandonedOrders,
  finishStripeEvent,
  followPayment,
  lostReceipts,
  overdueStripeEvents,
  pagesOfDeleted,
  pendingStripeEvent,
  sendReceiptAgain,
  STRIPE_EVENT_JOB,
  STRIPE_EVENT_POLICY,
  unpaidPages,
  unsentRefunds,
  unsettledPage,
  unsettledPayments,
  waitingRefunds,
  type Alert,
  type Alerter,
  type FollowedPayment,
  type PaymentDeps,
} from '@sp/db';
import type { Logger } from '@sp/domain';
import { paymentOfEvent, StripeApiError } from '@sp/integrations/stripe';

import { defineJob } from './jobs';

/**
 * Payments, from Stripe's word to the order and to whom it pays (plan 5, 6.1 steps 6 and 7, 6.4). An
 * event says which payment something happened to; `followPayment` asks Stripe how it stands, brings
 * its order there and settles it.
 */

export interface PaymentJobDeps extends PaymentDeps {
  alerter: Alerter;
  /** Queues the job that looks for a card fee, `seconds` from now. */
  lookAgain: (look: CardFeeLook, requestId: string, seconds: number) => Promise<unknown>;
}

/** Payments looked at together: at a big streamer's launch a buyer should still wait seconds. */
const AT_ONCE = 4;

/** What a log may say of an outcome: our own IDs, and never what Stripe wrote. */
const logged = (outcome: FollowedPayment) =>
  outcome.result === 'synced' ? { ...outcome, leftOpen: outcome.leftOpen.length } : outcome;

/** Whether there is a refund that Stripe did not take. The sweep tries again. */
const refundWaits = (outcome: FollowedPayment) =>
  outcome.result === 'synced' && outcome.refundWaits !== null;

export interface CardFeeLook {
  orderId: string;
  /** 1 for the first look after the one at the payment itself. */
  nth: number;
}

/** From each look to the next, in seconds. After the last one the sweep goes on by itself. */
const NEXT_LOOK_SECONDS = [5, 15, 60, 300];

/**
 * Stripe may say what it took for the card a little after the payment. The sale cannot be posted
 * without it, so the payment is soon looked at again (plan 6.4). Its buyer has the game already.
 */
async function lookAgainForFee(
  { lookAgain }: PaymentJobDeps,
  outcome: FollowedPayment | null,
  looked: number,
  requestId: string,
): Promise<void> {
  if (outcome?.result !== 'synced' || outcome.sale !== 'waits_for_fee') return;
  const seconds = NEXT_LOOK_SECONDS[looked];
  if (seconds === undefined) return;
  await lookAgain({ orderId: outcome.orderId, nth: looked + 1 }, requestId, seconds);
}

/** Does what one stored event asks for. A repeat, or an event that somebody else handled, is left. */
export async function handleStripeEvent(
  deps: PaymentJobDeps,
  eventId: string,
  { requestId, log }: { requestId: string; log: Logger },
): Promise<FollowedPayment | null> {
  const { sql, clock = () => new Date() } = deps;
  const event = await pendingStripeEvent(sql, eventId);
  if (!event) {
    log.info({ eventId }, 'this Stripe event was handled before');
    return null;
  }
  const ref = paymentOfEvent(event.payload);
  const outcome = ref ? await followPayment(deps, ref, requestId) : null;
  const about = { eventId, type: event.type, ...(outcome ? logged(outcome) : {}) };
  if (!outcome) log.warn(about, 'a Stripe event names no payment');
  else if (outcome.result === 'unknown_order') log.warn(about, 'a payment for an order we lack');
  else if (refundWaits(outcome)) log.warn(about, 'Stripe did not take a refund');
  else log.info(about, 'handled a Stripe event');
  await lookAgainForFee(deps, outcome, 0, requestId);
  // Last: dying before only means that the same facts are looked at once more.
  await finishStripeEvent(sql, eventId, clock());
  return outcome;
}

/**
 * Handles a stored event. When Stripe gives no answer, or one that cannot be, the job fails and
 * tries again for a day; the founders hear of an event that is 15 minutes late (plan 3.8).
 */
export const stripeEventJob = (deps: PaymentJobDeps) =>
  defineJob<{ eventId: string }>({
    name: STRIPE_EVENT_JOB,
    ...STRIPE_EVENT_POLICY,
    concurrency: AT_ONCE,
    handler: async ({ eventId }, { requestId, log }) => {
      await handleStripeEvent(deps, eventId, { requestId, log });
    },
  });

/** Looks again at a payment that had no card fee yet, unless its order has been settled since. */
export async function checkCardFee(
  deps: PaymentJobDeps,
  { orderId, nth }: CardFeeLook,
  { requestId, log }: { requestId: string; log: Logger },
): Promise<FollowedPayment | null> {
  const checkoutId = await unsettledPage(deps.sql, orderId);
  if (!checkoutId) return null;
  const outcome = await followPayment(deps, { checkoutId }, requestId);
  log.info(logged(outcome), 'looked again for a card fee');
  await lookAgainForFee(deps, outcome, nth, requestId);
  return outcome;
}

/** Queued by the job of an event, so that job's queue has to be there first. */
export const cardFeeJob = (deps: PaymentJobDeps) =>
  defineJob<CardFeeLook>({
    name: 'card-fee',
    retryLimit: 3,
    retryDelaySeconds: 30,
    concurrency: AT_ONCE,
    handler: async (look, { requestId, log }) => {
      await checkCardFee(deps, look, { requestId, log });
    },
  });

/** A payment page is open for 31 minutes; Stripe's word that it closed comes within seconds. */
const LATE_AFTER_MINUTES = 35;
/** An order is settled right after its news. By now, whoever was at it is not coming back. */
const UNSETTLED_AFTER_MINUTES = 5;
/** Stripe is seldom this slow. The founders are told, since a streamer waits to see their sale. */
const UNSETTLED_TOO_LONG_HOURS = 24;
/** Whoever decides on a refund sends it as well. By now, that did not work. */
const UNSENT_AFTER_MINUTES = 1;
/** A buyer was promised their money at once (Refund Policy 9.5). */
const UNSENT_TOO_LONG_MINUTES = 60;
/** Stripe mostly passes a refund on at once. By now it waits for something, such as money of ours. */
const WAITING_TOO_LONG_HOURS = 24;
/** When the job of an event has used up its own tries, which take a day. */
const GIVEN_UP_AFTER_HOURS = 26;
/** The most of either in one run; the next run takes the rest. */
const MOST = 100;

export interface PaymentSweep {
  /** Orders whose payment page was asked about. */
  asked: number;
  /** Those that had been paid, or had come to nothing, without our hearing of it. */
  changed: number;
  /** Orders given up: they never had a payment page, or one that Stripe does not know. */
  abandoned: number;
  /** Payments that the ledger has now: their job had died, or there was no card fee yet. */
  settled: number;
  /** Those of which Stripe still has not said the card fee. */
  waiting: number;
  /** Refunds that were decided and had not gone to Stripe, and that are done with now. */
  refunded: number;
  /** Those that Stripe still did not take. */
  unsent: number;
  /** Events handled after their own job had given up on them. */
  events: number;
  /** Receipts that go out again, since none of the order's could be sent. */
  receipts: number;
  /** What Stripe gave no answer about; the next run asks again. */
  failed: number;
}

/**
 * What no webhook told us. A buyer who paid while Stripe could not reach us still gets their game,
 * and an order that nobody paid for stops standing in the way of their next one. A receipt that Resend
 * did not take for hours goes out again.
 */
export async function sweepPayments(
  deps: PaymentJobDeps,
  context: { requestId: string; log: Logger; signal?: AbortSignal },
): Promise<PaymentSweep> {
  const { sql, alerter, clock = () => new Date() } = deps;
  const { requestId, log, signal } = context;
  const now = clock();
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  const nothing = { asked: 0, changed: 0, abandoned: 0, settled: 0, waiting: 0, refunded: 0 };
  const sweep: PaymentSweep = { ...nothing, unsent: 0, events: 0, receipts: 0, failed: 0 };
  /** One that fails must not keep the others waiting. */
  const each = async <T>(items: readonly T[], work: (item: T) => Promise<void>) => {
    for (const item of items) {
      if (signal?.aborted) return;
      try {
        await work(item);
      } catch (error) {
        sweep.failed += 1;
        log.error({ err: error }, 'a payment could not be looked at');
      }
    }
  };

  /** Made with a key that is not ours any more: nobody can pay there. */
  const unknown: string[] = [];
  await each(await unpaidPages(sql, ago(LATE_AFTER_MINUTES), MOST), async ({ checkoutId }) => {
    sweep.asked += 1;
    try {
      const outcome = await followPayment(deps, { checkoutId }, requestId);
      if (outcome.result === 'synced' && outcome.changes.length > 0) sweep.changed += 1;
    } catch (error) {
      if (!(error instanceof StripeApiError && error.status === 404)) throw error;
      unknown.push(checkoutId);
    }
  });
  sweep.abandoned = await expireAbandonedOrders(sql, now, unknown);
  const unsettled = await unsettledPayments(sql, ago(UNSETTLED_AFTER_MINUTES), MOST);
  await each(unsettled, async ({ paymentIntentId }) => {
    const outcome = await followPayment(deps, { paymentIntentId }, requestId);
    if (outcome.result !== 'synced') return;
    if (outcome.settled) sweep.settled += 1;
    else sweep.waiting += 1;
  });
  const decided = await unsentRefunds(sql, ago(UNSENT_AFTER_MINUTES), MOST);
  await each(decided, async ({ paymentIntentId }) => {
    const outcome = await followPayment(deps, { paymentIntentId }, requestId);
    if (!refundWaits(outcome)) sweep.refunded += 1;
    else {
      sweep.unsent += 1;
      log.warn(logged(outcome), 'Stripe did not take a refund');
    }
  });
  await each(await overdueStripeEvents(sql, ago(GIVEN_UP_AFTER_HOURS * 60), MOST), async (id) => {
    await handleStripeEvent(deps, id, context);
    sweep.events += 1;
  });
  await each(await lostReceipts(sql, now, MOST), async (order) => {
    if (await sendReceiptAgain({ sql, queue: deps.queue, now }, order, requestId)) {
      sweep.receipts += 1;
    }
  });

  const unsettledLate = await unsettledPayments(sql, ago(UNSETTLED_TOO_LONG_HOURS * 60), 20);
  await tellAbout(alerter, 'sales_unsettled', unsettledLate, {
    title: 'The ledger lacks payments or refunds from over a day ago',
    detail: {
      orders: [...new Set(unsettledLate.map(({ orderId }) => orderId))],
      fix: 'Their buyers have what is theirs, and what the streamers see is not right yet. In Stripe, open the payment of one: if its balance transaction names no fee, ask Stripe why. If it does, the log of payment-sweep says why the order could not be settled.',
    },
  });
  const unsentLate = await unsentRefunds(sql, ago(UNSENT_TOO_LONG_MINUTES), 20);
  await tellAbout(alerter, 'refunds_unsent', unsentLate, {
    title: 'Stripe has not taken refunds that were decided over an hour ago',
    detail: {
      payments: unsentLate.map(({ paymentIntentId }) => paymentIntentId),
      fix: 'Their buyers wait for their money. We try again every ten minutes, and the log of payment-sweep has what Stripe answers. When it cannot be fixed soon, refund the payment in full in Stripe: that is noticed here, and our own refund is dropped.',
    },
  });
  const waitingLate = await waitingRefunds(sql, ago(WAITING_TOO_LONG_HOURS * 60), 20);
  await tellAbout(alerter, 'refunds_waiting', waitingLate, {
    title: 'Refunds have waited at Stripe for over a day',
    detail: {
      payments: waitingLate.map(({ paymentIntentId }) => paymentIntentId),
      fix: 'Their buyers wait for their money. Open the payment in Stripe, which says what its refund waits for. Mostly that is money: when our balance there is too low, the refund goes out once it is high enough again.',
    },
  });
  return sweep;
}

/**
 * Closes the payment pages of whoever has deleted their account since they opened one (Buyer Terms
 * 21.2). One that was paid just before gives no game, and `syncPayment` sends its money back. Nobody
 * can pay on a page that Stripe does not know, and the sweep ends its order.
 */
export async function closePagesOfDeleted(
  deps: PaymentJobDeps,
  { requestId, log, signal }: { requestId: string; log: Logger; signal?: AbortSignal },
): Promise<{ closed: number; failed: number }> {
  const done = { closed: 0, failed: 0 };
  for (const { checkoutId } of await pagesOfDeleted(deps.sql, MOST)) {
    if (signal?.aborted) break;
    try {
      await deps.stripe.expireCheckout(checkoutId);
      await followPayment(deps, { checkoutId }, requestId);
      done.closed += 1;
    } catch (error) {
      if (error instanceof StripeApiError && error.status === 404) continue;
      done.failed += 1;
      log.error({ err: error }, 'a payment page of a deleted account could not be closed');
    }
  }
  return done;
}

/** Raises an alert for as long as there is something to tell, and ends it after. */
async function tellAbout(
  alerter: Alerter,
  key: string,
  late: readonly unknown[],
  alert: Omit<Alert, 'key'>,
): Promise<void> {
  if (late.length === 0) await alerter.clear(key);
  else await alerter.raise({ key, ...alert });
}

/** Every minute, so that a page closes along with the account that opened it. */
export const deletedPagesJob = (deps: PaymentJobDeps) =>
  defineJob({
    name: 'deleted-accounts-pages',
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 60,
    expireInSeconds: 55,
    handler: async (_payload, { requestId, log, signal }) => {
      const { closed, failed } = await closePagesOfDeleted(deps, { requestId, log, signal });
      if (closed > 0) log.info({ closed }, 'closed payment pages of deleted accounts');
      if (failed > 0) throw new Error(`${failed} payment pages could not be closed`);
    },
  });

/** Every ten minutes: a buyer whose payment we never heard of is waiting for their game. */
export const paymentSweepJob = (deps: PaymentJobDeps) =>
  defineJob({
    name: 'payment-sweep',
    cron: '*/10 * * * *',
    retryLimit: 0,
    retryDelaySeconds: 60,
    expireInSeconds: 540,
    handler: async (_payload, { requestId, log, signal }) => {
      const sweep = await sweepPayments(deps, { requestId, log, signal });
      log.info(sweep, 'looked for payments we were not told about');
      if (sweep.failed > 0) throw new Error(`${sweep.failed} payments could not be looked at`);
    },
  });
