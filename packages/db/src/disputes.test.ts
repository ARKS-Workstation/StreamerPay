import type { BalanceTransactionFacts, DisputeFacts } from '@sp/domain';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { followDisputes } from './disputes';
import type { SeededOrder } from './fixtures';
import { recordSecondPayment } from './second-payments';
import { atOnce, payOut, recordReferralVoid } from './test-helpers';
import { EXAMPLES, useSales } from './test-sales';

const FEE = 1500n;

describe('a sale whose payment is disputed (plan 5.5, P4)', () => {
  const sales = useSales();

  const lineOf = async ({ orderId }: SeededOrder, line: string): Promise<string> => {
    const [row] = await sales.sql<{ id: string }[]>`
      SELECT id FROM ledger_entries WHERE order_id = ${orderId} AND line = ${line}
    `;
    return row?.id ?? '';
  };
  const lastGroup = async (order: SeededOrder) => (await sales.groups(order)).at(-1);
  const kinds = async (order: SeededOrder) => (await sales.groups(order)).map(({ kind }) => kind);
  const allGone = async (order: SeededOrder) =>
    (await sales.standing(order)).every((cents) => cents === 0);

  describe('AT-07 a dispute that the bank decides for us', () => {
    it.each(EXAMPLES)('gives everybody exactly what they had: $name', async (example) => {
      const { order, ...whose } = await sales.example(example);
      const before = [await sales.sums(order), await sales.standing(order)];

      const id = await sales.dispute(order);
      expect(await sales.settle(order)).toEqual({
        ...{ attributed: null, sale: null, moved: 'taken_back', held: null, settled: true },
      });
      expect(await lastGroup(order)).toEqual({
        ...{ key: `dispute:${id}:withdrawn`, kind: 'dispute_withdrawn' },
        lines: [
          ...example.takes(whose),
          ['unreturned_fee', 'company_cost', -159],
          ['dispute_fee', 'company_cost', -1500],
        ],
      });
      expect(await allGone(order)).toBe(true);
      // AT-15: whatever a dispute costs, it is no streamer's cost.
      const { company_cost: company, ...others } = await sales.sums(order);
      expect(company).toBe(-1659);
      expect(Object.values(others).every((cents) => cents === 0)).toBe(true);

      await sales.dispute(order, { id, status: 'won', taken: false });
      expect(await sales.settle(order)).toMatchObject({ moved: 'put_back', settled: true });
      expect(await lastGroup(order)).toEqual({
        ...{ key: `dispute:${id}:reinstated`, kind: 'dispute_reinstated' },
        lines: [
          ...example.takes(whose).map(([line, account, cents]) => [line, account, -cents]),
          ['unreturned_fee', 'company_cost', 159],
        ],
      });
      // The fee for the dispute itself stays with the company, unless Stripe gives it back.
      expect([await sales.sums(order), await sales.standing(order)]).toEqual([
        ...[{ ...(before[0] as object), company_cost: -1500 }, before[1]],
      ]);
    });

    it('returns to the company what it had borne for an inviter, and a fee that came back', async () => {
      const bo = await sales.streamer();
      const maya = await sales.streamer(bo);
      const order = await sales.sale({ code: maya.code });
      sales.later(20);
      await payOut(sales.sql, bo.creatorId, [await lineOf(order, 'referral')]);
      const id = await sales.dispute(order);
      await sales.settle(order);
      expect((await lastGroup(order))?.lines).toContainEqual([
        ...['referrer_absorbed', 'company_cost', -127],
      ]);
      expect((await sales.sums(order)).company_cost).toBe(-127 - 159 - 1500);

      await sales.dispute(order, { id, status: 'won', taken: false, returned: FEE });
      await sales.settle(order);
      expect((await lastGroup(order))?.lines).toEqual([
        ['reversal', maya.creatorId, 762],
        ['referrer_absorbed', 'company_cost', 127],
        ['reversal', await sales.publisher(order), 1651],
        ['unreturned_fee', 'company_cost', 159],
        ['dispute_fee_returned', 'company_cost', 1500],
      ]);
      expect(await sales.sums(order)).toMatchObject({ company_cost: 0, [bo.creatorId]: 127 });
    });

    it('waits for the money: the bank’s word alone puts nothing back', async () => {
      const order = await sales.sale();
      const id = await sales.dispute(order);
      await sales.settle(order);
      await sales.dispute(order, { id, status: 'won' });
      expect(await sales.settle(order)).toMatchObject({ moved: null });
      await sales.dispute(order, { id, status: 'won', taken: false });
      expect(await sales.settle(order)).toMatchObject({ moved: 'put_back' });
    });

    it('gives a voided inviter’s share to the platform, and an own purchase to the publisher', async () => {
      const bo = await sales.streamer();
      const maya = await sales.streamer(bo);
      const [voided, own] = [
        await sales.sale({ code: maya.code }),
        await sales.sale({ code: maya.code }),
      ];
      const ids = [await sales.dispute(voided), await sales.dispute(own)];
      for (const order of [voided, own]) await sales.settle(order);
      await recordReferralVoid(sales.sql, maya.creatorId);
      await sales.app`
        UPDATE orders SET attribution = 'self_purchase', attribution_reasons = '{card}'
        WHERE id = ${own.orderId}
      `;
      for (const [i, order] of [voided, own].entries()) {
        await sales.dispute(order, { id: ids[i] ?? '', status: 'won', taken: false });
        expect(await sales.settle(order)).toMatchObject({ moved: 'put_back' });
      }
      expect((await kinds(voided)).slice(-2)).toEqual(['dispute_reinstated', 'void']);
      expect((await kinds(own)).slice(-2)).toEqual(['dispute_reinstated', 'reattribution']);
      const publisher = await sales.publisher(own);
      expect(await sales.sums(voided)).toMatchObject({ [bo.creatorId]: 0, platform: 127 });
      expect(await sales.sums(own)).toMatchObject({
        ...{ [maya.creatorId]: 0, [bo.creatorId]: 0, platform: 127, [publisher]: 2413 },
      });
    });
  });

  it('that we lose posts nothing more', async () => {
    const { code } = await sales.streamer();
    const order = await sales.sale({ code });
    const id = await sales.dispute(order);
    await sales.settle(order);
    const posted = await sales.groups(order);
    await sales.dispute(order, { id, status: 'lost' });
    expect(await sales.settle(order)).toMatchObject({ moved: null, held: null });
    expect(await sales.groups(order)).toEqual(posted);
  });

  it('is posted once, whoever hears of it and however often', async () => {
    const { code } = await sales.streamer();
    const order = await sales.sale({ code });
    await sales.dispute(order);
    const settled = await atOnce(
      sales.sql,
      (tx) => tx`SELECT FROM orders WHERE id = ${order.orderId} FOR UPDATE`,
      [1, 2, 3, 4].map(() => () => sales.settle(order, 159n)),
    );
    expect(settled.map(({ moved }) => moved).filter(Boolean)).toEqual(['taken_back']);
    await sales.settle(order);
    expect(await kinds(order)).toEqual(['sale', 'dispute_withdrawn']);
  });

  it('can be opened again after we won: each round has its own names', async () => {
    const { code } = await sales.streamer();
    const order = await sales.sale({ code });
    const id = await sales.dispute(order);
    await sales.settle(order);
    await sales.dispute(order, { id, status: 'won', taken: false });
    await sales.settle(order);
    await sales.dispute(order, { id, status: 'under_review', fee: 2n * FEE });
    expect(await sales.settle(order)).toMatchObject({ moved: 'taken_back' });
    expect(await allGone(order)).toBe(true);
    await sales.dispute(order, { id, status: 'won', taken: false, fee: 2n * FEE });
    expect(await sales.settle(order)).toMatchObject({ moved: 'put_back' });
    expect((await sales.groups(order)).map(({ key }) => key)).toEqual([
      ...[`alloc:${order.orderId}`, `dispute:${id}:withdrawn`, `dispute:${id}:reinstated`],
      ...[`dispute:${id}:withdrawn:2`, `dispute:${id}:reinstated:2`],
    ]);
    // Two fees were taken, and none came back.
    expect((await sales.sums(order)).company_cost).toBe(-3000);
  });

  it('waits with its sale for the card fee, and all of it is posted in one go', async () => {
    const { code } = await sales.streamer();
    const order = await sales.paid({ code });
    const id = await sales.dispute(order);
    expect(await sales.settle(order)).toMatchObject({ sale: 'waits_for_fee', moved: null });
    expect(await sales.groups(order)).toEqual([]);
    expect(await sales.settle(order, 159n)).toMatchObject({ sale: 'posted', moved: 'taken_back' });
    expect((await sales.groups(order)).map(({ key }) => key)).toEqual([
      ...[`alloc:${order.orderId}`, `dispute:${id}:withdrawn`],
    ]);
  });

  it('costs the company its fees also when the sale had left nothing to share', async () => {
    const order = await sales.sale({ fee: 2999n });
    const id = await sales.dispute(order);
    await sales.settle(order);
    expect((await lastGroup(order))?.lines).toEqual([
      ['unreturned_fee', 'company_cost', -2999],
      ['dispute_fee', 'company_cost', -1500],
    ]);
    await sales.dispute(order, { id, status: 'won', taken: false });
    expect(await sales.settle(order)).toMatchObject({ moved: 'put_back' });
    expect(await sales.sums(order)).toEqual({ company_cost: -1500 });
  });

  describe('together with refunds', () => {
    it('costs only its fee when the buyer had their money already', async () => {
      const { code } = await sales.streamer();
      const order = await sales.sale({ code });
      await sales.refundAll(order);
      const id = await sales.dispute(order, { taken: false });
      expect(await sales.settle(order)).toMatchObject({ moved: null });
      expect(await lastGroup(order)).toEqual({
        ...{ key: `dispute:${id}:fee`, kind: 'cost' },
        lines: [['dispute_fee', 'company_cost', -1500]],
      });
      expect((await sales.sums(order)).company_cost).toBe(-1659);
      // Stripe takes one more for our answer to the bank, and later gives both back.
      await sales.dispute(order, { id, taken: false, fee: 2n * FEE });
      await sales.settle(order);
      await sales.dispute(order, {
        id,
        taken: false,
        fee: 2n * FEE,
        returned: 2n * FEE,
        status: 'won',
      });
      await sales.settle(order);
      await sales.settle(order);
      expect((await sales.groups(order)).slice(-3).map(({ key, lines }) => [key, lines])).toEqual([
        [`dispute:${id}:fee`, [['dispute_fee', 'company_cost', -1500]]],
        [`dispute:${id}:fee:2`, [['dispute_fee', 'company_cost', -1500]]],
        [`dispute:${id}:fee:3`, [['dispute_fee_returned', 'company_cost', 3000]]],
      ]);
      expect((await sales.sums(order)).company_cost).toBe(-159);
    });

    it('takes the place of a refund that failed because of it, and of nothing else', async () => {
      const { code } = await sales.streamer();
      const order = await sales.sale({ code });
      const refund = await sales.refund(order);
      await sales.settle(order);
      const id = await sales.dispute(order);
      await sales.sentBack(refund);
      // The buyer has the money by the one or the other, so the sale stays taken back.
      expect(await sales.settle(order)).toMatchObject({ moved: null });
      expect((await lastGroup(order))?.key).toBe(`dispute:${id}:fee`);
      await sales.dispute(order, { id, status: 'won', taken: false });
      expect(await sales.settle(order)).toMatchObject({ moved: 'put_back' });
      expect((await lastGroup(order))?.key).toBe(`refund:${refund.stripeId}:failed`);
      expect((await sales.sums(order)).company_cost).toBe(-1500);
    });

    it('takes the sale back once the two together are all of the money', async () => {
      const { code } = await sales.streamer();
      const order = await sales.sale({ code });
      await sales.refund(order, { cents: 1000n });
      expect(await sales.settle(order)).toMatchObject({ held: true });
      sales.later(1);
      const id = await sales.dispute(order, { cents: 1699n });
      expect(await sales.settle(order)).toMatchObject({ moved: 'taken_back', held: false });
      expect((await lastGroup(order))?.key).toBe(`dispute:${id}:withdrawn`);
      // Won, the refund is what is left: a part again.
      await sales.dispute(order, { id, cents: 1699n, status: 'won', taken: false });
      expect(await sales.settle(order)).toMatchObject({ moved: 'put_back', held: true });
    });
  });

  describe('for all of it, by a bank that reckons at another rate (P4)', () => {
    it.each([
      { cents: 2676n, why: 'some cents less' },
      { cents: 2731n, why: 'some cents more' },
      { cents: 2160n, why: 'a fifth less, and no more' },
    ])('takes the sale back like any other: $why', async ({ cents }) => {
      const maya = await sales.streamer(await sales.streamer());
      const order = await sales.sale({ code: maya.code });
      const id = await sales.dispute(order, { cents });
      expect(await sales.settle(order)).toMatchObject({ moved: 'taken_back', held: null });
      expect((await lastGroup(order))?.key).toBe(`dispute:${id}:withdrawn`);
      expect(await allGone(order)).toBe(true);
      expect((await sales.sums(order)).company_cost).toBe(-159 - 1500);
      const items = await sales.sql`
        SELECT 1 FROM founder_queue_items WHERE evidence ->> 'order_id' = ${order.orderId}
      `;
      expect(items).toHaveLength(0);

      await sales.dispute(order, { id, cents, status: 'won', taken: false });
      expect(await sales.settle(order)).toMatchObject({ moved: 'put_back', held: null });
      expect((await sales.sums(order))[maya.creatorId]).toBe(762);
    });

    it('also of what a refund has left', async () => {
      const { code } = await sales.streamer();
      const order = await sales.sale({ code });
      await sales.refund(order, { cents: 1000n });
      expect(await sales.settle(order)).toMatchObject({ held: true });
      await sales.dispute(order, { cents: 1690n });
      expect(await sales.settle(order)).toMatchObject({ moved: 'taken_back', held: false });
      expect(await allGone(order)).toBe(true);
    });
  });

  describe('for a part of it (P4)', () => {
    const holds = async ({ orderId }: SeededOrder) =>
      (
        await sales.sql<{ action: string; reason: string }[]>`
          SELECT action, reason FROM hold_events WHERE order_id = ${orderId} ORDER BY created_at, id
        `
      ).map(({ action, reason }) => `${action} ${reason}`);

    it('posts nothing, holds what everybody earns on the order, and brings it to the founders', async () => {
      const { code } = await sales.streamer();
      const order = await sales.sale({ code });
      const id = await sales.dispute(order, { cents: 1000n });
      expect(await sales.settle(order)).toMatchObject({ moved: null, held: true, settled: true });
      expect(await kinds(order)).toEqual(['sale']);
      expect(await holds(order)).toEqual(['place partial_dispute']);
      const items = await sales.sql`
        SELECT subject, evidence FROM founder_queue_items
        WHERE kind = 'partial_refund' AND evidence ->> 'order_id' = ${order.orderId}
      `;
      expect(items).toEqual([
        {
          subject: `stripe:${id}`,
          evidence: {
            ...{ order_id: order.orderId, cause: 'dispute', amount_cents: 1000, total_cents: 2699 },
          },
        },
      ]);
      // Lost, it stays so until somebody works out what a part does.
      await sales.dispute(order, { id, cents: 1000n, status: 'lost' });
      expect(await sales.settle(order)).toMatchObject({ moved: null, held: null });
      expect(await kinds(order)).toEqual(['sale']);
    });

    it('lets go when we win it, and what Stripe took for it is the company’s then', async () => {
      const { code } = await sales.streamer();
      const order = await sales.sale({ code });
      const id = await sales.dispute(order, { cents: 1000n });
      await sales.settle(order);
      await sales.dispute(order, { id, cents: 1000n, status: 'won', taken: false });
      expect(await sales.settle(order)).toMatchObject({ moved: null, held: false });
      expect(await holds(order)).toEqual(['place partial_dispute', 'release partial_dispute']);
      expect(await lastGroup(order)).toEqual({
        ...{ key: `dispute:${id}:fee`, kind: 'cost' },
        lines: [['dispute_fee', 'company_cost', -1500]],
      });
    });

    it('is held apart from a part that was refunded: each ends by itself', async () => {
      const { code } = await sales.streamer();
      const order = await sales.sale({ code });
      const refund = await sales.refund(order, { cents: 500n });
      await sales.settle(order);
      const id = await sales.dispute(order, { cents: 1000n });
      expect(await sales.settle(order)).toMatchObject({ held: true });
      await sales.sentBack(refund);
      // The other part is still gone.
      expect(await sales.settle(order)).toMatchObject({ held: true });
      await sales.dispute(order, { id, cents: 1000n, status: 'won', taken: false });
      expect(await sales.settle(order)).toMatchObject({ held: false });
      expect(await holds(order)).toEqual([
        ...['place partial_refund', 'place partial_dispute'],
        ...['release partial_refund', 'release partial_dispute'],
      ]);
    });
  });

  it('of a second payment costs its fee, and touches neither the sale nor its money', async () => {
    const { code } = await sales.streamer();
    const order = await sales.sale({ code });
    const paymentIntentId = 'pi_disputed_second';
    await sales.app.begin((tx) =>
      recordSecondPayment(tx, {
        ...{ orderId: order.orderId, paymentIntentId, chargeId: 'ch_disputed_second' },
        ...{ totalCents: 2699n, taxCents: 0n, paidAt: sales.now },
      }),
    );
    const id = await sales.dispute(order, { secondPaymentId: paymentIntentId });
    expect(await sales.settle(order)).toMatchObject({ moved: null, held: null, settled: false });
    expect(await lastGroup(order)).toEqual({
      ...{ key: `dispute:${id}:fee`, kind: 'cost' },
      lines: [['dispute_fee', 'company_cost', -1500]],
    });
    expect(await allGone(order)).toBe(false);
    // Also while a part of the sale's own money is out.
    await sales.refund(order, { cents: 1n });
    await sales.dispute(order, { id, secondPaymentId: paymentIntentId, returned: FEE });
    await sales.settle(order);
    expect((await lastGroup(order))?.lines).toEqual([
      ['dispute_fee_returned', 'company_cost', 1500],
    ]);
  });

  it('comes to the same whatever was refunded and disputed, lost, won and sent back', async () => {
    const maya = await sales.streamer(await sales.streamer());
    const step = fc.oneof(
      fc.record({ refund: fc.constantFrom(30, 60, 100) }),
      fc.record({ fails: fc.nat(3) }),
      fc.record({ dispute: fc.constantFrom(50, 100) }),
      fc.record({ wins: fc.nat(1), returned: fc.boolean() }),
      fc.record({ loses: fc.nat(1) }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 9 }), async (steps) => {
        const order = await sales.sale({ code: maya.code });
        const [sums, standing] = [await sales.sums(order), await sales.standing(order)];
        const refunds: { id: string; cents: bigint }[] = [];
        const disputes: { id: string; cents: bigint; open: boolean; returned: bigint }[] = [];
        for (const one of steps) {
          sales.later(1);
          const gone = [...refunds, ...disputes].reduce((sum, { cents }) => sum + cents, 0n);
          if ('refund' in one) {
            const cents = ((2699n - gone) * BigInt(one.refund)) / 100n;
            if (cents <= 0n) continue;
            refunds.push({ id: (await sales.refund(order, { cents })).id, cents });
          } else if ('fails' in one) {
            const [failed] = refunds.splice(one.fails, 1);
            if (failed) await sales.sentBack(failed);
          } else if ('dispute' in one) {
            // Of what is left, or of all of it, whatever went back before.
            const cents = one.dispute === 100 ? 2699n : (2699n - gone) / 2n;
            if (cents <= 0n || disputes.length > 1) continue;
            const id = await sales.dispute(order, { cents });
            disputes.push({ id, cents, open: true, returned: 0n });
          } else if ('wins' in one) {
            const dispute = disputes[one.wins];
            if (!dispute?.open) continue;
            const returned = one.returned ? FEE : 0n;
            const now = { status: 'won', taken: false, returned };
            await sales.dispute(order, { id: dispute.id, cents: dispute.cents, ...now });
            Object.assign(dispute, { cents: 0n, open: false, returned });
          } else {
            const dispute = disputes[one.loses];
            if (!dispute?.open) continue;
            await sales.dispute(order, { ...dispute, status: 'lost', returned: 0n });
            dispute.open = false;
          }
          await sales.settle(order);

          const total = (of: readonly { cents: bigint }[]) =>
            of.reduce((sum, { cents }) => sum + cents, 0n);
          const [left, taken] = [2699n - total(refunds), total(disputes)];
          const out = total([...refunds, ...disputes]);
          // From 80% on, what banks took of the rest is all of it (P4).
          const all = left <= 0n || (taken > 0n && taken * 100n >= left * 80n);
          expect(await allGone(order)).toBe(all);
          if (!all) expect(await sales.standing(order)).toEqual(standing);
          const now = await sales.sums(order);
          // The fees of the disputes wait while only a part of the money is out.
          if (out > 0n && !all) continue;
          const fees = disputes.reduce((sum, { returned }) => sum + FEE - returned, 0n);
          expect({ company_cost: 0, ...now }).toEqual({
            ...(all ? Object.fromEntries(Object.keys(sums).map((whose) => [whose, 0])) : sums),
            company_cost: Number(-fees) - (all ? 159 : 0),
          });
        }
      }),
      { numRuns: 60 },
    );
  }, 90_000);
});

describe('the disputes of a payment, as Stripe has them (6.7)', () => {
  const sales = useSales();
  const moved = (
    amount: bigint,
    fee: bigint,
    more: Partial<BalanceTransactionFacts> = {},
  ): BalanceTransactionFacts => ({
    ...{ id: 'txn_1', type: 'adjustment', reportingCategory: 'dispute', amount, fee },
    ...{ net: amount - fee, currency: 'usd', exchangeRate: null, fees: [], sourceId: 'du_1' },
    createdAt: sales.now,
    ...more,
  });
  const facts = (id: string, more: Partial<DisputeFacts> = {}): DisputeFacts => ({
    ...{ id, paymentIntentId: 'pi_1', chargeId: 'ch_1', amountCents: 2699n, currency: 'usd' },
    ...{ status: 'needs_response', reason: 'fraudulent', createdAt: sales.now },
    ...{ answerBy: new Date('2027-03-20T00:00:00Z'), transactions: [moved(-2699n, 1500n)] },
    ...more,
  });
  const follow = ({ orderId }: SeededOrder, ...disputes: DisputeFacts[]) =>
    sales.app.begin((tx) =>
      followDisputes(tx, { orderId, secondPaymentId: null }, disputes, sales.now),
    );
  const rows = ({ orderId }: SeededOrder) => sales.sql`
    SELECT stripe_dispute_id AS id, status, outcome, amount_cents::int AS amount,
      taken_cents::int AS taken, fee_cents::int AS fee, fee_returned_cents::int AS returned, reason,
      answer_by, created_at, updated_at
    FROM disputes WHERE order_id = ${orderId} ORDER BY stripe_dispute_id
  `;

  it('are kept with what the bank has and what Stripe took, and touched only when it changes', async () => {
    const order = await sales.sale();
    const openedAt = sales.now;
    const dispute = facts('du_kept');
    expect(await follow(order, dispute)).toBe(true);
    const row = {
      ...{ id: 'du_kept', status: 'needs_response', outcome: null, amount: 2699, taken: 2699 },
      ...{ fee: 1500, returned: 0, reason: 'fraudulent', answer_by: dispute.answerBy },
      ...{ created_at: openedAt, updated_at: openedAt },
    };
    expect(await rows(order)).toEqual([row]);
    const later = sales.later(9);
    expect(await follow(order, dispute)).toBe(false);
    expect(await rows(order)).toEqual([row]);
    const won = facts('du_kept', {
      ...{ status: 'won', answerBy: null, createdAt: openedAt },
      transactions: [moved(-2699n, 1500n), moved(2699n, -1500n)],
    });
    expect(await follow(order, won)).toBe(true);
    expect(await rows(order)).toEqual([
      {
        ...{ ...row, status: 'won', outcome: 'won', taken: 0, returned: 1500 },
        ...{ answer_by: null, updated_at: later },
      },
    ]);
  });

  it('have the bank take nothing while it only asks, and lose what it kept in the end', async () => {
    const order = await sales.sale();
    const inquiry = { status: 'warning_needs_response', transactions: [] };
    await follow(order, facts('du_a', inquiry));
    await follow(order, facts('du_b', { status: 'lost' }));
    // Dealt with before it became a dispute: with our money, or without.
    await follow(order, facts('du_c', { status: 'prevented' }));
    await follow(order, facts('du_d', { status: 'prevented', transactions: [] }));
    const seen = (await rows(order)).map(({ taken, fee, outcome }) => [taken, fee, outcome]);
    expect(seen).toEqual([
      [0, 0, null],
      [2699, 1500, 'lost'],
      [2699, 1500, 'lost'],
      [0, 0, null],
    ]);
  });

  it('are in our own currency, whatever the account settles in, and refused in any other', async () => {
    const order = await sales.sale();
    // 1500 and 2699 cents at 10.4312 are 15647 and 28154 öre.
    const out = moved(-28_154n, 15_647n, { currency: 'sek', exchangeRate: '10.4312' });
    await follow(order, facts('du_sek', { transactions: [out] }));
    expect(await rows(order)).toMatchObject([{ amount: 2699, taken: 2699, fee: 1500 }]);
    // The krona has moved since: less of it came back than went, and it is all of the money.
    const back = moved(26_990n, -15_000n, { currency: 'sek', exchangeRate: '10' });
    await follow(order, facts('du_sek', { status: 'won', transactions: [out, back] }));
    expect(await rows(order)).toMatchObject([{ taken: 0, returned: 1500, outcome: 'won' }]);
    await expect(follow(order, facts('du_eur', { currency: 'eur' }))).rejects.toThrow(
      'another currency',
    );
  });
});
