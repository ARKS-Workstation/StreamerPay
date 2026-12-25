import { balances, decideQueueItem, runMoneyChecks, syncPayment } from '@sp/db';
import { seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { clearingJob } from './clearing';
import { sweepPayments } from './payments';
import { useShop, type Shop, type ShopOrder } from './test-shop';

/** The checks that run every night find nothing wrong in what a test leaves (M2.34). */
const allAddsUp = async ({ app, now }: Shop) => {
  expect(await runMoneyChecks(app, { run: 'all', clock: () => now })).toMatchObject({
    ...{ faults: 0, failed: [] },
  });
};

describe('a card network says that a card was probably stolen (plan 13, Refund Policy 13.3)', () => {
  const shop = useShop();
  afterEach(() => allAddsUp(shop));
  const refundsAtStripe = (chargeId: string) =>
    [...shop.standIn.refunds.values()].filter(({ charge }) => charge === chargeId);
  const warnedAt = async ({ orderId }: ShopOrder) => (await shop.row(orderId)).fraud_warned_at;
  /** Stripe's clock has no fractions. */
  const thisSecond = () => new Date(Math.floor(shop.now.getTime() / 1000) * 1000);

  /** An order that was paid and settled, and then left alone for some days. */
  const bought = async (days = 3, taxCents = 243) => {
    const order = await shop.order({ taxCents: BigInt(taxCents) });
    const charge = shop.standIn.pay(order.checkoutId, { taxCents });
    await shop.hearAll();
    shop.later(days);
    return { order, charge, paymentIntentId: String(charge.payment_intent) };
  };

  it('gives the whole payment back at once, before the bank asks for it with a fee', async () => {
    const { order, charge } = await bought();
    shop.standIn.warn(charge.id);
    expect(shop.news().map(({ type }) => type)).toEqual(['radar.early_fraud_warning.created']);
    const [warning] = shop.standIn.eventsOf('radar.early_fraud_warning.created').slice(-1);
    if (!warning) throw new Error('no event');
    expect(await shop.hear(warning)).toMatchObject({
      ...{ changes: ['warned', 'refunded'], refundWaits: null, moved: 'taken_back' },
    });

    const [refund, ...others] = refundsAtStripe(charge.id);
    expect(others).toEqual([]);
    // Stripe is not told that it was fraud: it would block the card and the email, and whoever paid
    // can simply buy the game again.
    expect(refund).toMatchObject({ amount: charge.amount, reason: null, status: 'succeeded' });
    expect(await shop.refunds(order.orderId)).toMatchObject([
      {
        ...{ path: 'automatic', reason: 'fraud_warning', status: 'succeeded' },
        ...{ amount: String(charge.amount), tax: '243', stripe_refund_id: refund?.id },
      },
    ]);
    expect(await warnedAt(order)).toEqual(thisSecond());
  });

  it('does it once, however often and however many hear of it at the same moment', async () => {
    const { order, charge } = await bought();
    shop.standIn.warn(charge.id);
    const news = shop.news();
    const three = [...news, ...news, ...news];
    const heard = await Promise.all(three.map((event) => shop.hear(event)));
    const changes = heard.flatMap((one) => (one?.result === 'synced' ? one.changes : []));
    expect(changes.sort()).toEqual(['refunded', 'warned']);
    await shop.hearAll();
    expect(refundsAtStripe(charge.id)).toHaveLength(1);
    expect(await shop.refunds(order.orderId)).toMatchObject([{ status: 'succeeded' }]);
  });

  it('gives back what is left when a part went back before', async () => {
    const { order, charge } = await bought(1, 300);
    // 2999 and 300 of tax. Somebody gave back 1000 of it in Stripe's dashboard.
    shop.standIn.refund(charge.id, { amount: 1000 });
    shop.standIn.warn(charge.id);
    await shop.hearAll();
    expect(await shop.refunds(order.orderId)).toMatchObject([
      { path: 'external', status: 'succeeded', amount: '1000', tax: '91' },
      { path: 'automatic', status: 'succeeded', amount: '2299', tax: '209' },
    ]);
    expect(charge).toMatchObject({ refunded: true, amount_refunded: 3299 });
  });

  it('leaves a payment alone that was refunded or that the bank has already', async () => {
    const refunded = await bought();
    shop.standIn.refund(refunded.charge.id);
    const disputed = await bought();
    shop.standIn.dispute(disputed.charge.id);
    await shop.hearAll();
    for (const { order, charge } of [refunded, disputed]) {
      const before = refundsAtStripe(charge.id).length;
      const warning = shop.standIn.warn(charge.id);
      expect(warning.actionable).toBe(false);
      await shop.hearAll();
      // Also when Stripe has not noticed yet that the money is gone.
      warning.actionable = true;
      await syncPayment(shop.deps, { chargeId: charge.id }, 'request');
      expect(refundsAtStripe(charge.id)).toHaveLength(before);
      expect((await shop.refunds(order.orderId)).map(({ path }) => path)).not.toContain(
        'automatic',
      );
      // It is on record all the same.
      expect(await warnedAt(order)).toEqual(thisSecond());
    }
  });

  it('answers a buyer who had asked for their money and still waits for it', async () => {
    const { order, charge } = await bought();
    await shop.app`
      INSERT INTO refunds (order_id, amount_cents, path, reason, created_at)
      VALUES (${order.orderId}, ${charge.amount}, 'review', 'not_working', ${shop.now})
    `;
    const [asked] = await shop.refunds(order.orderId);
    shop.standIn.warn(charge.id);
    await shop.hearAll();
    expect(await shop.refunds(order.orderId)).toMatchObject([
      { id: asked?.id, path: 'automatic', reason: 'fraud_warning', status: 'succeeded' },
    ]);
  });

  it('does not try for ever when the bank cannot accept it', async () => {
    const { order, charge } = await bought();
    const warning = shop.standIn.warn(charge.id);
    await shop.hearAll();
    const [refund] = refundsAtStripe(charge.id);
    shop.later(4);
    shop.standIn.failRefund(refund?.id ?? '');
    // The payment stands again, and so may the warning.
    warning.actionable = true;
    await shop.hearAll();
    expect(refundsAtStripe(charge.id)).toHaveLength(1);
    expect(await shop.refunds(order.orderId)).toMatchObject([{ status: 'failed' }]);
  });

  it('does so also when that is the first we hear of the payment', async () => {
    const order = await shop.order();
    const charge = shop.standIn.pay(order.checkoutId);
    shop.standIn.warn(charge.id);
    const heard = await shop.hearAll();
    expect(heard[0]).toMatchObject({ changes: ['paid', 'warned', 'refunded'] });
    expect(await shop.refunds(order.orderId)).toMatchObject([
      { reason: 'fraud_warning', status: 'succeeded', second_payment_id: null },
    ]);
    expect(await warnedAt(order)).toEqual(thisSecond());
  });

  it('leaves a payment alone that the bank had disputed and that we kept', async () => {
    const { order, charge } = await bought();
    const dispute = shop.standIn.dispute(charge.id);
    shop.standIn.winDispute(dispute.id);
    // Stripe says itself that there is nothing to do about this one.
    expect(shop.standIn.warn(charge.id).actionable).toBe(false);
    await shop.hearAll();
    expect(await shop.refunds(order.orderId)).toEqual([]);
    expect(charge.amount_refunded).toBe(0);
  });

  it('gives back a second payment of one order without a word about the first', async () => {
    const order = await shop.order();
    const second = await shop.page(order, 2);
    shop.standIn.pay(order.checkoutId);
    const charge = shop.standIn.pay(second);
    await shop.hearAll();
    shop.standIn.warn(charge.id);
    await shop.hearAll();
    const row = await shop.row(order.orderId);
    // Which of the two the order was paid with depends on whose news came first.
    expect(row.stripe_charge_id).not.toBe(charge.id);
    expect(await shop.refunds(order.orderId)).toMatchObject([
      { status: 'succeeded', second_payment_id: charge.payment_intent },
    ]);
    expect(refundsAtStripe(charge.id)).toHaveLength(1);
    expect(refundsAtStripe(String(row.stripe_charge_id))).toHaveLength(0);
    expect(row.fraud_warned_at).toBeNull();
  });

  describe('when Stripe does not take the refund', () => {
    const sweep = () => sweepPayments(shop.deps, shop.context);
    const openAlerts = async () => (await shop.alerter.open(['refunds_'])).map(({ key }) => key);

    it('tries again within minutes, and tells the founders after an hour', async () => {
      const { order, charge, paymentIntentId } = await bought();
      // A part went back before: 1000 of 3242, and with it 75 of the 243 of tax.
      shop.standIn.refund(charge.id, { amount: 1000 });
      await shop.hearAll();
      shop.standIn.warn(charge.id);
      shop.standIn.fail(500, /POST .*refunds$/, { times: 50 });
      // The warning itself is dealt with: a job that failed would only ask for the same again.
      expect(await shop.hearAll()).toMatchObject([
        { changes: ['warned'], refundWaits: expect.stringMatching(/^Stripe answered 500 /) },
      ]);
      expect(await shop.refunds(order.orderId)).toMatchObject([
        { path: 'external', amount: '1000', tax: '75' },
        { status: 'pending', amount: '2242', tax: '168', stripe_refund_id: null },
      ]);
      expect(await sweep()).toMatchObject({ refunded: 0, unsent: 0 });
      shop.later(0, 0.1);
      expect(await sweep()).toMatchObject({ refunded: 0, unsent: 1, failed: 0 });
      expect(await openAlerts()).toEqual([]);
      shop.later(0, 1);
      expect(await sweep()).toMatchObject({ unsent: 1 });
      expect(await openAlerts()).toEqual(['refunds_unsent']);
      expect(shop.alerts.at(-1)?.detail).toMatchObject({ payments: [paymentIntentId] });

      // Stripe says the same to the same request for a day, so the next try is another one.
      shop.standIn.recover();
      expect(await sweep()).toMatchObject({ refunded: 1, unsent: 0 });
      expect(await openAlerts()).toEqual([]);
      expect(await shop.refunds(order.orderId)).toMatchObject([
        { path: 'external' },
        { status: 'succeeded', amount: '2242', tax: '168' },
      ]);
      expect(await sweep()).toMatchObject({ refunded: 0, unsent: 0 });
      expect(refundsAtStripe(charge.id)).toHaveLength(2);
    });

    it('finds the refund there when only the answer was lost', async () => {
      const { order, charge, paymentIntentId } = await bought();
      shop.standIn.warn(charge.id);
      shop.standIn.loseAnswer(/POST .*refunds$/, 5);
      expect(await shop.hearAll()).toMatchObject([
        { refundWaits: expect.stringMatching(/^Stripe gave no answer/) },
      ]);
      expect(await shop.refunds(order.orderId)).toMatchObject([{ status: 'pending' }]);
      shop.standIn.recover();
      await syncPayment(shop.deps, { paymentIntentId }, 'request');
      expect(await shop.refunds(order.orderId)).toMatchObject([{ status: 'succeeded' }]);
      expect(refundsAtStripe(charge.id)).toHaveLength(1);
    });

    it('drops it when a founder was faster, or the bank', async () => {
      const [byHand, byBank] = [await bought(), await bought()];
      shop.standIn.warn(byHand.charge.id);
      shop.standIn.warn(byBank.charge.id);
      shop.standIn.fail(500, /POST .*refunds$/, { times: 50 });
      await shop.hearAll();
      shop.standIn.recover();
      shop.later(0, 0.1);
      shop.standIn.refund(byHand.charge.id);
      shop.standIn.dispute(byBank.charge.id);
      await shop.hearAll();
      expect(await shop.refunds(byHand.order.orderId)).toMatchObject([
        { path: 'automatic', status: 'canceled', stripe_refund_id: null },
        { path: 'external', status: 'succeeded' },
      ]);
      expect(await shop.refunds(byBank.order.orderId)).toMatchObject([
        { path: 'automatic', status: 'canceled' },
      ]);
      shop.later(0, 2);
      expect(await sweep()).toMatchObject({ refunded: 0, unsent: 0 });
      expect(await openAlerts()).toEqual([]);
    });
  });
});

describe('a payment that Radar calls risky (plan 13, P28, Creator Terms 27.2)', () => {
  const shop = useShop();
  afterEach(() => allAddsUp(shop));
  let made = 0;
  const alerts = async ({ creatorId }: SeededStreamer) =>
    (await shop.sql`SELECT FROM sale_events WHERE creator_id = ${creatorId}`).length;
  /** The hourly job. */
  const clear = () =>
    clearingJob(shop.app, () => shop.now).handler(
      {},
      {
        ...shop.context,
        ...{ jobId: 'job', retryCount: 0, signal: new AbortController().signal },
      },
    );
  const sale = async (riskLevel: 'elevated' | 'highest' | 'normal') => {
    const maya = await seedStreamer(shop.sql, `risky_${(made += 1)}`);
    const order = await shop.order({ code: maya.code });
    const charge = shop.standIn.pay(order.checkoutId, { riskLevel });
    await shop.hearAll();
    return { maya, order, charge, money: () => balances(shop.app, maya.creatorId, shop.now) };
  };

  it.each(['elevated', 'highest'] as const)(
    '%s: the buyer has the game at once, and the rest waits until the sale would clear',
    async (riskLevel) => {
      const { maya, order, money } = await sale(riskLevel);
      expect(await shop.row(order.orderId)).toMatchObject({
        ...{ status: 'paid', attribution: 'credited', radar_risk_level: riskLevel },
      });
      expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'active' }]);
      expect(await shop.mails(order.orderId)).toMatchObject([{ template_id: 'receipt' }]);
      // The commission is in the ledger, and nobody hears of the sale yet.
      expect(await money()).toMatchObject({ pendingCents: 762n, heldCents: 0n });
      expect(await alerts(maya)).toBe(0);

      shop.later(13, 23);
      await clear();
      expect(await alerts(maya)).toBe(0);
      shop.later(0, 1);
      expect(await money()).toMatchObject({
        ...{ pendingCents: 0n, heldCents: 762n, reservedCents: 0n },
        holds: [{ reason: 'radar_elevated', cents: 762n }],
      });
      await clear();
      // It clears in the same run, and has its boost.
      expect(await money()).toMatchObject({ heldCents: 0n, reservedCents: 1270n });
      expect(await alerts(maya)).toBe(1);
      await clear();
      expect(await alerts(maya)).toBe(1);
    },
  );

  it('normal: nothing waits', async () => {
    const { maya } = await sale('normal');
    expect(await alerts(maya)).toBe(1);
    expect(
      await shop.sql`SELECT FROM hold_events WHERE order_id IN (
      SELECT o.id FROM orders o JOIN creator_codes c ON c.id = o.creator_code_id
      WHERE c.creator_id = ${maya.creatorId})`,
    ).toHaveLength(0);
  });

  it('is never let go once a card network called the card stolen', async () => {
    const { maya, order, charge, money } = await sale('elevated');
    shop.later(14);
    shop.standIn.warn(charge.id);
    // Stripe is away, so the money is still here when the hour strikes.
    shop.standIn.fail(500, /POST .*refunds$/, { times: 5 });
    await shop.hearAll();
    await clear();
    expect(await money()).toMatchObject({ heldCents: 762n });
    shop.standIn.recover();
    await syncPayment(shop.deps, { checkoutId: order.checkoutId }, 'request');
    // And when the bank then cannot accept the refund.
    const [refund] = await shop.refunds(order.orderId);
    shop.standIn.failRefund(refund?.stripe_refund_id ?? '');
    await shop.hearAll();
    await clear();
    expect(await alerts(maya)).toBe(0);
  });

  it.each(['normal', 'elevated'] as const)(
    '%s: when the bank decides a dispute for us, that outweighs a warning beside it',
    async (riskLevel) => {
      const { charge, money } = await sale(riskLevel);
      const dispute = shop.standIn.dispute(charge.id);
      // The bank has the money by now, so there is nothing to give back.
      expect(shop.standIn.warn(charge.id).actionable).toBe(false);
      await shop.hearAll();
      shop.standIn.winDispute(dispute.id);
      await shop.hearAll();
      shop.later(15);
      await clear();
      // It clears like any other, with its boost.
      expect(await money()).toMatchObject({ heldCents: 0n, reservedCents: 1270n });
    },
  );

  describe('that was made with a stolen card, when the bank sends our refund back (8.6)', () => {
    let founderId = '';
    beforeAll(async () => {
      const [founder] = await shop.sql<{ id: string }[]>`
        WITH person AS (
          INSERT INTO users (email, email_normalized) VALUES ('ada@x.test', 'ada@x.test') RETURNING id
        )
        INSERT INTO founders (user_id) SELECT id FROM person RETURNING user_id AS id
      `;
      founderId = founder?.id ?? '';
    });
    /** Paid, warned about, refunded, and with us again; and its window is over. */
    const sentBack = async () => {
      const sold = await sale('normal');
      shop.later(1);
      shop.standIn.warn(sold.charge.id);
      await shop.hearAll();
      const [refund] = await shop.refunds(sold.order.orderId);
      shop.later(2);
      shop.standIn.failRefund(refund?.stripe_refund_id ?? '');
      await shop.hearAll();
      shop.later(15);
      await clear();
      const flags = async () =>
        shop.sql<{ id: string; status: string }[]>`
          SELECT id, status FROM founder_queue_items
          WHERE kind = 'fraud_flag' AND subject = ${`order:${sold.order.orderId}`}
        `;
      return { ...sold, flags };
    };
    /** Stripe tells us of it once more. */
    const hearAgain = async () => {
      const [last] = shop.standIn.eventsOf('refund.failed').slice(-1);
      if (!last) throw new Error('no event');
      await shop.hear(last);
    };
    const HELD = {
      ...{ heldCents: 762n, reservedCents: 0n, clearedCents: 0n },
      holds: [{ reason: 'fraud_review', cents: 762n }],
    };

    it('nobody is paid for it until a founder has looked, who hears of it once', async () => {
      const { money, flags } = await sentBack();
      expect(await money()).toMatchObject(HELD);
      const [flag] = await flags();
      await hearAgain();
      await clear();
      expect(await money()).toMatchObject(HELD);
      expect(await flags()).toEqual([{ id: flag?.id, status: 'open' }]);

      // They find that nothing was wrong. It clears then, and nothing holds it again.
      const decided = { founderId, decision: 'release', now: shop.now };
      await decideQueueItem(shop.app, flag?.id ?? '', decided);
      await clear();
      expect(await money()).toMatchObject({ heldCents: 0n, reservedCents: 1270n });
      await hearAgain();
      expect(await money()).toMatchObject({ heldCents: 0n });
    });

    it('is let go by itself once the money went back after all', async () => {
      const { charge, order, money } = await sentBack();
      shop.standIn.refund(charge.id);
      await shop.hearAll();
      expect(await money()).toMatchObject({ heldCents: 0n, reversedCents: 762n });
      const [last] = await shop.sql`
        SELECT action, actor FROM hold_events WHERE order_id = ${order.orderId}
        ORDER BY created_at DESC, id DESC LIMIT 1
      `;
      expect(last).toEqual({ action: 'release', actor: 'system:settlement' });
    });

    it('or once the bank decides a dispute about it for us', async () => {
      const { charge, money } = await sentBack();
      const dispute = shop.standIn.dispute(charge.id);
      await shop.hearAll();
      shop.standIn.winDispute(dispute.id);
      await shop.hearAll();
      await clear();
      expect(await money()).toMatchObject({ heldCents: 0n, reservedCents: 1270n });
    });
  });
});
