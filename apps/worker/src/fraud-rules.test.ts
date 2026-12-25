import { openQueueItems, payoutHolds } from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { describe, expect, it } from 'vitest';

import { disputeRatesJob, fraudFlagsJob } from './fraud-rules';
import type { JobDefinition } from './jobs';
import { useShop } from './test-shop';

/** The jobs of the fraud rules, through the shop: what is counted is in `@sp/db`. */
describe('the fraud rules', () => {
  const shop = useShop();
  const run = (job: JobDefinition<Record<string, never>>) =>
    job.handler(
      {},
      {
        ...shop.context,
        ...{ jobId: 'job', retryCount: 0, signal: new AbortController().signal },
      },
    );
  const deps = () => ({
    ...{ sql: shop.app, queue: shop.deps.queue, clock: () => shop.now },
    origin: 'https://streamerpay.example',
  });

  it('come every hour, and every day', () => {
    const jobs = [disputeRatesJob(deps()), fraudFlagsJob(deps())];
    expect(jobs.map(({ name, cron }) => [name, cron])).toEqual([
      ['dispute-rates', '52 * * * *'],
      ['fraud-flags', '44 5 * * *'],
    ]);
  });

  it('three disputed sales: the payouts wait, and the streamer reads why and how it ends', async () => {
    const { creatorId, code } = await seedStreamer(shop.sql, 'maya_sells');
    for (let n = 0; n < 3; n += 1) {
      const charge = shop.standIn.pay((await shop.order({ code })).checkoutId);
      await shop.hearAll();
      shop.standIn.dispute(charge.id);
      await shop.hearAll();
    }
    await run(disputeRatesJob(deps()));
    expect(await payoutHolds(shop.app, creatorId)).toMatchObject([{ reason: 'dispute_rate' }]);
    const notices = () => shop.sql<{ subject: string; body: string }[]>`
      SELECT subject, body FROM account_notices WHERE creator_id = ${creatorId} ORDER BY created_at
    `;
    const [notice] = await notices();
    expect(notice?.subject).toBe('Your payouts are on hold');
    expect(notice?.body).toContain('More than 1% of your sales in the last 90 days were disputed');
    expect(notice?.body).toContain('when our review finds nothing wrong');
    const { items } = await openQueueItems(shop.sql);
    expect(items.map(({ kind, subject }) => [kind, subject])).toContainEqual([
      'fraud_flag',
      `creator:${creatorId}`,
    ]);
    await run(disputeRatesJob(deps()));
    expect(await notices()).toHaveLength(1);
    expect(shop.logged.join('\n')).not.toContain('@');
  });
});
