import type { NoticeText } from '@sp/domain';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { releaseRiskySales } from './clearing';
import { closeAccount, reopenCreator } from './closing';
import type { SeededOrder, SeededStreamer } from './fixtures';
import type { TransactionalQueue } from './messages';
import { overlayState, saveOverlaySettings } from './overlay';
import { foundOwnPurchase } from './own-purchases';
import { creditSales, takeSalesBack } from './sale-corrections';
import { seedCreator } from './test-helpers';
import { useSales } from './test-sales';

/**
 * What "Sales all time" counts on the overlay (plan 9.7): the credited sales as Creator Terms 2.1 (q)
 * have them, whatever we find out about one later. The code of production settles and corrects them.
 */
describe('the sales of all time on the overlay', () => {
  const sales = useSales();
  const queue: TransactionalQueue = { send: async () => 'job' };
  let founderId = '';
  let maya: SeededStreamer;

  beforeAll(async () => {
    ({ userId: founderId } = await seedCreator(sales.sql, 'ada'));
    await sales.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  beforeEach(async () => {
    sales.later(20);
    maya = await sales.streamer();
    await saveOverlaySettings(sales.app, maya.creatorId, { counter: 'all_time' }, sales.now);
  });

  const counter = async ({ creatorId } = maya) =>
    (await overlayState(sales.app, creatorId, sales.now)).counter?.value;
  /** The numbers of the alerts that show at this moment. */
  const alerts = async () =>
    (await overlayState(sales.app, maya.creatorId, sales.now)).events.map(({ number }) => number);
  const change = ({ orderId }: { orderId: string }) => ({
    ...{ creatorId: maya.creatorId, founderId, reason: 'They wrote to us', requestId: 'request' },
    ...{ orderIds: [orderId], now: sales.now },
    notice: (): NoticeText => ({ kind: 'review', subject: 'About a sale', body: 'About one.' }),
  });

  it('are theirs alone, and one that is refunded stays one', async () => {
    const other = await sales.streamer();
    await saveOverlaySettings(sales.app, other.creatorId, { counter: 'all_time' }, sales.now);
    const [first] = [await sales.sale({ code: maya.code }), await sales.sale({ code: maya.code })];
    await sales.sale({ code: other.code });
    await sales.sale({});
    // Paid, and nobody has decided whose sale it is.
    await sales.paid({ code: maya.code });
    expect([await counter(), await counter(other)]).toEqual([2, 1]);
    const stands = ({ orderId }: SeededOrder, status: string) =>
      sales.sql`UPDATE orders SET status = ${status} WHERE id = ${orderId}`;
    await sales.refundAll(first);
    await stands(first, 'refunded');
    const gone = await sales.sale({ code: maya.code });
    await sales.dispute(gone, { status: 'lost' });
    await sales.settle(gone);
    await stands(gone, 'dispute_lost');
    expect(await counter()).toBe(3);
  });

  it('are without what turns out to be their own purchase, or fraud', async () => {
    const [own, bought] = [
      await sales.sale({ code: maya.code }),
      await sales.sale({ code: maya.code }),
    ];
    const stolen = await sales.sale({ code: maya.code });
    await sales.sale({ code: maya.code });
    await sales.sale({ code: maya.code, buyer: { userId: maya.userId } });
    expect(await counter()).toBe(4);
    await sales.app.begin((tx) => foundOwnPurchase(tx, own.orderId, ['card'], sales.now));
    expect(await counter()).toBe(3);
    await takeSalesBack(sales.app, queue, { ...change(bought), why: 'paid_buyer' });
    expect(await counter()).toBe(2);
    // A card network says that this card was stolen, and the money goes back by itself.
    await sales.sql`UPDATE orders SET fraud_warned_at = ${sales.now} WHERE id = ${stolen.orderId}`;
    await sales.refundAll(stolen);
    expect(await counter()).toBe(1);
  });

  it('have one that a founder credits after all, which nothing announces any more', async () => {
    const own = await sales.sale({ code: maya.code, buyer: { userId: maya.userId } });
    expect(await counter()).toBe(0);
    await creditSales(sales.app, queue, change(own));
    expect(await counter()).toBe(1);
    expect(await alerts()).toEqual([]);
  });

  it('have one that looked risky from when we let it go, with its alert', async () => {
    await sales.sale({ code: maya.code, risk: 'elevated' });
    expect([await counter(), await alerts()]).toEqual([0, []]);
    sales.later(14);
    expect(await releaseRiskySales(sales.app, sales.now)).toBe(1);
    expect([await counter(), await alerts()]).toEqual([1, [1]]);
  });

  it('are there again for somebody who left and came back', async () => {
    for (const game of ['horror', 'cozy']) await sales.sale({ code: maya.code, game });
    await closeAccount(sales.app, { userId: maya.userId, scope: 'account', now: sales.now });
    const [{ to } = { to: '' }] = await sales.sql<{ to: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('maya@back.test', 'maya@back.test')
      RETURNING id AS "to"
    `;
    await sales.app.begin((tx) =>
      reopenCreator(tx, { creatorId: maya.creatorId, from: maya.userId, to, now: sales.now }),
    );
    // What was announced went with the account, and so did their settings.
    const announced = await sales.sql`
      SELECT FROM sale_events WHERE creator_id = ${maya.creatorId}
    `;
    expect(announced).toHaveLength(0);
    await saveOverlaySettings(sales.app, maya.creatorId, { counter: 'all_time' }, sales.now);
    expect(await counter()).toBe(2);
  });
});
