import { randomUUID } from 'node:crypto';

import {
  addOfflinePlay,
  approveActivation,
  consumeActivation,
  followOrder,
  giveFirstLicence,
  openQueueItem,
  playedMinutes,
  pollActivation,
  refundOrder,
  startActivation,
  syncPayment,
} from '@sp/db';
import { refundEligibility, type RefundEligibility } from '@sp/domain';
import type postgres from 'postgres';

import { MINUTE } from './timeline';
import type { World } from './world';

/**
 * What a buyer does with the game and with "Request refund" (plan 6.6, 8). Who gets their money back
 * for asking is `refundEligibility`'s to say, with the playtime that our server counted.
 *
 * The button itself is M2.18's. Until that is merged this file does what the tracker says that it will
 * do: a row in `refunds` with the decision and `followOrder` in one transaction, then `syncPayment`,
 * which carries it to Stripe; and for the review path a request that waits with its item in the founder
 * queue. `ask`, `askForReview` and `followReviews` are then calls of `askForRefund`,
 * `confirmRefund`, `askForReview` and the job `refund-requests`, and nothing else here changes.
 */

/** An order as its buyer has it. */
export interface Bought {
  orderId: string;
  userId: string;
  game: string;
}

/** Activates the game on a computer, and plays for so long, as the game API writes it down. */
export async function play(
  world: World,
  { orderId, userId, game }: Bought,
  minutes: number,
): Promise<void> {
  const { worker: sql, time } = world;
  const began = time.now;
  const installId = randomUUID();
  const device = { game, installId, platform: 'windows', deviceName: 'PC' } as const;
  const codes = await sql.begin((tx) => startActivation(tx, device, began));
  const [waiting] = await sql<{ id: string }[]>`
    SELECT id FROM device_codes WHERE user_code = ${codes?.userCode ?? ''} AND status = 'pending'
  `;
  await approveActivation(sql, { activationId: waiting?.id ?? '', userId }, began);
  await sql.begin(async (tx) => {
    const poll = await pollActivation(
      tx,
      { deviceCode: codes?.deviceCode ?? '', installId },
      began,
    );
    if (poll.status !== 'approved') throw new Error(`an activation is ${poll.status}`);
    await giveFirstLicence(tx, poll.activation, 'simulated', began);
    await consumeActivation(tx, poll.activation.id);
  });
  if (minutes === 0) return;
  await time.wait((minutes + 2) * MINUTE);
  const [licence] = await sql<{ id: string }[]>`
    SELECT id FROM entitlements WHERE order_id = ${orderId}
  `;
  const from = new Date(Math.ceil(began.getTime() / MINUTE) * MINUTE);
  const to = new Date(from.getTime() + minutes * MINUTE);
  const session = { sessionId: randomUUID(), version: '1.0.0', platform: 'windows' } as const;
  const [told] = await sql.begin((tx) =>
    addOfflinePlay(
      tx,
      { entitlementId: licence?.id ?? '', installId },
      [{ ...session, startedAt: from, endedAt: to, played: [{ from, to }] }],
      time.now,
    ),
  );
  if (told?.minutesAdded !== minutes) throw new Error(`${minutes} minutes were not all counted`);
}

interface Asked {
  id: string;
  status: string;
  game: string;
  paidAt: Date;
  total: string;
  tax: string;
  licenceId: string;
  /** Since when a device has the game: there is no file here that anybody could have downloaded. */
  activatedAt: Date | null;
  paymentIntentId: string;
  warned: boolean;
}

/** The order, held for as long as the transaction takes. */
async function hold(tx: postgres.TransactionSql, orderId: string): Promise<Asked> {
  const [order] = await tx<Asked[]>`
    SELECT o.id, o.status, g.title AS game, o.paid_at AS "paidAt", o.total_cents AS total,
      o.tax_cents AS tax, e.id AS "licenceId", o.stripe_payment_intent_id AS "paymentIntentId",
      (SELECT min(first_seen) FROM devices WHERE entitlement_id = e.id) AS "activatedAt",
      o.fraud_warned_at IS NOT NULL AS warned
    FROM orders o JOIN games g ON g.id = o.game_id JOIN entitlements e ON e.order_id = o.id
    WHERE o.id = ${orderId} FOR NO KEY UPDATE OF o
  `;
  if (!order) throw new Error(`no order ${orderId}`);
  return order;
}

/** A row about all of a payment. Its buyer's game goes with the decision, not with the money. */
async function write(
  tx: postgres.TransactionSql,
  order: Asked,
  row: { path: 'self_serve' | 'review'; status: 'pending' | 'requested' },
  now: Date,
): Promise<string> {
  const [added] = await tx<{ id: string }[]>`
    INSERT INTO refunds ${tx({
      ...{ order_id: order.id, amount_cents: order.total, tax_cents: order.tax },
      ...{ ...row, created_at: now, updated_at: now },
    })} RETURNING id
  `;
  if (row.status === 'pending') await decided(tx, order.id, now);
  return added?.id ?? '';
}

async function decided(tx: postgres.TransactionSql, orderId: string, now: Date): Promise<void> {
  await followOrder(tx, orderId, now);
  // The ledger does not know yet.
  await tx`
    UPDATE orders SET unsettled_since = coalesce(unsettled_since, ${now}) WHERE id = ${orderId}
  `;
}

/**
 * "Request refund": what the rules answer, and the refund itself when they say yes. Null when the money
 * is not with us any more. `askedAt` is when the same request was made first, if it waited.
 */
export async function ask(
  world: World,
  { orderId }: Bought,
  askedAt: Date | null = null,
): Promise<RefundEligibility | null> {
  const { worker: sql, time } = world;
  const now = time.now;
  world.stir();
  const done = await sql.begin(async (tx) => {
    const order = await hold(tx, orderId);
    const facts = await refundOrder(tx, orderId, { askedAt, timeZone: null, now });
    if (!facts) return null;
    const downloadedAt = facts.downloadedAt ?? order.activatedAt;
    const says = refundEligibility({ ...facts, downloadedAt }, now);
    if (says.answer === 'refund') {
      await write(tx, order, { path: 'self_serve', status: 'pending' }, now);
    }
    return { says, paymentIntentId: order.paymentIntentId };
  });
  if (!done) return null;
  const { says, paymentIntentId } = done;
  if (says.answer === 'refund') await syncPayment(world.payments, { paymentIntentId }, 'request');
  return says;
}

/** What a buyer says is the matter, or what our rules send to a person. */
export type ReviewPath = 'not_working' | 'legal_rights' | 'no_playtime';

/** Puts a request before the founders (P36 part 1). */
export async function askForReview(
  world: World,
  { orderId, userId }: Bought,
  path: ReviewPath,
): Promise<void> {
  const now = world.time.now;
  await world.worker.begin(async (tx) => {
    const order = await hold(tx, orderId);
    if (order.status !== 'paid') return;
    const refundId = await write(tx, order, { path: 'review', status: 'requested' }, now);
    const [before] = await tx<{ refunds: number }[]>`
      SELECT count(*)::int AS refunds FROM refunds r JOIN orders o ON o.id = r.order_id
      WHERE o.buyer_user_id = ${userId} AND r.status IN ('pending', 'succeeded')
    `;
    await openQueueItem(tx, {
      kind: 'review_refund',
      subject: `refund:${refundId}`,
      evidence: {
        ...{ order_id: orderId, game: order.game, amount_cents: Number(order.total), path },
        ...{ paid_at: order.paidAt.toISOString(), flagged: order.warned },
        minutes_played: await playedMinutes(tx, order.licenceId),
        earlier_refunds: before?.refunds ?? 0,
        message: path === 'no_playtime' ? null : 'It closes itself in the second chapter.',
        attached: [],
      },
      now,
    });
  });
}

/** Does what was decided about the requests that waited: by a founder, or by the queue's own rule. */
export async function followReviews(world: World): Promise<void> {
  const { worker: sql, time } = world;
  const due = await sql<{ id: string; orderId: string; approved: boolean; byRule: boolean }[]>`
    SELECT r.id, r.order_id AS "orderId", q.resolution = 'approve' AS approved,
      q.status = 'defaulted' AS "byRule"
    FROM refunds r JOIN founder_queue_items q
      ON q.kind = 'review_refund' AND q.subject = 'refund:' || r.id::text
    WHERE r.status = 'requested' AND q.status <> 'open' ORDER BY r.created_at, r.id
  `;
  for (const { id, orderId, approved, byRule } of due) {
    const now = time.now;
    world.stir();
    const pays = await sql.begin(async (tx) => {
      const order = await hold(tx, orderId);
      // The bank has the money, or the buyer has it already.
      const stands = approved && order.status === 'paid';
      await tx`
        UPDATE refunds SET ${tx({
          status: stands ? 'pending' : approved ? 'canceled' : 'declined',
          path: byRule ? 'auto_approved' : 'review',
          updated_at: now,
        })} WHERE id = ${id} AND status = 'requested'
      `;
      if (stands) await decided(tx, orderId, now);
      return stands ? order.paymentIntentId : null;
    });
    if (pays) await syncPayment(world.payments, { paymentIntentId: pays }, 'request');
  }
}
