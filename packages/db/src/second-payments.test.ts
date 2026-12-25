import { describe, expect, it } from 'vitest';

import type { SeededOrder } from './fixtures';
import { unsettledPayments } from './payments';
import { recordSecondPayment } from './second-payments';
import { settleOrder } from './settlement';
import { atOnce, settledCharge } from './test-helpers';
import { useSales } from './test-sales';

describe('money for a game that was paid for already (plan 6.4, Refund Policy 13.1)', () => {
  const sales = useSales();

  let made = 0;
  /** Another payment of an order; the order is one that waits for the ledger then. */
  const again = async ({ orderId }: SeededOrder) => {
    const tag = `${orderId.slice(-8)}_${(made += 1)}`;
    const payment = {
      ...{ orderId, paymentIntentId: `pi_${tag}`, chargeId: `ch_${tag}` },
      ...{ totalCents: 2999n, taxCents: 0n, paidAt: sales.now },
    };
    const first = await sales.app.begin((tx) => recordSecondPayment(tx, payment));
    await sales.sql`UPDATE orders SET unsettled_since = ${sales.now} WHERE id = ${orderId}`;
    return { ...payment, first };
  };
  /** Settles the order of a payment with what Stripe says of that payment. */
  const settle = (order: SeededOrder, chargeId: string, fee: bigint | null) => {
    const charge = settledCharge({ ...order, chargeId }, fee ?? 0n);
    const told = fee === null ? { ...charge, transaction: null } : charge;
    return settleOrder({ sql: sales.app, clock: () => sales.now }, order.orderId, told);
  };
  const waits = async ({ orderId }: SeededOrder) =>
    (await unsettledPayments(sales.app, new Date(sales.now.getTime() + 1), 1000))
      .filter((one) => one.orderId === orderId)
      .map(({ paymentIntentId }) => paymentIntentId);

  it('is nobody’s sale, and what the card cost is the company’s', async () => {
    const { code } = await sales.streamer();
    const order = await sales.sale({ code });
    const sale = await sales.groups(order);
    const { paymentIntentId, chargeId, first } = await again(order);
    expect(first).toBe(true);
    // It is known now, and was put down once.
    expect(await waits(order)).toEqual([order.paymentIntentId, paymentIntentId]);

    expect(await settle(order, chargeId, null)).toEqual({
      ...{ attributed: null, sale: null, moved: null, held: null, settled: false },
    });
    expect(await settle(order, chargeId, 174n)).toEqual({
      ...{ attributed: null, sale: null, moved: null, held: null, settled: true },
    });
    expect(await sales.groups(order)).toEqual([
      ...sale,
      {
        ...{ key: `second_payment:${paymentIntentId}`, kind: 'cost' },
        lines: [['unreturned_fee', 'company_cost', -174]],
      },
    ]);
    expect(await waits(order)).toEqual([]);
  });

  it('costs its fee once, whoever settles the order and however often', async () => {
    const order = await sales.sale();
    const { chargeId } = await again(order);
    const settled = await atOnce(
      sales.sql,
      (tx) => tx`SELECT FROM orders WHERE id = ${order.orderId} FOR UPDATE`,
      [1, 2, 3, 4].map(() => () => settle(order, chargeId, 174n)),
    );
    expect(settled.every((one) => one.settled)).toBe(true);
    await settle(order, chargeId, 174n);
    expect((await sales.groups(order)).map(({ kind }) => kind)).toEqual(['sale', 'cost']);
    // It is put down once as well.
    const [payment] = await sales.sql<{ id: string; charge: string }[]>`
      SELECT payment_intent_id AS id, charge_id AS charge FROM second_payments
      WHERE order_id = ${order.orderId}
    `;
    const same = {
      ...{ orderId: order.orderId, paymentIntentId: payment?.id ?? '' },
      ...{ chargeId: payment?.charge ?? '', totalCents: 1n, taxCents: 0n, paidAt: sales.now },
    };
    expect(await sales.app.begin((tx) => recordSecondPayment(tx, same))).toBe(false);
  });

  it('keeps its order waiting until the fees of all of them are known, the order’s own too', async () => {
    const order = await sales.paid();
    const [one, two] = [await again(order), await again(order)];
    const outcomes = [
      await settle(order, one.chargeId, 100n),
      await settle(order, order.chargeId ?? '', 159n),
      await settle(order, two.chargeId, 120n),
    ];
    expect(outcomes.map(({ sale, settled }) => [sale, settled])).toEqual([
      ['waits_for_fee', false],
      ['posted', false],
      [null, true],
    ]);
    expect((await sales.sums(order)).company_cost).toBe(-220);
  });

  it('is not the money of the sale when it goes back, nor the other way round', async () => {
    const { code } = await sales.streamer();
    const order = await sales.sale({ code });
    const { paymentIntentId, chargeId } = await again(order);
    await settle(order, chargeId, 174n);
    await sales.sql`
      INSERT INTO refunds (order_id, second_payment_id, stripe_refund_id, amount_cents, path, status)
      VALUES (${order.orderId}, ${paymentIntentId}, 're_second', 2999, 'external', 'succeeded')
    `;
    expect(await sales.settle(order)).toMatchObject({ moved: null });
    expect((await sales.sums(order)).company_cost).toBe(-174);
    // The company has both card fees to bear once the sale is given back as well.
    expect(await sales.refundAll(order)).toMatchObject({ moved: 'taken_back' });
    expect((await sales.sums(order)).company_cost).toBe(-174 - 159);
  });

  it('of an order that never became a sale is settled all the same', async () => {
    const stands = await sales.sale();
    const order = await sales.paid({ status: 'expired', buyer: { userId: stands.buyerUserId } });
    const { chargeId, paymentIntentId } = await again(order);
    await sales.sql`
      UPDATE orders SET total_cents = 2999, tax_cents = 0, duplicate_of = ${stands.orderId},
        stripe_payment_intent_id = ${paymentIntentId}, stripe_charge_id = ${chargeId}
      WHERE id = ${order.orderId}
    `;
    expect(await waits(order)).toEqual([paymentIntentId]);
    expect(await settle(order, chargeId, 174n)).toEqual({
      ...{ attributed: null, sale: null, moved: null, held: null, settled: true },
    });
    expect((await sales.groups(order)).map(({ kind, lines }) => [kind, lines])).toEqual([
      ['cost', [['unreturned_fee', 'company_cost', -174]]],
    ]);
    expect(await waits(order)).toEqual([]);
  });

  it('is only ever added to by the application: no row of it can be changed but its fee', async () => {
    const order = await sales.sale();
    const { paymentIntentId } = await again(order);
    await expect(
      sales.app`UPDATE second_payments SET total_cents = 1 WHERE payment_intent_id = ${paymentIntentId}`,
    ).rejects.toThrow('permission denied');
    await expect(
      sales.app`DELETE FROM second_payments WHERE payment_intent_id = ${paymentIntentId}`,
    ).rejects.toThrow('permission denied');
  });
});
