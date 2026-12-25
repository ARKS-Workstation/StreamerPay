import type { NoticeText } from '@sp/domain';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { SeededOrder, SeededStreamer } from './fixtures';
import { followDisputeRates, type DisputeHoldWords } from './follow-dispute-rates';
import { decideQueueItem, openQueueItems } from './founder-queue';
import { payoutHolds, placeHold } from './holds';
import type { TransactionalQueue } from './messages';
import { creatorNotices } from './notices';
import { takeSalesBack } from './sale-corrections';
import { atOnce, seedCreator } from './test-helpers';
import { useSales } from './test-sales';

/** Payouts wait while too many of a streamer's sales are disputed (plan 13, P28, T55; 27.2). */
describe('the hold for disputes', () => {
  const sales = useSales();
  const queue: TransactionalQueue = { send: async () => 'job' };
  let founderId = '';
  let maya: SeededStreamer;
  let first: SeededOrder;

  const says = (subject: string): NoticeText => ({ kind: 'review', subject, body: `${subject}.` });
  const words: DisputeHoldWords = {
    held: ({ since }) => says(`Held since ${since.toISOString().slice(0, 10)}`),
    ended: ({ by, still }) => says(`Ended by ${by}${still ? ', still held' : ''}`),
  };
  const follow = async () => {
    const { held, released, failed } = await followDisputeRates(sales.app, {
      ...{ queue, words, requestId: 'request', now: sales.now },
    });
    expect(failed).toEqual([]);
    return { held, released };
  };
  const NOTHING = { held: 0, released: 0 };
  const holds = async () =>
    (await payoutHolds(sales.app, maya.creatorId)).map(({ reason }) => reason);
  const told = async () =>
    (await creatorNotices(sales.app, maya.creatorId, sales.now)).map(({ subject }) => subject);
  const flag = async () => {
    const { items } = await openQueueItems(sales.sql, { limit: 500 });
    return items.find(({ subject }) => subject === `creator:${maya.creatorId}`);
  };
  /** `n` more sales, of which the first `disputed` are. */
  const more = async (n: number, disputed = 0, change: Record<string, string> = {}) => {
    const ids = await sales.like(first, n, { paid_at: sales.now.toISOString(), ...change });
    for (const orderId of ids.slice(0, disputed)) await sales.dispute({ ...first, orderId });
    return ids;
  };

  beforeAll(async () => {
    ({ userId: founderId } = await seedCreator(sales.sql, 'ada'));
    await sales.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  beforeEach(async () => {
    // Whatever the test before this one held is over by then.
    sales.later(120);
    await follow();
    maya = await sales.streamer();
    first = await sales.sale({ code: maya.code });
  });

  it('comes with more than 1% of at least 3, and the founders and the streamer hear of it', async () => {
    await more(8, 2);
    expect(await follow()).toEqual(NOTHING);
    // 3 of 300 is 1%, and no more than that; 3 of 299 is.
    await more(291, 1);
    expect(await follow()).toEqual(NOTHING);
    await sales.sql`UPDATE orders SET creator_code_id = NULL, code_source = 'none' WHERE id = (
      SELECT o.id FROM orders o JOIN creator_codes k ON k.id = o.creator_code_id
      WHERE k.creator_id = ${maya.creatorId} AND NOT EXISTS (
        SELECT 1 FROM disputes d WHERE d.order_id = o.id
      ) LIMIT 1
    )`;
    expect(await follow()).toEqual({ held: 1, released: 0 });
    expect(await holds()).toEqual(['dispute_rate']);
    expect(await flag()).toMatchObject({
      kind: 'fraud_flag',
      evidence: {
        summary: expect.stringContaining('disputed') as string,
        facts: [{ value: { text: '299' } }, { value: { text: '3' } }],
      },
    });
    expect(await told()).toEqual([`Held since ${sales.now.toISOString().slice(0, 10)}`]);
    expect(await follow()).toEqual(NOTHING);
    expect(await told()).toHaveLength(1);
  });

  it('counts the sales of 90 days that a bank disputed, whoever won, and nothing else', async () => {
    const old = { paid_at: new Date(sales.now.getTime() - 91 * 86_400_000).toISOString() };
    await more(5, 5, old);
    const own = { attribution: 'self_purchase', attribution_reasons: '{card}' };
    await more(5, 5, own);
    // A bank that only asked, and one about money that was paid a second time.
    const [asked = '', twice = ''] = await more(2);
    await sales.dispute({ ...first, orderId: asked }, { status: 'warning_closed', taken: false });
    const second = `pi_second_${twice.slice(0, 8)}`;
    await sales.sql`
      INSERT INTO second_payments (payment_intent_id, order_id, charge_id, total_cents, tax_cents,
        paid_at)
      VALUES (${second}, ${twice}, ${second.replace('pi', 'ch')}, 2999, 0, ${sales.now})
    `;
    await sales.dispute({ ...first, orderId: twice }, { secondPaymentId: second });
    await more(2, 2);
    expect(await follow()).toEqual(NOTHING);
    const [won = ''] = await more(1);
    await sales.dispute({ ...first, orderId: won }, { status: 'won', taken: false });
    expect(await follow()).toEqual({ held: 1, released: 0 });
  });

  it('ends by itself once the rate is back, and says so', async () => {
    await more(10, 3);
    await follow();
    await more(289);
    expect(await follow()).toEqual({ held: 0, released: 1 });
    expect(await holds()).toEqual([]);
    expect((await told())[0]).toBe('Ended by rate');
    expect(await follow()).toEqual(NOTHING);
    expect(await told()).toHaveLength(2);
  });

  it('does not end since a founder took the sales back: they were disputed all the same', async () => {
    const order = await sales.sale({ code: maya.code });
    await sales.dispute(order);
    await more(5, 2);
    await follow();
    await takeSalesBack(sales.app, queue, {
      ...{ creatorId: maya.creatorId, founderId, reason: 'Stolen', requestId: 'request' },
      ...{ orderIds: [order.orderId], why: 'stolen_card', now: sales.now },
      notice: () => says('Taken back'),
    });
    expect(await follow()).toEqual(NOTHING);
    expect(await holds()).toEqual(['dispute_rate']);
  });

  it('ends when a founder finds nothing wrong, and comes back only with three new ones', async () => {
    await more(10, 3);
    await follow();
    await sales.app.begin((tx) =>
      placeHold(
        tx,
        { creatorId: maya.creatorId },
        { reason: 'bank_change', actor: 'system:test', now: sales.now },
      ),
    );
    sales.later(1);
    const { id = '' } = (await flag()) ?? {};
    await decideQueueItem(sales.app, id, { founderId, decision: 'release', now: sales.now });
    expect(await holds()).toEqual(['bank_change']);
    expect(await follow()).toEqual(NOTHING);
    expect((await told())[0]).toBe('Ended by review, still held');
    sales.later(1);
    await more(2, 2);
    expect(await follow()).toEqual(NOTHING);
    expect(await told()).toHaveLength(2);
    await more(1, 1);
    expect(await follow()).toEqual({ held: 1, released: 0 });
    expect(await flag()).toBeDefined();
  });

  it('comes once when two workers look at the same moment', async () => {
    await more(10, 3);
    const both = await atOnce(sales.sql, (tx) => tx`LOCK TABLE hold_events IN SHARE MODE`, [
      follow,
      follow,
    ]);
    expect(both.map(({ held }) => held).sort()).toEqual([0, 1]);
    expect(await told()).toHaveLength(1);
  });
});
