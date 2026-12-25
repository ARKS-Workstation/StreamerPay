import { balances, decideQueueItem, syncPayment } from '@sp/db';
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
      expect(await shop.post()).toMatchObject([{ status: 'cancelled' }]);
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

describe('a refund does not get there (plan 5.5, P4, Refund Policy 9.6)', () => {
  const shop = useShop();
  let made = 0;
  const streamer = () => seedStreamer(shop.sql, `kept_${(made += 1)}`);
  const words = (text = '') => text.replace(/\n(?!\n)/g, ' ').replace(/ +/g, ' ');
  const standing = async (order: ShopOrder) => ({
    status: String((await shop.row(order.orderId)).status),
    licences: (await shop.licences(order.orderId)).map(({ status }) => status),
    mails: (await shop.mails(order.orderId)).map(({ template_id }) => template_id),
  });
  const kinds = async (orderId: string) => [
    ...new Set((await shop.ledger(orderId)).map(([kind]) => kind)),
  ];
  const itemsAbout = async (orderId: string) =>
    (await shop.queueItems()).filter(({ evidence }) => evidence.order_id === orderId);
  const bought = async (wanted: Parameters<typeof shop.order>[0] = {}) => {
    const order = await shop.order(wanted);
    const charge = shop.standIn.pay(order.checkoutId);
    await shop.hearAll();
    shop.later(3);
    return { order, charge };
  };
  beforeEach(async () => {
    await shop.hearAll();
    await shop.post();
    shop.outbox.clear();
  });

  it('AT-08 is put back line for line, and the buyer has the game and a word from us', async () => {
    const maya = await streamer();
    const { order, charge } = await bought({ code: maya.code });
    const refund = shop.standIn.refund(charge.id);
    await shop.hearAll();
    await shop.post();
    shop.outbox.clear();
    const taken = (await shop.ledger(order.orderId)).filter(([kind]) => kind === 'refund');
    expect(await standing(order)).toMatchObject({ status: 'refunded', licences: ['revoked'] });

    shop.later(5);
    shop.standIn.failRefund(refund.id, 'expired_or_canceled_card');
    const [first, ...others] = await shop.hearAll();
    expect(first).toMatchObject({
      changes: ['refund_failed', 'restored'],
      moved: 'put_back',
      settled: true,
    });
    expect(others.every((one) => one?.result === 'synced' && one.changes.length === 0)).toBe(true);
    const back = (await shop.ledger(order.orderId)).filter(([kind]) => kind === 'refund_failed');
    expect(back.map(([, line, whose, cents]) => [line, whose, cents])).toEqual(
      taken.map(([, line, whose, cents]) => [line, whose, -cents]),
    );
    expect(await standing(order)).toEqual({
      ...{ status: 'paid', licences: ['active'], mails: ['receipt', 'refund', 'refund-failed'] },
    });
    const has = await balances(shop.app, maya.creatorId, shop.now);
    expect([has.pendingCents, has.reversedCents]).toEqual([762n, 0n]);

    await shop.post();
    expect(shop.outbox.sent).toHaveLength(1);
    const [mail] = shop.outbox.sent;
    expect(mail).toMatchObject({
      ...{ to: order.email, subject: 'Your bank sent your refund for Horror game back' },
    });
    expect(words(mail?.text)).toContain('We refunded $26.99 for Horror game, and your bank could');
    expect(words(mail?.text)).toContain(
      'Reply to this email, and we will agree with you on another',
    );
    expect(words(mail?.text)).toContain('Until then you have the game. It’s in your library.');
    expect(await itemsAbout(order.orderId)).toMatchObject([
      {
        ...{ kind: 'failed_refund', status: 'open' },
        evidence: {
          ...{ game: 'Horror game', cause: 'other', why: 'expired_or_canceled_card' },
          ...{ amount_cents: 2699, total_cents: 2699, failed_at: shop.now.toISOString() },
        },
      },
    ]);
  });

  it('sends that word only about a refund that did come back', async () => {
    const { order, charge } = await bought();
    const refund = shop.standIn.refund(charge.id);
    await shop.hearAll();
    await shop.post();
    shop.outbox.clear();
    shop.standIn.failRefund(refund.id);
    await shop.hearAll();
    await shop.sql`UPDATE refunds SET status = 'succeeded' WHERE stripe_refund_id = ${refund.id}`;
    expect(await shop.post()).toMatchObject([
      { status: 'refused', detail: expect.stringMatching(/no refund that came back/) },
    ]);
    expect(shop.outbox.sent).toEqual([]);
    expect((await standing(order)).mails).toContain('refund-failed');
  });

  it('writes to nobody when the card had looked stolen: a founder decides', async () => {
    const { order, charge } = await bought();
    shop.standIn.warn(charge.id);
    await shop.hearAll();
    const [refund] = [...shop.standIn.refunds.values()].slice(-1);
    shop.later(2);
    shop.standIn.failRefund(refund?.id ?? '');
    await shop.hearAll();
    expect(await standing(order)).toEqual({
      ...{ status: 'paid', licences: ['active'], mails: ['receipt', 'refund'] },
    });
    expect(await itemsAbout(order.orderId)).toMatchObject([
      { kind: 'failed_refund', evidence: { cause: 'fraud_warning', why: 'lost_or_stolen_card' } },
    ]);
  });

  it('tells nobody while the money goes back some other way, or the bank has it', async () => {
    const [again, disputed] = [await bought(), await bought()];
    shop.standIn.failRefund(shop.standIn.refund(again.charge.id).id);
    shop.standIn.refund(again.charge.id);
    shop.standIn.refundsPend = true;
    const waits = shop.standIn.refund(disputed.charge.id);
    shop.standIn.refundsPend = false;
    await shop.hearAll();
    shop.standIn.failRefund(waits.id, 'charge_for_pending_refund_disputed');
    shop.standIn.dispute(disputed.charge.id);
    await shop.hearAll();
    for (const { order } of [again, disputed]) {
      expect(await itemsAbout(order.orderId)).toEqual([]);
      expect((await standing(order)).mails).not.toContain('refund-failed');
    }
    expect(await standing(again.order)).toMatchObject({ status: 'refunded' });
  });

  it('is told once the bank has found for us, however long ago it came back', async () => {
    const maya = await streamer();
    const { order, charge } = await bought({ code: maya.code });
    const refund = shop.standIn.refund(charge.id);
    await shop.hearAll();
    // Nothing arrives, so the buyer goes to their bank, which takes the money. Then it comes back to us.
    shop.later(8);
    const dispute = shop.standIn.dispute(charge.id, { reason: 'credit_not_processed' });
    await shop.hearAll();
    shop.later(2);
    shop.standIn.failRefund(refund.id, 'expired_or_canceled_card');
    const cameBack = shop.now.toISOString();
    await shop.hearAll();
    expect(await itemsAbout(order.orderId)).toEqual([]);
    expect((await standing(order)).mails).toEqual(['receipt', 'refund']);

    shop.later(40);
    shop.standIn.winDispute(dispute.id);
    await shop.hearAll();
    expect(await standing(order)).toEqual({
      ...{ status: 'paid', licences: ['active'], mails: ['receipt', 'refund', 'refund-failed'] },
    });
    const items = await itemsAbout(order.orderId);
    expect(items).toMatchObject([
      {
        ...{ kind: 'failed_refund', status: 'open' },
        evidence: { why: 'expired_or_canceled_card', amount_cents: 2699, failed_at: cameBack },
      },
    ]);
    // Once, however often the payment is looked at.
    const outcome = await syncPayment(shop.deps, { chargeId: charge.id }, 'request');
    expect(outcome).toMatchObject({ changes: [] });
    expect(await itemsAbout(order.orderId)).toEqual(items);
    expect((await standing(order)).mails).toHaveLength(3);
  });

  it('is told of the last try alone, and not of a part that went out once more', async () => {
    const { order, charge } = await bought();
    const part = shop.standIn.refund(charge.id, { amount: 500 });
    shop.standIn.failRefund(part.id);
    shop.later(0, 1);
    shop.standIn.refund(charge.id, { amount: 500 });
    await shop.hearAll();
    // All that was to go back has gone back: the first try is nobody's business any more.
    expect((await itemsAbout(order.orderId)).map(({ kind }) => kind)).toEqual(['partial_refund']);
    expect((await standing(order)).mails).toEqual(['receipt', 'refund']);
  });

  it('is confirmed to the buyer when a founder has paid it back some other way', async () => {
    const [founder] = await shop.sql<{ id: string }[]>`
      WITH ada AS (
        INSERT INTO users (email, email_normalized) VALUES ('ada@kept.test', 'ada@kept.test')
        RETURNING id
      )
      INSERT INTO founders (user_id) SELECT id FROM ada RETURNING user_id AS id
    `;
    const { order, charge } = await bought();
    shop.standIn.failRefund(shop.standIn.refund(charge.id).id);
    await shop.hearAll();
    await shop.post();
    shop.outbox.clear();
    const [item] = await shop.sql<{ id: string }[]>`
      SELECT id FROM founder_queue_items WHERE evidence ->> 'order_id' = ${order.orderId}
    `;
    await decideQueueItem(shop.app, item?.id ?? '', {
      ...{ founderId: founder?.id ?? '', decision: 'paid_back', reason: 'With PayPal' },
      now: shop.now,
    });
    shop.later(0, 0.2);
    // Again and again: the buyer hears of it once.
    await sweepPayments(shop.deps, shop.context);
    await sweepPayments(shop.deps, shop.context);
    await syncPayment(shop.deps, { chargeId: charge.id }, 'request');
    await shop.post();
    expect(await standing(order)).toEqual({
      ...{ status: 'refunded', licences: ['revoked'] },
      mails: ['receipt', 'refund-failed', 'refund'],
    });
    const [mail, ...more] = shop.outbox.sent;
    expect(more).toEqual([]);
    expect(mail).toMatchObject({ to: order.email, subject: 'Your refund for Horror game' });
    expect(words(mail?.text)).toContain('We paid you back another way.');
    expect(words(mail?.text)).toContain('We refunded your order for Horror game in full.');
    expect(words(mail?.text)).toContain('The game has left your library.');
    // Their bank shows no such credit on the card.
    expect(words(mail?.text)).not.toMatch(/to the card|5 to 10 days/);
  });

  it('and says then why it was refunded in the first place', async () => {
    const [founder] = await shop.sql<{ id: string }[]>`SELECT user_id AS id FROM founders LIMIT 1`;
    const { order, charge } = await bought();
    shop.standIn.warn(charge.id);
    await shop.hearAll();
    const [refund] = [...shop.standIn.refunds.values()].slice(-1);
    shop.standIn.failRefund(refund?.id ?? '');
    await shop.hearAll();
    await shop.post();
    shop.outbox.clear();
    const [item] = await shop.sql<{ id: string }[]>`
      SELECT id FROM founder_queue_items WHERE evidence ->> 'order_id' = ${order.orderId}
    `;
    await decideQueueItem(shop.app, item?.id ?? '', {
      ...{ founderId: founder?.id ?? '', decision: 'paid_back', reason: 'To the card’s owner' },
      now: shop.now,
    });
    await syncPayment(shop.deps, { chargeId: charge.id }, 'request');
    await shop.post();
    const [mail] = shop.outbox.sent;
    expect(words(mail?.text)).toContain('probably made with a stolen card, so we refunded it.');
    expect(words(mail?.text)).toContain('so we sent it the way we agreed on with you.');
  });

  it('tells the founders of one that has waited at Stripe for a day', async () => {
    const { charge } = await bought();
    shop.standIn.refundsPend = true;
    const refund = shop.standIn.refund(charge.id);
    shop.standIn.refundsPend = false;
    await shop.hearAll();
    const open = async () => {
      await sweepPayments(shop.deps, shop.context);
      return (await shop.alerter.open(['refunds_'])).map(({ key }) => key);
    };
    shop.later(0, 23);
    expect(await open()).toEqual([]);
    shop.later(0, 2);
    expect(await open()).toEqual(['refunds_waiting']);
    expect(shop.alerts.at(-1)?.detail).toMatchObject({ payments: [charge.payment_intent] });
    shop.standIn.succeedRefund(refund.id);
    await shop.hearAll();
    expect(await open()).toEqual([]);
  });

  it('closes the page on which the buyer was about to buy the game again', async () => {
    const { order, charge } = await bought();
    const refund = shop.standIn.refund(charge.id);
    await shop.hearAll();
    const again = await shop.order({ buyer: { userId: order.buyerUserId } });
    shop.standIn.failRefund(refund.id);
    const [heard] = await shop.hearAll();
    expect(heard).toMatchObject({ changes: ['refund_failed', 'restored'], leftOpen: [] });
    expect(shop.standIn.sessions.get(again.checkoutId)?.status).toBe('expired');
    expect((await shop.row(again.orderId)).status).toBe('expired');
    expect(await standing(order)).toMatchObject({ status: 'paid', licences: ['active'] });
  });

  it('sends the receipt with the game when the buyer never had either before', async () => {
    const order = await shop.order();
    const charge = shop.standIn.pay(order.checkoutId);
    shop.standIn.refundsPend = true;
    const refund = shop.standIn.refund(charge.id);
    shop.standIn.refundsPend = false;
    await shop.hearAll();
    expect(await standing(order)).toEqual({ status: 'paid', licences: ['revoked'], mails: [] });
    shop.standIn.failRefund(refund.id);
    await shop.hearAll();
    expect(await standing(order)).toEqual({
      ...{ status: 'paid', licences: ['active'] },
      mails: expect.arrayContaining(['receipt', 'refund-failed']),
    });
  });

  it('sends no second receipt, also to somebody who has another address by now', async () => {
    const { order, charge } = await bought();
    const refund = shop.standIn.refund(charge.id);
    await shop.hearAll();
    await shop.sql`
      UPDATE users SET email = ${`new.${order.email}`}, email_normalized = ${`new.${order.email}`}
      WHERE id = ${order.buyerUserId}
    `;
    shop.standIn.failRefund(refund.id);
    await shop.hearAll();
    expect(
      (await shop.mails(order.orderId)).map((mail) => [mail.template_id, mail.recipient]),
    ).toEqual([
      ['receipt', order.email],
      ['refund', order.email],
      ['refund-failed', `new.${order.email}`],
    ]);
  });

  it('AT-06 a part that a founder gave back at Stripe posts nothing and holds the order', async () => {
    const maya = await streamer();
    const { order, charge } = await bought({ code: maya.code });
    const refund = shop.standIn.refund(charge.id, { amount: 1000 });
    const [heard] = await shop.hearAll();
    expect(heard).toMatchObject({ changes: [], moved: null, held: true, settled: true });
    expect(await kinds(order.orderId)).toEqual(['sale']);
    expect(await standing(order)).toMatchObject({
      ...{ status: 'partially_refunded', licences: ['active'] },
    });
    expect(await itemsAbout(order.orderId)).toMatchObject([
      {
        ...{ kind: 'partial_refund', subject: `stripe:${refund.id}` },
        evidence: { cause: 'refund', amount_cents: 1000, total_cents: 2699 },
      },
    ]);
    const has = async () => {
      const { pendingCents, reservedCents, heldCents } = await balances(
        shop.app,
        maya.creatorId,
        shop.now,
      );
      return [pendingCents, reservedCents, heldCents];
    };
    shop.later(12);
    expect(await has()).toEqual([0n, 0n, 762n]);
    // The bank could not accept that part after all.
    shop.standIn.failRefund(refund.id);
    await shop.hearAll();
    expect(await has()).toEqual([0n, 762n, 0n]);
    expect(await standing(order)).toMatchObject({ status: 'paid', licences: ['active'] });
    expect(await kinds(order.orderId)).toEqual(['sale']);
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
    await shop.hearAll();
    expect(await shop.refunds(order.orderId)).toMatchObject([
      { status: 'succeeded', second_payment_id: again.payment_intent },
    ]);
    expect(await shop.row(order.orderId)).toMatchObject({ status: 'paid', n_cents: '2540' });
    expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'active' }]);
    expect(await costs(order.orderId)).toHaveLength(1);
    expect((await shop.ledger(order.orderId)).filter(([kind]) => kind === 'refund')).toEqual([]);
    await shop.post();
    const mail = shop.outbox.sent.at(-1);
    expect(shop.outbox.sent.map(({ subject }) => subject)).toEqual([
      'Your receipt for Horror game',
      'Your refund for Horror game',
    ]);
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
    await shop.post();
    shop.outbox.clear();
    const charge = shop.standIn.pay(first.checkoutId, { settleLater: true });
    // Its money goes back at once, and need not wait for what Stripe took for the card.
    expect(await shop.hearAll()).toMatchObject([
      { orderId: first.orderId, changes: ['paid_twice'], refundWaits: null, settled: false },
    ]);
    expect(await costs(first.orderId)).toEqual([]);
    shop.standIn.settle(charge.id);
    shop.later(0, 0.2);
    // The sweep asks about each payment that the ledger lacks, whichever order it is of.
    expect(await sweepPayments(shop.deps, shop.context)).toMatchObject({ settled: 1, waiting: 0 });
    expect(await costs(first.orderId)).toEqual([['unreturned_fee', 'company_cost', -174]]);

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
