import { queueMessage } from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { beforeEach, describe, expect, it } from 'vitest';

import { useShop, type ShopOrder } from './test-shop';

/** The receipt as a buyer gets it: from the money at Stripe to the email that leaves (plan 6.5). */
describe('the receipt (plan 6.5, design 10.2, Buyer Terms 7.4 and 7.5)', () => {
  const shop = useShop();
  const paidIn = async (
    country: string,
    wanted: Parameters<typeof shop.order>[0] = {},
    taxCents = 0,
  ): Promise<ShopOrder> => {
    const order = await shop.order(wanted);
    shop.standIn.pay(order.checkoutId, { country, taxCents });
    await shop.hearAll();
    return order;
  };
  beforeEach(() => {
    shop.outbox.clear();
    shop.alerts.length = 0;
  });

  it('goes to the buyer, once, with what they paid line by line', async () => {
    const { code } = await seedStreamer(shop.sql, 'maya');
    shop.now = new Date('2027-03-04T09:12:41Z');
    const order = await paidIn('US', { code }, 216);
    expect(await shop.post()).toEqual([{ status: 'sent', providerId: expect.any(String) }]);

    const [mail, ...more] = shop.outbox.sent;
    expect(more).toEqual([]);
    expect(mail).toMatchObject({
      to: order.email,
      from: 'StreamerPay <hello@mail.streamerpay.example>',
      subject: 'Your receipt for Horror game',
      // Nothing can be unsubscribed from here.
      headers: {},
      idempotencyKey: `receipt:${order.orderId}`,
    });
    expect(mail?.text).toContain(
      [
        'Game         Horror game',
        'List price   $29.99',
        'Code MAYA    −$3.00',
        'Tax          $2.16',
        'Total        $29.15',
      ].join('\n'),
    );
    expect(mail?.text).toContain('Paid on Mar 4, 2027, 09:12 UTC');
    expect(mail?.text).toContain(`Order ID\n${order.orderId}\n`);
    expect(mail?.text).toContain('Go to your library https://streamerpay.example/library');
    expect(mail?.text).not.toMatch(/withdraw|unsubscribe/i);
    // There is no picture of the game yet.
    expect(mail?.html).not.toContain('<img');

    // The queue delivers a job at least once: the second time there is nothing left to send.
    const [{ id } = { id: '' }] = await shop.sql<{ id: string }[]>`
      SELECT id FROM messages WHERE order_id = ${order.orderId} AND sent_at IS NOT NULL
    `;
    shop.queued.push({ name: 'message-send', payload: { messageId: id } });
    expect(await shop.post()).toEqual([{ status: 'already_done' }]);
    expect(shop.outbox.sent).toHaveLength(1);
  });

  it('shows the game’s picture once there is one', async () => {
    await shop.sql`
      INSERT INTO game_media (game_id, kind, file, alt)
      SELECT id, 'capsule', 'games/cozy/capsule.jpg', 'A small fox on a hill' FROM games
      WHERE slug = 'cozy'
    `;
    await paidIn('US', { game: 'cozy' });
    await shop.post();
    const [mail] = shop.outbox.sent;
    expect(mail?.html).toMatch(
      /<img[^>]* alt="Cozy platformer"[^>]* src="https:\/\/assets\.streamerpay\.example\/games\/cozy\/capsule\.jpg"/,
    );
  });

  it('repeats to a buyer in the EU or the UK what they agreed to, and how to withdraw', async () => {
    const withdrawal = { consentedAt: new Date(), version: '1.0' };
    const cases = [
      { country: 'SE', withdrawal, agreed: true, informed: true },
      { country: 'GB', withdrawal, agreed: true, informed: true },
      // Somebody who was never asked keeps the right, and has to hear of it all the same.
      { country: 'DE', withdrawal: null, agreed: false, informed: true },
      { country: 'US', withdrawal: null, agreed: false, informed: false },
      { country: 'NO', withdrawal: null, agreed: false, informed: false },
      // They ticked the box and paid from elsewhere: whoever ticked it is told so.
      { country: 'CH', withdrawal, agreed: true, informed: true },
    ];
    for (const { country, withdrawal: consent, agreed, informed } of cases) {
      shop.outbox.clear();
      await paidIn(country, { withdrawal: consent });
      await shop.post();
      const text = shop.outbox.sent[0]?.text ?? '';
      expect({
        country,
        agreed: text.includes('4.1 When you placed this Order, you ticked a box at checkout.'),
        informed:
          /5\.1 You have the right to withdraw from this contract within 14 days/.test(text) &&
          /\(b\) send an email to hello@streamerpay\.example;/.test(text) &&
          /7\.2 I give notice that I withdraw/.test(text) &&
          /version \S+ of our Withdrawal Wording https:\/\/streamerpay\.example\/terms\/withdrawal/.test(
            text,
          ),
      }).toEqual({ country, agreed, informed });
    }
  });

  it('is not sent with figures that do not add up, and the founders hear of it', async () => {
    const order = await shop.order();
    shop.standIn.pay(order.checkoutId, { taxCents: 100 });
    // Something at Stripe took off more than our price says, such as a coupon made there.
    const session = shop.standIn.sessions.get(order.checkoutId);
    if (!session) throw new Error('no session');
    session.amount_total = 2000;
    await shop.hearAll();
    expect(await shop.row(order.orderId)).toMatchObject({ status: 'paid', total_cents: '2000' });
    expect(await shop.post()).toMatchObject([
      { status: 'refused', templateId: 'receipt', detail: expect.stringMatching(/at its price/) },
    ]);
    expect(shop.outbox.sent).toEqual([]);
    expect(shop.alerts).toHaveLength(1);
    // The game is theirs whatever becomes of the email.
    expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'active' }]);
  });

  it('is not sent for an order that nobody paid', async () => {
    const order = await shop.order();
    const { id } = await shop.app.begin((tx) =>
      queueMessage(tx, shop.deps.queue, {
        kind: 'receipt',
        recipient: order.email,
        templateId: 'receipt',
        idempotencyKey: `receipt:${order.orderId}`,
        orderId: order.orderId,
        requestId: 'request',
      }),
    );
    expect(id).toEqual(expect.any(String));
    expect(await shop.post()).toMatchObject([
      { status: 'refused', detail: expect.stringMatching(/no paid order/) },
    ]);
    expect(shop.outbox.sent).toEqual([]);
  });

  it('does not write to an address that bounced, and the buyer has the game all the same', async () => {
    const order = await shop.order();
    await shop.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES (${order.email}, 'bounce', 'test')
    `;
    shop.standIn.pay(order.checkoutId);
    await shop.hearAll();
    expect(await shop.post()).toEqual([{ status: 'cancelled', reason: 'bounce' }]);
    expect(shop.outbox.sent).toEqual([]);
    expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'active' }]);
  });
});
