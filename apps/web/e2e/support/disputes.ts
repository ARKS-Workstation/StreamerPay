import { randomUUID } from 'node:crypto';

import { seedOrder, type OrderToSeed } from '@sp/db/fixtures';
import { disputeAnswer, disputeEvidence, type DisputeRecords, type DisputeStage } from '@sp/domain';
import type { Sql } from 'postgres';

import { withAdmin } from './db';

/** Payments that a buyer disputes at their bank, as the worker leaves them (plan 6.7). */

export interface DisputeToSeed {
  /** Stripe's ID of it. */
  stripeId?: string;
  /** Stripe's word for how it stands. */
  status: string;
  reason?: string;
  paidAt: Date;
  openedAt: Date;
  answerBy?: Date | null;
  /** Since when it stands as it does. */
  changedAt: Date;
  /** The game was activated and played. */
  used?: boolean;
  feeCents?: bigint;
  counterFeeCents?: bigint;
  /** What we answered at this point; null for nothing yet, or Stripe's word for why it did not take it. */
  answered?: { stage: DisputeStage; at: Date; refusal?: string } | null;
  order?: Omit<OrderToSeed, 'status' | 'at'>;
  /** The order's ID, for the pictures: it shows on the page. */
  orderId?: string;
}

const MINUTE = 60_000;

/** An order with a dispute about it; gives the dispute's own ID, which its page goes by. */
export async function disputed(sql: Sql, wanted: DisputeToSeed): Promise<string> {
  const { status, paidAt, openedAt, changedAt, answered = null, used = false } = wanted;
  const order = await seedOrder(sql, {
    ...{ taxCents: 270n, ...wanted.order, status: 'disputed', at: paidAt },
  });
  const orderId = wanted.orderId ?? order.orderId;
  if (wanted.orderId) {
    // Nobody can change an order's ID, so its keys look away for once.
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE orders SET id = ${orderId} WHERE id = ${order.orderId}`;
      for (const table of ['entitlements', 'disputes']) {
        await tx`UPDATE ${tx(table)} SET order_id = ${orderId} WHERE order_id = ${order.orderId}`;
      }
    });
  }
  const outcome = status === 'won' || status === 'lost' ? status : null;
  const [row] = await sql<{ id: string; total: string; game: string }[]>`
    UPDATE disputes d SET status = ${status}, outcome = ${outcome},
      stripe_dispute_id = ${wanted.stripeId ?? `du_${randomUUID().slice(0, 13)}`},
      reason = ${wanted.reason ?? 'fraudulent'}, created_at = ${openedAt}, updated_at = ${changedAt},
      answer_by = ${wanted.answerBy ?? null}, fee_cents = ${String(wanted.feeCents ?? 1500n)},
      counter_fee_cents = ${String(wanted.counterFeeCents ?? 0n)},
      taken_cents = CASE WHEN ${status} = 'won' OR ${status} LIKE 'warning%' THEN 0 ELSE amount_cents END
    FROM orders o JOIN games g ON g.id = o.game_id
    WHERE d.order_id = ${orderId} AND o.id = d.order_id
    RETURNING d.id, o.total_cents AS total, g.title AS game
  `;
  if (!row) throw new Error('the dispute was not made');
  if (answered) {
    const { stage, at, refusal = null } = answered;
    const decided = disputeAnswer({ stage, used, refunded: false, owed: false });
    if (!decided) throw new Error('nothing to answer');
    const { listPriceCents, discountCents, legal } = order.snapshot;
    const played = [35, 62].map((minutes, n) => ({
      ...{ minutes, version: '1.0.0', platform: 'windows' as const },
      at: new Date(paidAt.getTime() + (30 + n * 1500) * MINUTE),
    }));
    const records: DisputeRecords = {
      ...{ orderId, game: row.game, paidAt, listPriceCents, discountCents, taxCents: 270n },
      ...{ totalCents: BigInt(row.total), second: false, consentedAt: null },
      ...{ receiptAt: new Date(paidAt.getTime() + MINUTE), ipCountry: null, taxCountry: 'US' },
      agreed: {
        ...{ buyerTerms: legal.buyerTerms, refundPolicy: legal.refundPolicy },
        refundWindowDays: order.snapshot.refundWindowDays,
        refundMaxPlayMinutes: order.snapshot.refundMaxPlayMinutes,
      },
      downloads: [
        { at: new Date(paidAt.getTime() + 3 * MINUTE), version: '1.0.0', platform: 'windows' },
      ],
      activations: used
        ? [{ at: new Date(paidAt.getTime() + 28 * MINUTE), platform: 'windows' }]
        : [],
      ...{ sessions: used ? played : [], playedMinutes: used ? 97 : 0, refunds: [] },
    };
    const evidence = decided.answer === 'evidence' ? disputeEvidence(records) : null;
    await sql`
      INSERT INTO dispute_answers (dispute_id, stage, answer, why, evidence, decided_at, sent_at, refusal)
      VALUES (${row.id}, ${stage}, ${decided.answer}, ${decided.why},
        ${evidence && sql.json({ ...evidence })}, ${at}, ${refusal ? null : at}, ${refusal})
    `;
  }
  return row.id;
}

const march = (time: string) => new Date(`2025-03-${time}:00Z`);
/** The one of these that a page is about has an order ID that stays the same. */
const ORDER = '01958f2e-6c00-7000-8000-00000000000a';

/**
 * One dispute of every kind, on fixed days of a year that is over: whoever waits for a founder has time
 * until 2099. Made once for each server; returns the ones that have a picture of their own.
 */
export async function picturedDisputes(): Promise<{ bank: string; yours: string }> {
  return withAdmin(async (sql) => {
    const known = async (stripeId: string) => {
      const [row] = await sql<{ id: string }[]>`
        SELECT id FROM disputes WHERE stripe_dispute_id = ${stripeId}
      `;
      return row?.id;
    };
    const there = { bank: await known('du_picture_bank'), yours: await known('du_picture_yours') };
    if (there.bank && there.yours) return { bank: there.bank, yours: there.yours };
    const answerBy = new Date('2099-03-20T23:59:00Z');
    const bank = await disputed(sql, {
      ...{ stripeId: 'du_picture_bank', status: 'under_review', reason: 'unrecognized', answerBy },
      ...{ paidAt: march('04T20:00'), openedAt: march('18T09:12'), changedAt: march('18T09:14') },
      ...{ used: true, answered: { stage: 'dispute', at: march('18T09:14') }, orderId: ORDER },
      ...{ feeCents: 3000n, counterFeeCents: 1500n },
    });
    const yours = await disputed(sql, {
      ...{ stripeId: 'du_picture_yours', status: 'needs_response', answerBy },
      ...{ reason: 'product_unacceptable', orderId: ORDER.replace(/a$/, 'b') },
      ...{ paidAt: march('10T18:30'), openedAt: march('21T14:02'), changedAt: march('21T14:02') },
      ...{ used: true, answered: { stage: 'dispute', at: march('21T14:04'), refusal: 'refused' } },
    });
    await disputed(sql, {
      ...{ status: 'warning_under_review', reason: 'general', answerBy, feeCents: 0n },
      ...{ paidAt: march('12T11:00'), openedAt: march('24T07:40'), changedAt: march('24T07:44') },
      ...{ answered: { stage: 'inquiry', at: march('24T07:44') }, order: { game: 'cozy' } },
    });
    // Our answer goes out within minutes, so this one is as fresh as the picture.
    await disputed(sql, {
      ...{ status: 'needs_response', answerBy, answered: null, changedAt: new Date() },
      ...{ paidAt: march('20T21:15'), openedAt: march('27T16:20') },
    });
    for (const [n, one] of [
      { status: 'won', reason: 'fraudulent', used: true },
      { status: 'lost', reason: 'fraudulent', used: false },
      { status: 'lost', reason: 'product_not_received', used: true },
      { status: 'warning_closed', reason: 'unrecognized', used: false },
    ].entries()) {
      const opened = march(`0${n + 2}T10:00`);
      await disputed(sql, {
        ...{ ...one, paidAt: march('01T12:00'), openedAt: opened, changedAt: march(`1${n}T08:00`) },
        answered: { stage: one.status === 'warning_closed' ? 'inquiry' : 'dispute', at: opened },
      });
    }
    return { bank, yours };
  });
}
