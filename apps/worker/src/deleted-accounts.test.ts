import { closeAccount, emptyDeletedAccounts } from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { describe, expect, it } from 'vitest';

import { closePagesOfDeleted, sweepPayments } from './payments';
import { useShop, type ShopOrder } from './test-shop';

/**
 * Somebody deletes their account with a payment page still open (Buyer Terms 21.2, M2.32): the page
 * closes, and a payment that comes in all the same gives no game and goes back by itself.
 */
describe('a checkout whose buyer has deleted their account', () => {
  const shop = useShop();
  const leave = ({ buyerUserId: userId }: ShopOrder) =>
    closeAccount(shop.app, { userId, scope: 'account', now: shop.now });
  const closePages = () => closePagesOfDeleted(shop.deps, shop.context);
  const page = (order: ShopOrder) => shop.standIn.sessions.get(order.checkoutId)?.status;
  const address = async ({ buyerUserId }: ShopOrder) => {
    await emptyDeletedAccounts(shop.app, { before: shop.now, limit: 100 });
    const [row] = await shop.sql`SELECT email FROM users WHERE id = ${buyerUserId}`;
    return row?.email as string | null;
  };

  it('has its page closed, and then nothing of the buyer is left', async () => {
    const order = await shop.order();
    const other = await shop.order();
    expect(await leave(order)).toBe('account');
    // Until Stripe says that nobody paid there, we may have to write to them.
    expect(await address(order)).toBe(order.email);
    expect(await closePages()).toEqual({ closed: 1, failed: 0 });
    expect([page(order), page(other)]).toEqual(['expired', 'open']);
    expect(await shop.row(order.orderId)).toMatchObject({ status: 'expired', paid_at: null });
    expect(await shop.row(other.orderId)).toMatchObject({ status: 'created' });
    expect(await address(order)).toBeNull();
    expect(await closePages()).toEqual({ closed: 0, failed: 0 });
  });

  it('gives no game for a payment that was made just before, and the money goes back', async () => {
    const maya = await seedStreamer(shop.sql, 'left_behind');
    const order = await shop.order({ code: maya.code });
    const charge = shop.standIn.pay(order.checkoutId);
    await leave(order);
    // The job finds the page paid, and so does the event, whichever comes first.
    expect(await closePages()).toEqual({ closed: 1, failed: 0 });
    expect(page(order)).toBe('complete');
    await shop.hearAll();

    expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'revoked' }]);
    expect(await shop.refunds(order.orderId)).toMatchObject([
      { path: 'automatic', reason: 'account_deleted', status: 'succeeded', amount: '2699' },
    ]);
    expect(shop.standIn.charges.get(charge.id)?.refunded).toBe(true);
    // Stripe is told no reason: it was no fraud, and nobody asked for it.
    const asked = shop.standIn.calls.filter(({ call }) => call === 'POST /v1/refunds');
    expect(asked).toHaveLength(1);
    expect(asked[0]?.params).not.toHaveProperty('reason');
    expect(await shop.row(order.orderId)).toMatchObject({ status: 'refunded' });
    // They hear of the refund, and of nothing else: there is no game to have a receipt for.
    expect((await shop.mails(order.orderId)).map((mail) => mail.template_id)).toEqual(['refund']);
    await shop.post();
    expect(shop.outbox.sent.at(-1)?.text.replace(/\s+/g, ' ')).toContain(
      'came after you had deleted your account, so we refunded it in full',
    );
    // The streamer's overlay hears of no sale, and nothing of one is left to them.
    const [alerts] = await shop.sql`
      SELECT count(*)::int AS n FROM sale_events WHERE creator_id = ${maya.creatorId}
    `;
    expect(alerts).toEqual({ n: 0 });
    const lines = await shop.ledger(order.orderId);
    const toMaya = lines.filter(([, , whose]) => whose === maya.creatorId);
    expect(toMaya.reduce((sum, [, , , cents]) => sum + cents, 0)).toBe(0);
    // It is over: another look changes nothing.
    await shop.hearAll();
    expect(await closePages()).toEqual({ closed: 0, failed: 0 });
    expect(await shop.refunds(order.orderId)).toHaveLength(1);
    // Their bank can still send the money back, and then we have to write to them (policy 23.1).
    expect(await address(order)).toBe(order.email);
    shop.later(26);
    expect(await address(order)).toBeNull();
  });

  it('leaves a sale alone whose buyer deletes their account after they had the game', async () => {
    const order = await shop.order();
    shop.standIn.pay(order.checkoutId);
    await shop.hearAll();
    await leave(order);
    expect(await closePages()).toEqual({ closed: 0, failed: 0 });
    // Nor does it take an event that is heard twice, or late, for a payment that came too late.
    const paid = shop.standIn.eventsOf('checkout.session.completed').at(-1);
    if (!paid) throw new Error('no event');
    await shop.hear({ ...paid, id: 'evt_heard_again' });
    expect(await shop.refunds(order.orderId)).toEqual([]);
    expect(await shop.row(order.orderId)).toMatchObject({ status: 'paid' });
    expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'revoked' }]);
  });

  it('is deleted first, or finds the game and ends it, when both happen at once', async () => {
    for (let i = 0; i < 4; i += 1) {
      const order = await shop.order();
      shop.standIn.pay(order.checkoutId);
      const event = shop.news().find(({ type }) => type === 'checkout.session.completed');
      if (!event) throw new Error('no event');
      await Promise.all([shop.hear(event), leave(order)]);
      expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'revoked' }]);
      // Either they had the game for a moment and left, or the money is on its way back.
      const refunds = await shop.refunds(order.orderId);
      const receipts = (await shop.mails(order.orderId)).filter(
        ({ template_id: template }) => template === 'receipt',
      );
      expect([refunds.length, receipts.length]).toEqual(refunds.length > 0 ? [1, 0] : [0, 1]);
    }
  });

  it('asks again while Stripe does not answer, and lets the others through', async () => {
    const [first, second] = [await shop.order(), await shop.order()];
    await leave(first);
    await leave(second);
    shop.standIn.fail(500, new RegExp(`${first.checkoutId}/expire`), { retry: false });
    expect(await closePages()).toEqual({ closed: 1, failed: 1 });
    expect([page(first), page(second)]).toEqual(['open', 'expired']);
    expect(await closePages()).toEqual({ closed: 1, failed: 0 });
    expect(page(first)).toBe('expired');
  });

  it('has nothing to close where Stripe does not know the page', async () => {
    const order = await shop.order();
    await leave(order);
    shop.standIn.sessions.delete(order.checkoutId);
    expect(await closePages()).toEqual({ closed: 0, failed: 0 });
    expect(await shop.row(order.orderId)).toMatchObject({ status: 'created' });
    // The sweep gives such an order up after a day.
    shop.later(1, 1);
    await sweepPayments(shop.deps, shop.context);
    expect(await shop.row(order.orderId)).toMatchObject({ status: 'expired' });
  });
});
