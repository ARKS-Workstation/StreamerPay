import { balances, syncPayment } from '@sp/db';
import { seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import { beforeEach, describe, expect, it } from 'vitest';

import { sweepPayments } from './payments';
import { useShop, type ShopOrder } from './test-shop';

describe('a buyer disputes a payment at their bank (plan 5.5, Refund Policy 14)', () => {
  const shop = useShop();
  let made = 0;
  const streamer = (invitedBy?: SeededStreamer) =>
    seedStreamer(shop.sql, `disputed_${(made += 1)}`, invitedBy ? { invitedBy } : {});
  const standing = async (order: ShopOrder) => [
    String((await shop.row(order.orderId)).status),
    ...(await shop.licences(order.orderId)).map(({ status }) => status),
  ];
  const bought = async (wanted: Parameters<typeof shop.order>[0] = {}) => {
    const order = await shop.order(wanted);
    const charge = shop.standIn.pay(order.checkoutId);
    await shop.hearAll();
    shop.later(20);
    return { order, charge };
  };
  /** The lines of one kind of posting of an order. */
  const posted = async ({ orderId }: ShopOrder, kind: string) =>
    (await shop.ledger(orderId)).filter(([group]) => group === kind).map(([, ...line]) => line);
  const changes = async () =>
    (await shop.hearAll()).flatMap((one) => (one?.result === 'synced' ? one.changes : []));
  beforeEach(() => shop.hearAll());

  it('AT-07 takes the sale back with what Stripe took, and gives back every line when we win', async () => {
    const bo = await streamer();
    const maya = await streamer(bo);
    const { order, charge } = await bought({ code: maya.code });
    const dispute = shop.standIn.dispute(charge.id, { feeCents: 2000 });
    expect(await changes()).toEqual(['disputed']);
    expect(await standing(order)).toEqual(['disputed', 'suspended']);
    const taken = await posted(order, 'dispute_withdrawn');
    expect(taken).toEqual([
      ['reversal', maya.creatorId, -762],
      ['referral_reversal', bo.creatorId, -127],
      ['reversal', expect.any(String), -1651],
      ['unreturned_fee', 'company_cost', -159],
      // What the balance transaction says, whatever the usual fee is.
      ['dispute_fee', 'company_cost', -2000],
    ]);
    /** All that a streamer has of it, whatever it waits for. */
    const has = async ({ creatorId }: SeededStreamer) => {
      const all = await balances(shop.app, creatorId, shop.now);
      return all.reservedCents + all.clearedCents + all.pendingCents + all.heldCents;
    };
    expect([await has(maya), await has(bo)]).toEqual([0n, 0n]);

    shop.later(40);
    shop.standIn.winDispute(dispute.id, { feeCents: 2000 });
    expect(await changes()).toEqual(['restored']);
    expect(await standing(order)).toEqual(['paid', 'active']);
    expect(await posted(order, 'dispute_reinstated')).toEqual([
      ...taken.slice(0, -1).map(([line, whose, cents]) => [line, whose, -cents]),
      ['dispute_fee_returned', 'company_cost', 2000],
    ]);
    expect([await has(maya), await has(bo)]).toEqual([762n, 127n]);
    // The buyer has their receipt, and hears nothing from us about what they asked their bank.
    expect((await shop.mails(order.orderId)).map(({ template_id }) => template_id)).toEqual([
      'receipt',
    ]);
  });

  it('AT-15 ends the licence when we lose, and no streamer pays a cent of the fees', async () => {
    const maya = await streamer();
    const { order, charge } = await bought({ code: maya.code });
    const dispute = shop.standIn.dispute(charge.id);
    await shop.hearAll();
    const before = await shop.ledger(order.orderId);
    shop.later(60);
    shop.standIn.loseDispute(dispute.id);
    expect(await changes()).toEqual(['dispute_lost']);
    expect(await standing(order)).toEqual(['dispute_lost', 'revoked']);
    expect(await shop.ledger(order.orderId)).toEqual(before);
    const fees = await shop.sql<{ whose: string }[]>`
      SELECT DISTINCT account_type AS whose FROM ledger_entries
      WHERE line IN ('unreturned_fee', 'dispute_fee', 'dispute_fee_returned')
    `;
    expect(fees).toEqual([{ whose: 'company_cost' }]);
  });

  it('changes nothing while the bank only asks, and all of it once the money is gone', async () => {
    const maya = await streamer();
    const { order, charge } = await bought({ code: maya.code });
    const dispute = shop.standIn.dispute(charge.id, { inquiry: true });
    expect(await changes()).toEqual([]);
    expect(await standing(order)).toEqual(['paid', 'active']);
    shop.standIn.withdraw(dispute.id);
    expect(await changes()).toEqual(['disputed']);
    expect(await posted(order, 'dispute_withdrawn')).toHaveLength(5);
  });

  it('is not refunded as well: the bank has the money (Refund Policy 14.3)', async () => {
    const { order, charge } = await bought();
    shop.standIn.dispute(charge.id);
    await shop.hearAll();
    await shop.app`
      INSERT INTO refunds (order_id, amount_cents, path, reason, status)
      VALUES (${order.orderId}, ${charge.amount}, 'review', 'not_working', 'pending')
    `;
    await syncPayment(shop.deps, { chargeId: charge.id }, 'request');
    expect(await shop.refunds(order.orderId)).toMatchObject([
      { status: 'canceled', stripe_refund_id: null },
    ]);
    expect(await standing(order)).toEqual(['disputed', 'suspended']);
  });

  it('keeps the buyer from the same game while it is open, and from no other', async () => {
    const { order, charge } = await bought();
    const dispute = shop.standIn.dispute(charge.id);
    await shop.hearAll();
    const buyer = { userId: order.buyerUserId };
    await expect(shop.order({ buyer })).rejects.toThrow('orders_one_open_per_buyer_and_game');
    expect(await shop.order({ buyer, game: 'cozy' })).toMatchObject({ buyerUserId: buyer.userId });
    shop.standIn.loseDispute(dispute.id);
    await shop.hearAll();
    const again = await shop.order({ buyer });
    shop.standIn.pay(again.checkoutId);
    await shop.hearAll();
    expect(await standing(again)).toEqual(['paid', 'active']);
    expect(await standing(order)).toEqual(['dispute_lost', 'revoked']);
  });

  it('puts the sale back once the money is there, though the job that heard of it died', async () => {
    const maya = await streamer();
    const { order, charge } = await bought({ code: maya.code });
    const dispute = shop.standIn.dispute(charge.id);
    const [opened] = shop.standIn.eventsOf('charge.dispute.created').slice(-1);
    await shop.hearAll();
    if (!opened) throw new Error('no event');
    // The bank's word comes first. The buyer has the game, and nobody has the money yet.
    dispute.status = 'won';
    expect(await shop.hear({ ...opened, id: 'evt_word_of_the_bank' })).toMatchObject({
      ...{ changes: ['restored'], moved: null },
    });
    shop.standIn.winDispute(dispute.id);
    shop.news();
    await syncPayment(shop.deps, { chargeId: charge.id }, 'request');
    expect(await posted(order, 'dispute_reinstated')).toEqual([]);
    shop.later(0, 0.2);
    expect(await sweepPayments(shop.deps, shop.context)).toMatchObject({ waiting: 0, failed: 0 });
    expect(await posted(order, 'dispute_reinstated')).toHaveLength(4);
  });

  it('ends the same whatever order the news comes in, and is settled though a job died', async () => {
    const maya = await streamer();
    const { order, charge } = await bought({ code: maya.code });
    const dispute = shop.standIn.dispute(charge.id);
    shop.standIn.winDispute(dispute.id);
    const news = shop.news();
    // The newest first, and then all of them again at once.
    for (const event of [...news].reverse()) await shop.hear(event);
    await Promise.all(news.map((event) => shop.hear({ ...event, id: `${event.id}_again` })));
    // Won before we heard of it: nothing ever moved, and only the fee is left of it.
    expect((await shop.ledger(order.orderId)).map(([kind]) => kind)).toEqual([
      ...['sale', 'sale', 'sale', 'cost'],
    ]);
    expect(await posted(order, 'cost')).toEqual([['dispute_fee', 'company_cost', -1500]]);
    expect(await standing(order)).toEqual(['paid', 'active']);

    const second = await bought({ code: maya.code });
    shop.standIn.dispute(second.charge.id);
    shop.news();
    await syncPayment(shop.deps, { chargeId: second.charge.id }, 'request');
    expect(await posted(second.order, 'dispute_withdrawn')).toEqual([]);
    shop.later(0, 0.2);
    expect(await sweepPayments(shop.deps, shop.context)).toMatchObject({ waiting: 0, failed: 0 });
    expect(await posted(second.order, 'dispute_withdrawn')).toHaveLength(5);
  });
});
