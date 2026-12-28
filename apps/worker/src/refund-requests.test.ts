import {
  applyQueueRules,
  askForRefund,
  closeAccount,
  confirmRefund,
  decideQueueItem,
  emptyDeletedAccounts,
  issueConsoleInvite,
  requestReview,
  syncPayment,
} from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { sweepPayments } from './payments';
import { refundRequestsJob } from './refund-requests';
import { useShop, type ShopOrder } from './test-shop';

/** A refund that a buyer asks for, from the button to the money (plan 6.6, Refund Policy 6 to 11). */
describe('a refund that the buyer asks for', () => {
  const shop = useShop();
  let founderId = '';
  let made = 0;
  beforeAll(async () => {
    const owner = { email: 'asked.owner@example.test', now: new Date() };
    founderId = (await issueConsoleInvite(shop.sql, owner)).userId;
  });
  beforeEach(async () => {
    await shop.hearAll();
    await shop.post();
    shop.outbox.clear();
    shop.logged.length = 0;
  });

  /** Bought through a streamer's link three days ago, and settled. */
  const bought = async () => {
    shop.now = new Date('2027-03-04T09:12:41Z');
    const streamer = await seedStreamer(shop.sql, `asked_${(made += 1)}`);
    const order = await shop.order({ code: streamer.code });
    shop.standIn.pay(order.checkoutId, { taxCents: 243 });
    await shop.hearAll();
    await shop.post();
    shop.outbox.clear();
    shop.later(3);
    return order;
  };
  const asking = ({ buyerUserId, orderId }: ShopOrder) => ({
    ...{ userId: buyerUserId, orderId, timeZone: null },
  });
  const review = (order: ShopOrder) => {
    const words = { path: 'not_working', message: 'It won’t start.', withDetails: true } as const;
    return requestReview(shop.app, { ...asking(order), ...words }, shop.now);
  };
  const item = async (order: ShopOrder) => {
    const [row] = await shop.sql<{ id: string; status: string }[]>`
      SELECT q.id, q.status FROM founder_queue_items q
      JOIN refunds r ON q.subject = 'refund:' || r.id::text WHERE r.order_id = ${order.orderId}
    `;
    return row ?? { id: '', status: '' };
  };
  const job = () => {
    const { sql, queue, clock } = shop.deps;
    return refundRequestsJob({ sql, queue, ...(clock ? { clock } : {}) });
  };
  const run = () =>
    job().handler(
      {},
      { ...shop.context, jobId: 'job', retryCount: 0, signal: new AbortController().signal },
    );
  /** What the job logged: how many, and nothing about anybody. */
  const told = () =>
    shop.logged.flatMap((line) => {
      const { msg, reviewed, approved, ended, declined } = JSON.parse(line) as Record<
        string,
        unknown
      >;
      return msg === 'followed the refund requests'
        ? [{ reviewed, approved, ended, declined }]
        : [];
    });
  const words = (text = '') => text.replace(/\n(?!\n)/g, ' ').replace(/ +/g, ' ');
  const sold = async (order: ShopOrder) =>
    (await shop.ledger(order.orderId)).reduce((sum, [, , , cents]) => sum + cents, 0);

  it('AT-06 gives all of it back as they confirm, and takes the sale and the game back', async () => {
    const order = await bought();
    expect(await askForRefund(shop.app, asking(order), shop.now)).toMatchObject({
      ...{ answer: 'refund', cents: 2942n },
    });
    shop.later(1);
    const approved = await confirmRefund(shop.app, asking(order), shop.now);
    if (approved.answer !== 'approved') throw new Error('it was not approved');
    expect((await shop.licences(order.orderId)).map(({ status }) => status)).toEqual(['revoked']);
    // The page sends it to Stripe at once.
    const { paymentIntentId } = approved;
    await syncPayment(shop.deps, { paymentIntentId: paymentIntentId ?? '' }, 'request-of-a-test');
    await shop.hearAll();
    expect(await shop.refunds(order.orderId)).toMatchObject([
      { path: 'self_serve', status: 'succeeded', reason: 'never_activated' },
    ]);
    expect((await shop.row(order.orderId)).status).toBe('refunded');
    expect(await sold(order)).toBeLessThan(0);
    const groups = (await shop.ledger(order.orderId)).map(([group]) => group);
    expect(new Set(groups)).toEqual(new Set(['sale', 'refund']));

    await shop.post();
    const [mail, ...more] = shop.outbox.sent;
    expect(more).toEqual([]);
    expect(mail?.subject).toBe('Your refund for Horror game');
    // The day they asked, not the day they confirmed.
    expect(words(mail?.text)).toContain('You asked for it on Mar 7, 2027, 09:12 UTC');
  });

  it('is sent by the sweep when Stripe gave no answer as they confirmed', async () => {
    const order = await bought();
    await askForRefund(shop.app, asking(order), shop.now);
    await confirmRefund(shop.app, asking(order), shop.now);
    shop.now = new Date(shop.now.getTime() + 2 * 60_000);
    expect(await sweepPayments(shop.deps, shop.context)).toMatchObject({ refunded: 1 });
    expect(await shop.refunds(order.orderId)).toMatchObject([{ status: 'succeeded' }]);
  });

  it('goes to a person after 48 hours without playtime, and is approved after three more days', async () => {
    const order = await bought();
    // Activated on a computer that never told us anything since.
    await shop.sql`
      INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, issued_at, expires_at)
      SELECT gen_random_uuid(), 'k', id, gen_random_uuid(), ${shop.now},
             ${new Date(shop.now.getTime() + 30 * 86_400_000)}
      FROM entitlements WHERE order_id = ${order.orderId}
    `;
    expect(await askForRefund(shop.app, asking(order), shop.now)).toMatchObject({ answer: 'sync' });
    shop.later(1);
    await run();
    expect(told()).toEqual([]);
    shop.later(1);
    await run();
    expect(told()).toEqual([{ reviewed: 1, approved: 0, ended: 0, declined: 0 }]);
    expect(await item(order)).toMatchObject({ status: 'open' });
    // Nobody decided.
    shop.later(3);
    await applyQueueRules(shop.app, shop.now);
    shop.later(0, 1);
    await sweepPayments(shop.deps, shop.context);
    expect(await shop.refunds(order.orderId)).toMatchObject([
      { path: 'auto_approved', status: 'succeeded' },
    ]);
  });

  it('brings a no with its reason, once, and everything stays as it was', async () => {
    const order = await bought();
    await review(order);
    shop.later(1);
    const reason = 'Your crash logs name a driver from 2019. With a newer one it starts.';
    const { id } = await item(order);
    const no = { founderId, decision: 'decline', reason, now: shop.now };
    await decideQueueItem(shop.app, id, no);
    await run();
    await run();
    expect(told()).toEqual([{ reviewed: 0, approved: 0, ended: 0, declined: 1 }]);
    expect(shop.logged.join()).not.toContain('driver');
    expect(await shop.post()).toMatchObject([{ status: 'sent' }]);
    const [mail, ...more] = shop.outbox.sent;
    expect(more).toEqual([]);
    expect(mail).toMatchObject({
      to: order.email,
      subject: 'Your refund request for Horror game',
      idempotencyKey: expect.stringMatching(/^refund_declined:/) as string,
    });
    const text = words(mail?.text);
    expect(text).toContain('You asked for a refund for Horror game on Mar 7, 2027, 09:12 UTC.');
    expect(text).toContain('No money moved, and you keep the game.');
    expect(text).toContain(reason);
    expect(text).toContain('A person looks at it again and answers within 14 days.');
    expect(mail?.html).toContain('https://streamerpay.example/terms/buyer#s23');
    expect(mail?.text).toContain(order.orderId);
    expect((await shop.row(order.orderId)).status).toBe('paid');
    expect((await shop.licences(order.orderId)).map(({ status }) => status)).toEqual(['active']);
  });

  it('sends the money to whoever asked for it, and deleted their account before they confirmed', async () => {
    const order = await bought();
    expect(await askForRefund(shop.app, asking(order), shop.now)).toMatchObject({
      answer: 'refund',
    });
    const { buyerUserId: userId } = order;
    await closeAccount(shop.app, { userId, scope: 'account', now: shop.now });
    const address = async () => {
      await emptyDeletedAccounts(shop.app, { before: shop.now, limit: 100 });
      const [row] = await shop.sql`SELECT email FROM users WHERE id = ${userId}`;
      return row?.email as string | null;
    };
    // Something of theirs is not settled, as the page told them.
    expect(await address()).toBe(order.email);
    await run();
    expect(told()).toEqual([{ reviewed: 0, approved: 1, ended: 0, declined: 0 }]);
    shop.later(0, 1);
    await sweepPayments(shop.deps, shop.context);
    expect(await shop.refunds(order.orderId)).toMatchObject([
      { path: 'self_serve', status: 'succeeded', reason: 'never_activated' },
    ]);
    expect(await sold(order)).toBeLessThan(0);
    expect(await address()).toBe(order.email);
    await shop.post();
    const [mail, ...more] = shop.outbox.sent;
    expect(more).toEqual([]);
    expect(mail).toMatchObject({ to: order.email, subject: 'Your refund for Horror game' });
    // Their bank has had time to send it back.
    shop.later(26);
    expect(await address()).toBeNull();
  });

  it('writes to nobody whose account is gone', async () => {
    const order = await bought();
    await review(order);
    const no = { founderId, decision: 'decline', reason: 'It works.', now: shop.now };
    await decideQueueItem(shop.app, (await item(order)).id, no);
    await shop.sql`
      UPDATE users SET email = NULL, email_normalized = NULL, deleted_at = now()
      WHERE id = ${order.buyerUserId}
    `;
    await run();
    expect(told()).toEqual([]);
  });
});
