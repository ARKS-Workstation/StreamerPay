import { balances, syncPayment } from '@sp/db';
import { seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import { beforeEach, describe, expect, it } from 'vitest';

import { sweepPayments } from './payments';
import { useShop, type ShopOrder } from './test-shop';

describe('the money of a sale goes back (plan 5.5, Refund Policy 9 and 11)', () => {
  const shop = useShop();
  let made = 0;
  const streamer = (invitedBy?: SeededStreamer) =>
    seedStreamer(shop.sql, `sold_${(made += 1)}`, invitedBy ? { invitedBy } : {});
  const standing = async (order: ShopOrder) => ({
    status: String((await shop.row(order.orderId)).status),
    licences: (await shop.licences(order.orderId)).map(({ status }) => status),
    mails: (await shop.mails(order.orderId)).map(({ template_id }) => template_id),
  });
  /** An order that was paid and settled, some days ago. */
  const bought = async (
    wanted: Parameters<typeof shop.order>[0] = {},
    { days = 3, taxCents = 0 }: { days?: number; taxCents?: number } = {},
  ) => {
    const order = await shop.order(wanted);
    const charge = shop.standIn.pay(order.checkoutId, { taxCents });
    await shop.hearAll();
    shop.later(days);
    return { order, charge };
  };
  /** The lines of an order's last posting. */
  const posted = async ({ orderId }: ShopOrder, kind: string) =>
    (await shop.ledger(orderId)).filter(([group]) => group === kind).map(([, ...line]) => line);
  const words = (text = '') => text.replace(/\n(?!\n)/g, ' ').replace(/ +/g, ' ');
  beforeEach(async () => {
    // What the test before left behind.
    await shop.hearAll();
    await shop.post();
    shop.outbox.clear();
  });

  it('AT-06 takes the sale back when a founder refunds all of it at Stripe, and the game with it', async () => {
    const bo = await streamer();
    const maya = await streamer(bo);
    const { order, charge } = await bought({ code: maya.code });
    const earned = async ({ creatorId }: SeededStreamer) => {
      const { pendingCents, clearedCents, heldCents } = await balances(
        shop.app,
        creatorId,
        shop.now,
      );
      return [pendingCents, clearedCents, heldCents];
    };
    expect(await earned(maya)).toEqual([762n, 0n, 0n]);
    expect(await standing(order)).toEqual({
      ...{ status: 'paid', licences: ['active'], mails: ['receipt'] },
    });

    const refund = shop.standIn.refund(charge.id);
    const outcomes = await shop.hearAll();
    expect(outcomes[0]).toMatchObject({ changes: ['refunded'], moved: 'taken_back' });
    expect(outcomes.slice(1).every((one) => one?.result === 'synced' && !one.moved)).toBe(true);
    expect(await posted(order, 'refund')).toEqual([
      ['reversal', maya.creatorId, -762],
      ['referral_reversal', bo.creatorId, -127],
      ['reversal', expect.any(String), -1651],
      ['unreturned_fee', 'company_cost', -159],
    ]);
    expect(
      await shop.sql`
        SELECT idempotency_key AS key FROM ledger_entry_groups
        WHERE order_id = ${order.orderId} AND kind = 'refund'
      `,
    ).toEqual([{ key: `refund:${refund.id}` }]);
    for (const one of [maya, bo]) expect(await earned(one)).toEqual([0n, 0n, 0n]);
    expect(await standing(order)).toEqual({
      ...{ status: 'refunded', licences: ['revoked'], mails: ['receipt', 'refund'] },
    });
  });

  it('confirms it to the buyer, once, with the amount and the order', async () => {
    shop.now = new Date('2027-03-04T09:12:41Z');
    const { order, charge } = await bought({}, { taxCents: 243 });
    await shop.post();
    shop.outbox.clear();
    shop.standIn.refund(charge.id);
    const news = shop.news();
    for (const event of [...news, ...news]) await shop.hear(event);
    expect(await shop.post()).toEqual([{ status: 'sent', providerId: expect.any(String) }]);
    const [refund] = await shop.refunds(order.orderId);
    const [mail, ...more] = shop.outbox.sent;
    expect(more).toEqual([]);
    expect(mail).toMatchObject({
      ...{ to: order.email, subject: 'Your refund for Horror game', headers: {} },
      idempotencyKey: `refund:${refund?.id ?? ''}`,
    });
    expect(mail?.text).toContain(
      [
        'Game            Horror game',
        'Paid            $32.42',
        'Refunded        $32.42',
        'Tax, included   $2.43',
      ].join('\n'),
    );
    expect(mail?.text).toContain('Refunded on Mar 7, 2027, 09:12 UTC');
    expect(mail?.text).toContain(`Order ID\n${order.orderId}\n`);
    expect(words(mail?.text)).toContain('We refunded your order for Horror game in full.');
    expect(words(mail?.text)).toContain('The game has left your library.');
  });

  it('says when they asked for it, which may be days before the money moves', async () => {
    shop.now = new Date('2027-03-04T09:12:41Z');
    const { order, charge } = await bought();
    await shop.post();
    shop.outbox.clear();
    // As the library's button writes it, and a founder approves it two days later.
    await shop.app`
      INSERT INTO refunds (order_id, amount_cents, path, reason, created_at)
      VALUES (${order.orderId}, ${charge.amount}, 'review', 'not_working', ${shop.now})
    `;
    shop.later(2);
    await shop.app`
      UPDATE refunds SET status = 'pending', updated_at = ${shop.now} WHERE order_id = ${order.orderId}
    `;
    await syncPayment(shop.deps, { chargeId: charge.id }, 'request');
    await shop.post();
    expect(shop.outbox.sent).toHaveLength(1);
    expect(shop.outbox.sent[0]?.text).toContain('You asked for it on Mar 7, 2027, 09:12 UTC');
    expect(await standing(order)).toMatchObject({ status: 'refunded', licences: ['revoked'] });
  });

  it('ends the licence when it is decided, and the sale when the bank has done it', async () => {
    const maya = await streamer();
    const { order, charge } = await bought({ code: maya.code });
    shop.standIn.refundsPend = true;
    const refund = shop.standIn.refund(charge.id);
    await shop.hearAll();
    expect(await standing(order)).toEqual({
      ...{ status: 'paid', licences: ['revoked'], mails: ['receipt'] },
    });
    expect(await posted(order, 'refund')).toEqual([]);
    shop.later(2);
    shop.standIn.refundsPend = false;
    shop.standIn.succeedRefund(refund.id);
    await shop.hearAll();
    expect(await standing(order)).toEqual({
      ...{ status: 'refunded', licences: ['revoked'], mails: ['receipt', 'refund'] },
    });
    expect(await posted(order, 'refund')).toHaveLength(4);
  });

  it('takes nothing back for a part of it, and all of it with the last part', async () => {
    const maya = await streamer();
    const { order, charge } = await bought({ code: maya.code }, { taxCents: 243 });
    await shop.post();
    shop.outbox.clear();
    shop.standIn.refund(charge.id, { amount: 1000 });
    await shop.hearAll();
    await shop.post();
    expect(await posted(order, 'refund')).toEqual([]);
    expect(await standing(order)).toMatchObject({ licences: ['active'] });
    const [first] = shop.outbox.sent;
    expect(words(first?.text)).toContain('We refunded $10.00 of the $29.42 that you paid');
    expect(words(first?.text)).toContain('You keep the game.');
    expect(first?.text).toContain('Tax, included   $0.83');

    shop.later(1);
    const rest = shop.standIn.refund(charge.id);
    await shop.hearAll();
    await shop.post();
    expect(await posted(order, 'refund')).toEqual([
      ['reversal', maya.creatorId, -758],
      ['reversal', 'platform', -126],
      ['reversal', expect.any(String), -1644],
      ['unreturned_fee', 'company_cost', -171],
    ]);
    expect(rest.amount).toBe(1942);
    expect(shop.outbox.sent).toHaveLength(2);
    expect(words(shop.outbox.sent[1]?.text)).toContain('We refunded $19.42 of the $29.42');
    expect(words(shop.outbox.sent[1]?.text)).toContain('The game has left your library.');
  });

  it('tells a buyer whose card looked stolen what happened, and what to do if it was theirs', async () => {
    const maya = await streamer();
    const { order, charge } = await bought({ code: maya.code });
    await shop.post();
    shop.outbox.clear();
    shop.standIn.warn(charge.id);
    await shop.hearAll();
    await shop.post();
    expect(await standing(order)).toEqual({
      ...{ status: 'refunded', licences: ['revoked'], mails: ['receipt', 'refund'] },
    });
    expect(await posted(order, 'refund')).toHaveLength(4);
    const [mail] = shop.outbox.sent;
    expect(words(mail?.text)).toContain('probably made with a stolen card, so we refunded it.');
    expect(words(mail?.text)).toContain('If it was your own payment, reply to this email.');
  });

  it('sends no receipt for what was given back before we heard of it', async () => {
    const maya = await streamer();
    const order = await shop.order({ code: maya.code });
    shop.standIn.refund(shop.standIn.pay(order.checkoutId).id);
    const [first, ...others] = await shop.hearAll();
    expect(first).toMatchObject({
      ...{ changes: ['paid', 'refunded'], sale: 'posted', moved: 'taken_back' },
    });
    expect(others.every((one) => one?.result === 'synced' && one.changes.length === 0)).toBe(true);
    expect(await standing(order)).toEqual({
      ...{ status: 'refunded', licences: ['revoked'], mails: ['refund'] },
    });
    // And their overlay shows no sale that is none.
    expect(
      await shop.sql`SELECT FROM sale_events WHERE creator_id = ${maya.creatorId}`,
    ).toHaveLength(0);
  });

  it('writes to nobody whose address is gone, and does the rest all the same', async () => {
    const { order, charge } = await bought();
    await shop.sql`
      UPDATE users SET email = NULL, email_normalized = NULL, deleted_at = now()
      WHERE id = ${order.buyerUserId}
    `;
    shop.standIn.refund(charge.id);
    await shop.hearAll();
    expect(await standing(order)).toEqual({
      ...{ status: 'refunded', licences: ['revoked'], mails: ['receipt'] },
    });
    expect(await posted(order, 'refund')).toHaveLength(3);
  });

  describe('when something breaks half way', () => {
    const sweep = () => sweepPayments(shop.deps, shop.context);

    it('is settled within minutes though whoever was at it died, and no event comes again', async () => {
      const maya = await streamer();
      const { order, charge } = await bought({ code: maya.code });
      shop.standIn.refund(charge.id);
      shop.news();
      // The buyer's side is done, and then the process is gone.
      await syncPayment(shop.deps, { chargeId: charge.id }, 'request');
      expect(await standing(order)).toMatchObject({ status: 'refunded', licences: ['revoked'] });
      expect(await posted(order, 'refund')).toEqual([]);
      expect(await sweep()).toMatchObject({ settled: 0, waiting: 0 });
      shop.later(0, 0.1);
      expect(await sweep()).toMatchObject({ settled: 1, waiting: 0, failed: 0 });
      expect(await posted(order, 'refund')).toHaveLength(4);
      shop.later(0, 1);
      expect(await sweep()).toMatchObject({ settled: 0 });
    });

    it('looks at every order whose money moved, and says how long the ledger has lacked something', async () => {
      const order = await shop.order();
      const charge = shop.standIn.pay(order.checkoutId, { settleLater: true });
      await shop.hearAll();
      // A part of it goes back a day later. That starts no new day for the card fee.
      shop.later(0, 23);
      shop.standIn.refund(charge.id, { amount: 1000 });
      await shop.hearAll();
      shop.later(0, 1.1);
      expect(await sweep()).toMatchObject({ settled: 0, waiting: 1 });
      expect((await shop.alerter.open(['sales_'])).map(({ key }) => key)).toEqual([
        'sales_unsettled',
      ]);
      expect(shop.alerts.at(-1)?.detail).toMatchObject({ orders: [order.orderId] });
      shop.standIn.settle(charge.id);
      expect(await sweep()).toMatchObject({ settled: 1, waiting: 0 });

      // And the job of this one dies between the refund and the ledger.
      shop.standIn.refund(charge.id, { amount: 500 });
      shop.news();
      await syncPayment(shop.deps, { chargeId: charge.id }, 'request');
      shop.later(0, 0.2);
      expect(await sweep()).toMatchObject({ settled: 1, waiting: 0 });
      expect(await sweep()).toMatchObject({ settled: 0, waiting: 0 });
    });

    it('sends no word of a refund whose money has come back before the email left', async () => {
      const { order, charge } = await bought();
      await shop.post();
      shop.outbox.clear();
      const refund = shop.standIn.refund(charge.id);
      await shop.hearAll();
      await shop.sql`
        UPDATE refunds SET status = 'failed' WHERE stripe_refund_id = ${refund.id}
      `;
      expect(await shop.post()).toMatchObject([
        { status: 'refused', detail: expect.stringMatching(/no refund that went out/) },
      ]);
      expect(shop.outbox.sent).toEqual([]);
      expect(await standing(order)).toMatchObject({ mails: ['receipt', 'refund'] });
    });

    it('gives the money back whatever the ledger says, and asks the ledger again', async () => {
      const maya = await streamer();
      const { order, charge } = await bought({ code: maya.code });
      shop.standIn.refund(charge.id);
      const [event] = shop.news();
      if (!event) throw new Error('no event');
      await shop.sql`ALTER TABLE ledger_entries ADD CONSTRAINT in_the_way CHECK (false) NOT VALID`;
      await expect(shop.hear(event)).rejects.toThrow('in_the_way');
      await shop.sql`ALTER TABLE ledger_entries DROP CONSTRAINT in_the_way`;
      expect(await standing(order)).toMatchObject({ status: 'refunded', licences: ['revoked'] });
      expect(await shop.hear(event)).toMatchObject({ changes: [], moved: 'taken_back' });
      expect(await posted(order, 'refund')).toHaveLength(4);
    });

    it('waits with the sale for a card fee that Stripe has not said, and posts both at once', async () => {
      const maya = await streamer();
      const order = await shop.order({ code: maya.code });
      const charge = shop.standIn.pay(order.checkoutId, { settleLater: true });
      await shop.hearAll();
      shop.standIn.refund(charge.id);
      const [heard] = await shop.hearAll();
      expect(heard).toMatchObject({ sale: 'waits_for_fee', moved: null, settled: false });
      expect(await standing(order)).toMatchObject({ status: 'refunded', licences: ['revoked'] });
      expect(await shop.ledger(order.orderId)).toEqual([]);
      shop.later(0, 1);
      expect(await sweep()).toMatchObject({ settled: 0, waiting: 1 });
      shop.standIn.settle(charge.id);
      expect(await sweep()).toMatchObject({ settled: 1, waiting: 0 });
      expect(await posted(order, 'sale')).toHaveLength(3);
      expect(await posted(order, 'refund')).toHaveLength(4);
    });
  });
});

describe('the money of a second payment goes back (plan 6.4, Refund Policy 13.1)', () => {
  const shop = useShop();
  const costs = async (orderId: string) =>
    (await shop.ledger(orderId)).filter(([kind]) => kind === 'cost').map(([, ...line]) => line);
  const words = (text = '') => text.replace(/\n(?!\n)/g, ' ').replace(/ +/g, ' ');

  it('and only that: the first one, its sale and the game stay', async () => {
    const maya = await seedStreamer(shop.sql, 'sold_once');
    const order = await shop.order({ code: maya.code });
    const second = await shop.page(order, 2);
    shop.standIn.pay(order.checkoutId);
    const again = shop.standIn.pay(second, { taxCents: 200 });
    const heard = await shop.hearAll();
    expect(heard).toMatchObject([
      { changes: ['paid'], sale: 'posted', settled: true },
      { changes: ['paid_twice'], sale: null, settled: true },
    ]);
    // What Stripe took for the second card is lost, whatever becomes of the money.
    expect(await costs(order.orderId)).toEqual([['unreturned_fee', 'company_cost', -169]]);
    await shop.post();
    shop.outbox.clear();

    shop.standIn.refund(again.id);
    await shop.hearAll();
    expect(await shop.row(order.orderId)).toMatchObject({ status: 'paid', n_cents: '2540' });
    expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'active' }]);
    expect(await costs(order.orderId)).toHaveLength(1);
    expect((await shop.ledger(order.orderId)).filter(([kind]) => kind === 'refund')).toEqual([]);
    await shop.post();
    const [mail, ...more] = shop.outbox.sent;
    expect(more).toEqual([]);
    expect(words(mail?.text)).toContain(
      'You had already paid for Horror game, so we refunded the later payment in full.',
    );
    expect(words(mail?.text)).toContain('You keep the game.');
    expect(mail?.text).toContain('Paid            $28.99\nRefunded        $28.99');
    expect(mail?.text).toContain('Tax, included   $2.00');
  });

  it('also when it came with another order, which never becomes a sale', async () => {
    const first = await shop.order();
    await shop.sql`UPDATE orders SET status = 'expired' WHERE id = ${first.orderId}`;
    const second = await shop.order({ buyer: { userId: first.buyerUserId } });
    shop.standIn.pay(second.checkoutId);
    await shop.hearAll();
    const charge = shop.standIn.pay(first.checkoutId, { settleLater: true });
    expect(await shop.hearAll()).toMatchObject([
      { orderId: first.orderId, changes: ['paid_twice'], settled: false },
    ]);
    expect(await costs(first.orderId)).toEqual([]);
    shop.standIn.settle(charge.id);
    shop.later(0, 0.2);
    // The sweep asks about each payment that the ledger lacks, whichever order it is of.
    expect(await sweepPayments(shop.deps, shop.context)).toMatchObject({ settled: 1, waiting: 0 });
    expect(await costs(first.orderId)).toEqual([['unreturned_fee', 'company_cost', -174]]);

    await shop.post();
    shop.outbox.clear();
    shop.standIn.refund(charge.id);
    await shop.hearAll();
    await shop.post();
    expect(await shop.row(first.orderId)).toMatchObject({ status: 'expired', paid_at: null });
    expect(shop.outbox.sent.map(({ subject }) => subject)).toEqual(['Your refund for Horror game']);
    expect(shop.outbox.sent[0]?.text).toContain(first.orderId);
    expect(await shop.licences(second.orderId)).toMatchObject([{ status: 'active' }]);
    expect(await shop.refunds(first.orderId)).toMatchObject([
      { status: 'succeeded', second_payment_id: charge.payment_intent },
    ]);
  });
});
