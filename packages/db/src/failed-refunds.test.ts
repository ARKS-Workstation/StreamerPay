import { generateKeyEntry, parseKeyring, type PaymentFacts } from '@sp/domain';
import { beforeAll, describe, expect, it } from 'vitest';

import type { SeededOrder } from './fixtures';
import { decideQueueItem, liveEvidence, openQueueItem } from './founder-queue';
import { followOrder } from './order-state';
import { unsettledPayments } from './payments';
import { followRefunds, refundByItself, saleMoney } from './refunds';
import { recordSecondPayment } from './second-payments';
import { useSales } from './test-sales';

describe('a refund that the bank sent back, for the founders (Refund Policy 9.6)', () => {
  const sales = useSales();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  let founderId = '';
  beforeAll(async () => {
    const [user] = await sales.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('ada@group.test', 'ada@group.test')
      RETURNING id
    `;
    founderId = user?.id ?? '';
    await sales.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });

  /** A refund of an order, or of its second payment, that failed; and its item in the queue. */
  const failed = async (
    order: SeededOrder,
    {
      cents = 2999n,
      secondPaymentId = null,
    }: { cents?: bigint; secondPaymentId?: string | null } = {},
  ) => {
    const refund = await sales.refund(order, { cents });
    if (secondPaymentId) {
      await sales.sql`
        UPDATE refunds SET second_payment_id = ${secondPaymentId} WHERE id = ${refund.id}
      `;
    }
    await sales.settle(order);
    await sales.sentBack(refund);
    await sales.settle(order);
    const { id: itemId } = await openQueueItem(sales.app, {
      kind: 'failed_refund',
      subject: `refund:${refund.id}`,
      evidence: {
        ...{ order_id: order.orderId, game: 'Horror game', cause: 'other', why: null },
        ...{ amount_cents: Number(cents), total_cents: 2999 },
        failed_at: sales.now.toISOString(),
      },
      now: sales.now,
    });
    return { ...refund, itemId };
  };
  const decide = (itemId: string, decision: string) =>
    decideQueueItem(sales.app, itemId, {
      ...{ founderId, decision, reason: 'By bank transfer on Friday', now: sales.now },
    });
  const stands = async ({ orderId }: SeededOrder) => {
    const [row] = await sales.sql<{ status: string; licence: string }[]>`
      SELECT o.status, e.status AS licence FROM orders o JOIN entitlements e ON e.order_id = o.id
      WHERE o.id = ${orderId}
    `;
    return [row?.status, row?.licence];
  };
  const waits = async ({ orderId }: SeededOrder) =>
    (await unsettledPayments(sales.app, new Date(sales.now.getTime() + 1), 1000)).some(
      (one) => one.orderId === orderId,
    );

  it('goes on record as paid back, and the sale and the game follow', async () => {
    const { code } = await sales.streamer();
    const order = await sales.sale({ code, taxCents: 300n });
    const { itemId, id } = await failed(order);
    sales.later(3);
    expect(await waits(order)).toBe(false);
    await decide(itemId, 'paid_back');
    expect(await stands(order)).toEqual(['refunded', 'revoked']);
    const [byHand] = await sales.sql<{ id: string }[]>`
      SELECT id, path, reason, status, amount_cents, stripe_refund_id, created_at FROM refunds
      WHERE order_id = ${order.orderId} AND id <> ${id}
    `;
    expect(byHand).toEqual({
      ...{ id: expect.any(String), path: 'external', reason: 'paid_another_way' },
      ...{
        status: 'succeeded',
        amount_cents: '2999',
        stripe_refund_id: null,
        created_at: sales.now,
      },
    });
    // The sweep finds it, and the ledger follows as from any refund.
    expect(await waits(order)).toBe(true);
    expect(await sales.settle(order)).toMatchObject({ moved: 'taken_back' });
    expect((await sales.groups(order)).at(-1)?.key).toBe(`refund:${byHand?.id ?? ''}`);
    expect((await sales.sums(order)).company_cost).toBe(-159);
    expect(await waits(order)).toBe(false);
  });

  it('is not given back a second time by a warning that comes after', async () => {
    const order = await sales.sale();
    const { itemId, stripeId, id } = await failed(order);
    await decide(itemId, 'paid_back');
    const facts: PaymentFacts = {
      checkout: {
        ...{ id: 'cs_1', orderId: order.orderId, status: 'complete', paymentStatus: 'paid' },
        ...{ currency: 'usd', totalCents: 2999n, taxCents: 0n, taxCountry: 'US', taxState: 'WA' },
        ...{ paymentIntentId: order.paymentIntentId, url: null, expiresAt: sales.now },
      },
      ...{ charge: null, failed: false, disputes: [], warnings: [] },
      refunds: [
        {
          ...{ id: stripeId, paymentIntentId: order.paymentIntentId, chargeId: order.chargeId },
          ...{ amountCents: 2999n, currency: 'usd', status: 'failed', refundId: id },
          ...{ failure: 'declined', createdAt: sales.now },
        },
      ],
    };
    const payment = { orderId: order.orderId, secondPaymentId: null };
    await sales.app.begin(async (tx) => {
      const left = await followRefunds(tx, payment, facts, sales.now);
      // What was paid by hand is named each time: its email goes out once, by its key.
      const arrived = [expect.any(String)];
      expect(left).toMatchObject({ leftCents: 0n, leftTaxCents: 0n, arrived, failed: [] });
      const decision = { reason: 'fraud_warning', left, now: sales.now } as const;
      expect(await refundByItself(tx, payment, decision)).toBe(false);
    });
  });

  it('is refused when the money has gone back since, and the item stays open', async () => {
    const order = await sales.sale();
    const { itemId } = await failed(order);
    await sales.refund(order, { status: 'pending' });
    await expect(decide(itemId, 'paid_back')).rejects.toThrow('has gone back since');
    const [item] = await sales.sql`SELECT status FROM founder_queue_items WHERE id = ${itemId}`;
    expect(item).toEqual({ status: 'open' });
    await decide(itemId, 'leave');
    expect((await sales.sql`SELECT 1 FROM refunds WHERE order_id = ${order.orderId}`).length).toBe(
      2,
    );
  });

  it('leaves the game and the sale alone when it was of a second payment, or of a part', async () => {
    const [twice, part] = [await sales.sale(), await sales.sale()];
    const paymentIntentId = 'pi_second_of_twice';
    await sales.app.begin((tx) =>
      recordSecondPayment(tx, {
        ...{ orderId: twice.orderId, paymentIntentId, chargeId: 'ch_second_of_twice' },
        ...{ totalCents: 2999n, taxCents: 0n, paidAt: sales.now },
      }),
    );
    await decide((await failed(twice, { secondPaymentId: paymentIntentId })).itemId, 'paid_back');
    expect(await stands(twice)).toEqual(['paid', 'active']);
    expect(await sales.settle(twice)).toMatchObject({ moved: null, held: null });
    const money = await sales.app.begin((tx) => saleMoney(tx, twice.orderId));
    expect(money.state).toBe('here');

    await decide((await failed(part, { cents: 1000n })).itemId, 'paid_back');
    expect(await stands(part)).toEqual(['partially_refunded', 'active']);
    expect(await sales.settle(part)).toMatchObject({ moved: null, held: true });
  });

  const opened = (refundId: string) =>
    liveEvidence(
      { sql: sales.app, sealing },
      { kind: 'failed_refund', subject: `refund:${refundId}` },
    );

  it('says whom to write to and whether they have the game, as a founder opens it', async () => {
    const order = await sales.sale({ buyer: { email: 'maya.buys@buyer.test' } });
    const { id } = await failed(order);
    const says = async () =>
      (await opened(id)).find(({ heading }) => heading === 'The buyer')?.rows;
    expect(await says()).toEqual([
      { label: 'Email', value: { text: 'maya.buys@buyer.test' } },
      { label: 'Asked how else to pay them', value: { text: 'No email went out' } },
      { label: 'Has the game', value: { text: 'Yes' } },
    ]);
    await sales.sql`
      INSERT INTO messages (kind, recipient, template_id, idempotency_key, order_id, sent_at)
      VALUES ('receipt', 'maya.buys@buyer.test', 'refund-failed', ${`refund_failed:${id}`},
              ${order.orderId}, ${sales.now})
    `;
    await sales.sql`
      UPDATE users SET email = NULL, email_normalized = NULL, deleted_at = now()
      WHERE id = ${order.buyerUserId}
    `;
    await sales.refund(order);
    await sales.app.begin((tx) => followOrder(tx, order.orderId, sales.now));
    expect(await says()).toEqual([
      { label: 'Email', value: { text: 'None: they deleted their account' } },
      { label: 'Asked how else to pay them', value: { at: sales.now.toISOString() } },
      { label: 'Has the game', value: { text: 'No' } },
    ]);
  });

  describe('and the money went to the buyer some other way since', () => {
    const since = async (refundId: string) => {
      const [first] = await opened(refundId);
      return first?.heading === 'Since then' ? first.text : null;
    };
    const paidByHand = async (orderId: string) =>
      (
        await sales.sql`
          SELECT 1 FROM refunds WHERE order_id = ${orderId} AND reason = 'paid_another_way'
        `
      ).length;

    it('by another refund: the item says so before anybody pays, and takes no record of it', async () => {
      const order = await sales.sale();
      const { id, itemId } = await failed(order);
      expect(await since(id)).toBeNull();
      const again = await sales.refund(order, { status: 'pending' });
      expect(await since(id)).toMatch(/^This money has gone back since.* Choose “Leave it”/);
      // That one failed too: it is the buyer's money still.
      await sales.sentBack(again);
      expect(await since(id)).toBeNull();
      await sales.refund(order);
      expect(await since(id)).toMatch(/^This money has gone back since/);
      await expect(decide(itemId, 'paid_back')).rejects.toThrow('This money has gone back since');
      expect(await paidByHand(order.orderId)).toBe(0);
    });

    it('by their bank, for a dispute: not before that is decided, and not once it is lost', async () => {
      const order = await sales.sale();
      const { id, itemId } = await failed(order);
      const dispute = await sales.dispute(order, { cents: 2976n });
      expect(await since(id)).toMatch(/^The buyer disputes this payment.* you can pay it then\.$/);
      await expect(decide(itemId, 'paid_back')).rejects.toThrow('their bank has the money for now');
      await sales.dispute(order, { id: dispute, cents: 2976n, status: 'lost' });
      expect(await since(id)).toMatch(/^The buyer has this money since: their bank gave it back/);
      await expect(decide(itemId, 'paid_back')).rejects.toThrow('The buyer has this money since');
      expect(await paidByHand(order.orderId)).toBe(0);

      // Won, the word comes before the money does.
      const other = await sales.sale();
      const won = await failed(other);
      const wonId = await sales.dispute(other, { status: 'won' });
      expect(await since(won.id)).toMatch(/^The buyer disputes this payment/);
      await sales.dispute(other, { id: wonId, status: 'won', taken: false });
      expect(await since(won.id)).toBeNull();
      await decide(won.itemId, 'paid_back');
      expect(await paidByHand(other.orderId)).toBe(1);
    });

    it('but a payment beside it does not count: each is paid back for itself', async () => {
      const order = await sales.sale();
      const paymentIntentId = 'pi_beside_it';
      await sales.app.begin((tx) =>
        recordSecondPayment(tx, {
          ...{ orderId: order.orderId, paymentIntentId, chargeId: 'ch_beside_it' },
          ...{ totalCents: 2999n, taxCents: 0n, paidAt: sales.now },
        }),
      );
      const { id, itemId } = await failed(order);
      await sales.dispute(order, { status: 'lost', secondPaymentId: paymentIntentId });
      expect(await since(id)).toBeNull();
      await decide(itemId, 'paid_back');
      expect(await stands(order)).toEqual(['refunded', 'revoked']);
    });
  });
});
