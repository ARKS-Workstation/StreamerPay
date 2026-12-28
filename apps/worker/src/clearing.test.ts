import { balances, creatorPerks } from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { describe, expect, it } from 'vitest';

import { clearingJob } from './clearing';
import { useShop } from './test-shop';

describe('the hour in which sales clear (plan 5.3, Creator Terms 10.5 and 11.2)', () => {
  const shop = useShop();
  const job = () => clearingJob(shop.app, () => shop.now);
  const strike = () =>
    job().handler(
      {},
      {
        ...shop.context,
        ...{ jobId: 'job', retryCount: 0, signal: new AbortController().signal },
      },
    );

  it('comes seven minutes past each', () => {
    const { name, cron } = job();
    expect([name, cron]).toEqual(['clearing', '7 * * * *']);
  });

  it('gives a streamer 30% at first, and half once their sale has cleared', async () => {
    const maya = await seedStreamer(shop.sql, 'clears_maya');
    const order = await shop.order({ code: maya.code });
    shop.standIn.pay(order.checkoutId);
    await shop.hearAll();
    const has = async () => {
      const { pendingCents, reservedCents } = await balances(shop.app, maya.creatorId, shop.now);
      return [pendingCents, reservedCents];
    };
    expect(await has()).toEqual([762n, 0n]);
    shop.later(13, 23);
    await strike();
    expect(await has()).toEqual([762n, 0n]);
    shop.later(0, 1.1);
    await strike();
    expect(await has()).toEqual([0n, 1270n]);
    expect(shop.logged.at(-1)).toContain('"cleared":1,"boosted":1,"raised":0');
    // A refund after that takes back both, and the boost stays used.
    const [charge] = [...shop.standIn.charges.values()];
    shop.standIn.refund(charge?.id ?? '');
    await shop.hearAll();
    expect(await has()).toEqual([0n, 0n]);
    const [used] = await shop.sql`
      SELECT count(*)::int AS boosts FROM creator_boosts WHERE creator_id = ${maya.creatorId}
    `;
    expect(used).toEqual({ boosts: 1 });
  });

  it('makes a proven seller of whoever has come to $100 with it', async () => {
    const maya = await seedStreamer(shop.sql, 'clears_ten');
    for (let i = 0; i < 10; i += 1) {
      shop.standIn.pay((await shop.order({ code: maya.code })).checkoutId);
    }
    await shop.hearAll();
    const proven = async () => (await creatorPerks(shop.app, maya.creatorId)).proven;
    shop.later(13, 23);
    await strike();
    expect(await proven()).toBe(false);
    shop.later(0, 1.1);
    await strike();
    expect(await proven()).toBe(true);
    expect(shop.logged.at(-1)).toContain('"proven":1');
  });

  it('fails aloud when a sale does not clear, by its ID and nothing about its buyer', async () => {
    const { code } = await seedStreamer(shop.sql, 'clears_not');
    const order = await shop.order({ code });
    shop.standIn.pay(order.checkoutId);
    await shop.hearAll();
    await shop.sql`UPDATE orders SET snapshot = '{}' WHERE id = ${order.orderId}`;
    shop.later(15);
    await expect(strike()).rejects.toThrow('1 sales did not clear');
    const line = shop.logged.at(-1) ?? '';
    expect(line).toContain(order.orderId);
    expect(line).not.toContain(order.email);
  });
});
