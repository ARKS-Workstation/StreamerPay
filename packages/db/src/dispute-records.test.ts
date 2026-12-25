import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { writtenAnswer } from './dispute-answers';
import { countDisputes, getDispute, listDisputes } from './dispute-list';
import { disputedOrder } from './dispute-records';
import type { OrderToSeed, SeededOrder } from './fixtures';
import { atOnce } from './test-helpers';
import { useSales } from './test-sales';

/** What we know of a disputed payment, and what the founders see of it, as the app's role. */
describe('disputed payments', () => {
  const sales = useSales();

  beforeAll(async () => {
    await sales.sql`
      INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
        min_supported, size_bytes, sha256, object_key, manifest, signature, key_id)
      SELECT id, 'windows', 'stable', '1.0.0', 1, false, '1.0.0', 1, ${'a'.repeat(64)},
        'builds/horror.zip', 'x', 'x', 'release-1'
      FROM games WHERE slug = 'horror'
    `;
  });

  const idOf = async (stripeId: string) => {
    const [row] = await sales.sql<{ id: string }[]>`
      SELECT id FROM disputes WHERE stripe_dispute_id = ${stripeId}
    `;
    return row?.id ?? '';
  };
  /** An order whose buyer has gone to their bank. */
  const disputed = async (
    wanted: OrderToSeed & { fee?: bigint } = {},
    dispute: Parameters<typeof sales.dispute>[1] = {},
  ) => {
    const order = await sales.sale(wanted);
    return { order, id: await idOf(await sales.dispute(order, dispute)) };
  };
  const hours = (after: number) => new Date(sales.now.getTime() + after * 3_600_000);
  const downloads = async ({ entitlementId }: SeededOrder, at: Date) => {
    await sales.sql`
      INSERT INTO downloads (entitlement_id, release_id, created_at)
      SELECT ${entitlementId}, id, ${at} FROM releases LIMIT 1
    `;
  };
  const activates = async ({ entitlementId, buyerUserId, gameId }: SeededOrder, at: Date) => {
    const install = randomUUID();
    await sales.sql`
      INSERT INTO devices (install_id, user_id, game_id, platform, entitlement_id, device_name,
        first_seen, last_seen)
      VALUES (${install}, ${buyerUserId}, ${gameId}, 'macos', ${entitlementId}, 'Robin’s Mac', ${at},
        ${at})
    `;
    return install;
  };
  const plays = async (order: SeededOrder, install: string, at: Date, minutes: number) => {
    const from = Math.floor(at.getTime() / 60_000);
    await sales.sql`
      INSERT INTO play_sessions (session_id, entitlement_id, install_id, version, platform,
        started_at, covered)
      VALUES (${randomUUID()}, ${order.entitlementId}, ${install}, '1.0.0', 'macos', ${at},
        ${minutes > 0 ? `{[${from},${from + minutes})}` : '{}'}::int4multirange)
    `;
  };

  it('the order’s own records, by the clock, and never who the buyer is', async () => {
    const maya = await sales.streamer();
    const consentedAt = hours(-1);
    const { order, id } = await disputed({
      ...{ code: maya.code, taxCents: 270n, withdrawal: { consentedAt, version: '1.0' } },
    });
    const install = await activates(order, hours(2));
    await sales.sql`UPDATE devices SET removed_at = ${hours(9)} WHERE install_id = ${install}`;
    await activates(order, hours(5));
    await downloads(order, hours(1));
    await plays(order, install, hours(3), 60);
    // Half of it at the same time on another computer, which counts once. And one that never began.
    await plays(order, install, hours(3.5), 60);
    await plays(order, install, hours(8), 0);
    await sales.sql`UPDATE entitlements SET earlier_minutes = 30 WHERE id = ${order.entitlementId}`;

    const found = await disputedOrder(sales.app, id);
    expect(found?.payment).toEqual({ stage: 'dispute', refunded: false, owed: false, used: true });
    expect(found?.records).toEqual({
      orderId: order.orderId,
      game: expect.any(String),
      paidAt: sales.now,
      ...{ listPriceCents: 2999n, discountCents: 300n, taxCents: 270n, totalCents: 2969n },
      ...{ second: false, receiptAt: null, consentedAt, ipCountry: null, taxCountry: null },
      agreed: {
        buyerTerms: order.snapshot.legal.buyerTerms,
        refundPolicy: order.snapshot.legal.refundPolicy,
        ...{ refundWindowDays: 14, refundMaxPlayMinutes: 120 },
      },
      downloads: [{ at: hours(1), version: '1.0.0', platform: 'windows' }],
      activations: [
        { at: hours(2), platform: 'macos' },
        { at: hours(5), platform: 'macos' },
      ],
      sessions: [hours(3), hours(3.5)].map((at) => {
        return { at, minutes: 60, version: '1.0.0', platform: 'macos' };
      }),
      playedMinutes: 120,
      refunds: [],
    });
    const [buyer] = await sales.sql<{ email: string }[]>`
      SELECT email FROM users WHERE id = ${order.buyerUserId}
    `;
    const all = JSON.stringify(found, (_, value: unknown) =>
      typeof value === 'bigint' ? String(value) : value,
    );
    expect(all).not.toContain(buyer?.email);
    expect(all).not.toContain('Robin');
  });

  it('a download alone does not say that anybody used it', async () => {
    const { order, id } = await disputed();
    await downloads(order, hours(1));
    expect((await disputedOrder(sales.app, id))?.payment.used).toBe(false);
    await plays(order, randomUUID(), hours(2), 1);
    expect((await disputedOrder(sales.app, id))?.payment.used).toBe(true);
  });

  it('what went back: all of it, a part, or not there yet', async () => {
    const { order, id } = await disputed();
    const payment = async () => (await disputedOrder(sales.app, id))?.payment;
    await sales.refund(order, { cents: 1000n });
    expect(await payment()).toMatchObject({ refunded: false, owed: false });
    const rest = await sales.refund(order, { cents: 1999n, status: 'pending' });
    expect(await payment()).toMatchObject({ refunded: false, owed: true });
    await sales.sentBack(rest);
    expect(await payment()).toMatchObject({ refunded: false, owed: true });
    // Somebody at Stripe took it back in time: that was not for the buyer to have.
    await sales.sentBack(rest, 'canceled');
    expect(await payment()).toMatchObject({ refunded: false, owed: false });
    await sales.refund(order, { cents: 1999n });
    expect(await payment()).toMatchObject({ refunded: true });
    expect((await disputedOrder(sales.app, id))?.records.refunds).toHaveLength(2);
    // One that a buyer only asked for says nothing yet.
    const { order: another, id: other } = await disputed();
    await sales.refund(another, { status: 'requested' });
    expect((await disputedOrder(sales.app, other))?.payment.owed).toBe(false);
  });

  it('each payment of an order for itself: what went back of another one says nothing', async () => {
    const { order, id } = await disputed();
    const second = `pi_${randomUUID().slice(0, 13)}`;
    await sales.sql`
      INSERT INTO second_payments (payment_intent_id, order_id, charge_id, total_cents, tax_cents,
        paid_at)
      VALUES (${second}, ${order.orderId}, ${second.replace('pi', 'ch')}, 2999, 0, ${hours(1)})
    `;
    const { id: refundId } = await sales.refund(order);
    await sales.sql`UPDATE refunds SET second_payment_id = ${second} WHERE id = ${refundId}`;
    expect((await disputedOrder(sales.app, id))?.payment).toMatchObject({
      refunded: false,
      owed: false,
    });
    await sales.sentBack({ id: refundId });
    expect((await disputedOrder(sales.app, id))?.payment).toMatchObject({
      refunded: false,
      owed: false,
    });

    // And the other way round: of the second payment, which is the buyer's whatever they played.
    const stripeId = await sales.dispute(order, { secondPaymentId: second });
    const found = await disputedOrder(sales.app, await idOf(stripeId));
    expect(found?.payment).toMatchObject({ refunded: false, owed: true });
    expect(found?.records).toMatchObject({ second: true, paidAt: hours(1), refunds: [] });
  });

  it('nothing once the bank does not wait any more', async () => {
    const { id } = await disputed({}, { status: 'under_review' });
    expect(await disputedOrder(sales.app, id)).toBeNull();
  });

  describe('for the founders', () => {
    it('the open ones first whose answer is due first, and the decided ones the latest first', async () => {
      await sales.sql`DELETE FROM disputes`;
      const due = async (id: string, days: number) =>
        sales.sql`UPDATE disputes SET answer_by = ${hours(days * 24)} WHERE id = ${id}`;
      const [later, sooner, waits, won, lost, asked] = [
        await disputed(),
        await disputed(),
        await disputed({}, { status: 'under_review' }),
        await disputed({}, { status: 'won', taken: false }),
        await disputed({}, { status: 'lost' }),
        await disputed({}, { status: 'warning_closed', taken: false }),
      ];
      await due(later.id, 6);
      await due(sooner.id, 2);
      await due(waits.id, 1);
      for (const [n, { id }] of [won, asked, lost].entries()) {
        await sales.sql`UPDATE disputes SET updated_at = ${hours(n)} WHERE id = ${id}`;
      }
      const ids = async (...of: Parameters<typeof listDisputes>) =>
        (await listDisputes(...of)).map(({ id }) => id);
      expect(await ids(sales.app, { view: 'open', limit: 10 })).toEqual([
        ...[sooner.id, later.id, waits.id],
      ]);
      expect(await ids(sales.app, { view: 'decided', limit: 2 })).toEqual([lost.id, asked.id]);
      expect(await ids(sales.app, { view: 'decided', before: asked.id, limit: 2 })).toEqual([
        won.id,
      ]);
      expect(await countDisputes(sales.app)).toEqual({ open: 3, decided: 3 });
    });

    it('what we answered each time, what it cost, and the evidence on its own page', async () => {
      const { order, id } = await disputed({}, { fee: 3500n, returned: 1500n });
      await sales.sql`UPDATE disputes SET counter_fee_cents = 1500, reason = 'fraudulent' WHERE id = ${id}`;
      const evidence = {
        ...{ productDescription: 'A game', serviceDate: 'March 4, 2027', accessActivityLog: 'Log' },
        ...{ refundPolicyDisclosure: 'Policy', uncategorizedText: 'Receipt' },
      };
      await sales.app`
        INSERT INTO dispute_answers (dispute_id, stage, answer, why, evidence, decided_at, sent_at)
        VALUES (${id}, 'inquiry', 'evidence', 'asked', ${sales.app.json(evidence)}, ${hours(1)}, ${hours(1)}),
          (${id}, 'dispute', 'accept', 'unused', NULL, ${hours(30)}, NULL)
      `;
      const found = await getDispute(sales.app, id);
      expect(found).toMatchObject({
        ...{ id, orderId: order.orderId, second: false, status: 'needs_response' },
        ...{ amountCents: 2999n, totalCents: 2999n, takenCents: 2999n, reason: 'fraudulent' },
        ...{ feeCents: 3500n, counterFeeCents: 1500n, feeReturnedCents: 1500n },
        answer: { stage: 'dispute', answer: 'accept', why: 'unused', sentAt: null, refusal: null },
        answers: [
          { stage: 'dispute', evidence: null },
          { stage: 'inquiry', evidence, sentAt: hours(1) },
        ],
      });
      const [listed] = (await listDisputes(sales.app, { view: 'open', limit: 50 })).filter(
        (one) => one.id === id,
      );
      expect(listed?.answer).toEqual(found?.answer);
      expect(listed).not.toHaveProperty('answers');
      expect(await getDispute(sales.app, randomUUID())).toBeNull();
      expect(await getDispute(sales.app, 'nonsense')).toBeNull();
    });
  });

  it('is written down once, whoever comes to it at the same moment', async () => {
    const { order, id } = await disputed();
    await activates(order, hours(1));
    const written = await atOnce(
      sales.sql,
      (tx) => tx`LOCK TABLE dispute_answers IN SHARE MODE`,
      [1, 2, 3].map(() => () => sales.app.begin((tx) => writtenAnswer(tx, id, sales.now))),
    );
    for (const one of written) expect(one).toEqual(written[0]);
    expect(written[0]).toMatchObject({ stage: 'dispute', answer: 'evidence', why: 'used' });
    const [audits] = await sales.sql`
      SELECT count(*)::int AS rows FROM audit_log WHERE entity = ${`dispute:${id}`}
    `;
    expect(audits?.rows).toBe(1);
  });

  it('an answer stands as it was written: the application can only say that it went', async () => {
    const { id } = await disputed();
    await sales.app`
      INSERT INTO dispute_answers (dispute_id, stage, answer, why, decided_at)
      VALUES (${id}, 'dispute', 'accept', 'unused', ${sales.now})
    `;
    for (const change of [
      sales.app`UPDATE dispute_answers SET answer = 'evidence', evidence = '{}' WHERE dispute_id = ${id}`,
      sales.app`DELETE FROM dispute_answers WHERE dispute_id = ${id}`,
    ]) {
      await expect(change).rejects.toThrow(/permission denied/);
    }
    // Nobody lets a buyer keep money that the bank has not taken, nor claims proof there is none of.
    for (const [stage, answer] of [
      ['inquiry', 'accept'],
      ['inquiry', 'evidence'],
    ] as const) {
      await expect(
        sales.app`
          INSERT INTO dispute_answers (dispute_id, stage, answer, why, decided_at)
          VALUES (${id}, ${stage}, ${answer}, 'asked', ${sales.now})
        `,
      ).rejects.toThrow(/dispute_answers/);
    }
  });
});
