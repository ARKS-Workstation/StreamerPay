import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { countCreatorSales, creatorSales } from './creator-sales';
import { disputeRate } from './dispute-rate';
import type { SeededOrder, SeededStreamer } from './fixtures';
import { flagDetail } from './flag-decisions';
import { followDisputeRates } from './follow-dispute-rates';
import { decideQueueItem, openQueueItem } from './founder-queue';
import { flagOwnPurchases, followFlags } from './fraud-flags';
import { payoutHolds } from './holds';
import type { TransactionalQueue } from './messages';
import { MIGRATIONS_DIR } from './migrate';
import { findFaults, MONEY_CHECKS, moneyCheck } from './money-checks';
import { codeRefunds } from './refund-rate';
import { creditSales, takeSalesBack } from './sale-corrections';
import { ownPurchases } from './shown-money';
import { seedCreator } from './test-helpers';
import { useSales } from './test-sales';

const DAY = 86_400_000;

/**
 * Somebody had the name of a known channel as their code, and sold with stolen cards. Once a founder has
 * taken all of that back, the code goes to the channel (plan 13, P13; Creator Terms 6.7), which has
 * nothing to do with it.
 */
describe('a code that went to the channel whose name it is', () => {
  const sales = useSales();
  const queue: TransactionalQueue = { send: async () => 'job' };
  const says = () => ({ kind: 'review', subject: 'News', body: 'News.' }) as const;
  let founderId = '';
  let impostor: SeededStreamer;
  let channel: SeededStreamer;
  let codeId = '';
  let stolen: SeededOrder[] = [];

  const about = ({ creatorId }: SeededStreamer, orders: SeededOrder[]) => ({
    ...{ creatorId, founderId, reason: 'Stolen cards', requestId: 'request', now: sales.now },
    ...{ orderIds: orders.map(({ orderId }) => orderId), notice: says },
  });

  beforeAll(async () => {
    ({ userId: founderId } = await seedCreator(sales.sql, 'ada'));
    await sales.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
    // The move is written down by the database's own clock, so the sales stand around that.
    sales.now = new Date(Date.now() - 3 * DAY);
    [impostor, channel] = [await sales.streamer(), await sales.streamer()];
    const { code } = impostor;
    stolen = [await sales.sale({ code }), await sales.sale({ code }), await sales.sale({ code })];
    for (const order of stolen) {
      await sales.dispute(order, { status: 'lost' });
      await sales.settle(order);
    }
    await sales.sale({ code, buyer: { userId: impostor.userId } });
    await sales.sale({ code, buyer: { userId: impostor.userId }, game: 'cozy' });
    await takeSalesBack(sales.app, queue, { ...about(impostor, stolen), why: 'stolen_card' });
    const [row] = await sales.sql<
      { id: string }[]
    >`SELECT id FROM creator_codes WHERE code = ${code}`;
    codeId = row?.id ?? '';
    const { id } = await openQueueItem(sales.app, {
      ...{ kind: 'fraud_flag', subject: `code:${codeId}`, now: sales.now },
      evidence: { summary: 'Typed in far from any stream', facts: [] },
    });
    const confirmed = { founderId, decision: 'confirm', reason: 'It is', now: sales.now };
    await decideQueueItem(sales.app, id, confirmed);
    await sales.app.begin(
      (tx) => tx`SELECT reassign_code(${codeId}, ${channel.creatorId}, 'Their name', ${founderId})`,
    );
    sales.now = new Date(Date.now() + 60_000);
  });

  const words = { held: says, ended: says };

  it('holds none of their payouts for the disputes of whoever had it before', async () => {
    const following = { queue, words, requestId: 'request', now: sales.now };
    expect(await followDisputeRates(sales.app, following)).toMatchObject({ held: 0, failed: [] });
    expect(await payoutHolds(sales.app, channel.creatorId)).toEqual([]);
  });

  it('nor does it make them somebody who buys with their own code, or whose code was abused', async () => {
    expect(await flagOwnPurchases(sales.app, sales.now)).toBe(0);
    expect(await ownPurchases(sales.app, channel.creatorId)).toEqual([]);
    await sales.sql`UPDATE creators SET tier = 'full' WHERE id = ${channel.creatorId}`;
    const limited = { limited: says };
    expect(
      await followFlags(sales.app, { queue, words: limited, requestId: 'r', now: sales.now }),
    ).toBe(0);
  });

  it('counts for them from then on, and none of what was before', async () => {
    const order = await sales.sale({ code: impostor.code });
    const { creatorId } = channel;
    const { now } = sales;
    expect(await sales.sums(order)).toMatchObject({ [creatorId]: 762 });
    expect(await disputeRate(sales.app, { creatorId, now })).toEqual({ sales: 1, disputed: 0 });
    expect(await codeRefunds(sales.app, creatorId, now)).toContainEqual({
      ...{ code: impostor.code, orders: 1, refunded: 0, alertsOff: false },
    });
    expect(await countCreatorSales(sales.app, creatorId)).toEqual({
      ...{ credited: 1, held: 0, nobody: 0 },
    });
    const all = { view: 'nobody', before: null, limit: 10 } as const;
    expect(await creatorSales(sales.app, creatorId, all)).toEqual([]);
    const [stands] = await flagDetail(sales.app, creatorId, now);
    expect(stands?.rows?.map(({ label }) => label)).toEqual([
      ...['Streamer', 'Tier', 'Sales in 90 days'],
      ...[channel.code, impostor.code].map((code) => `Orders with ${code}`),
    ]);
    // A flag about one of the orders from before names nobody as its streamer.
    expect(await flagDetail(sales.app, stolen[0]?.orderId ?? '', now)).toEqual([]);
  });

  it('pays them nothing for a sale from before, whatever a founder thinks of it', async () => {
    const [order] = stolen;
    if (!order) throw new Error('no sale');
    await expect(creditSales(sales.app, queue, about(channel, [order]))).rejects.toThrow('changed');
    // Nor does the database let anybody.
    await expect(
      sales.app.begin(
        (tx) => tx`
          SELECT correct_attribution(${order.orderId}, 'credited', NULL::text[], 'why', ${founderId})
        `,
      ),
    ).rejects.toThrow('somebody else');
  });

  // Stripe's message about a payment can be late or lost, and the time that it was made is Stripe's.
  it('pays them nothing for a payment from before either, of which we hear only now', async () => {
    const at = new Date(Date.now() - 3_600_000);
    // The former owner has the other two games already.
    const own = { buyer: { userId: impostor.userId }, game: 'szr' };
    const found = [
      await sales.sale({ code: impostor.code, at }),
      await sales.sale({ code: impostor.code, at, ...own }),
    ];
    for (const order of found) {
      const [row] = await sales.sql<{ attribution: string }[]>`
        SELECT attribution FROM orders WHERE id = ${order.orderId}
      `;
      expect(row?.attribution).toBe('no_code');
      // Nobody's sale: the platform and the publisher share it, as one without a code.
      const accounts = ['platform', await sales.publisher(order)];
      expect(Object.keys(await sales.sums(order)).sort()).toEqual(accounts.sort());
      expect((await sales.groups(order)).map(({ kind }) => kind)).toEqual(['sale']);
    }
    const ids = found.map(({ orderId }) => orderId);
    for (const check of MONEY_CHECKS.filter((one) => moneyCheck(one).of === 'order')) {
      expect(await findFaults(sales.app, check, { ids, now: sales.now }), check).toEqual([]);
    }
    // They count for nothing about the channel, and nobody can credit it with one.
    const { creatorId } = channel;
    expect(await ownPurchases(sales.app, creatorId)).toEqual([]);
    expect(await countCreatorSales(sales.app, creatorId)).toMatchObject({ nobody: 0 });
    await expect(
      sales.app.begin(
        (tx) => tx`
          SELECT correct_attribution(${ids[0] ?? ''}, 'credited', NULL::text[], 'why', ${founderId})
        `,
      ),
    ).rejects.toThrow('somebody else');
    // A refund takes back what there is of it.
    const [first] = found;
    if (!first) throw new Error('no sale');
    expect(await sales.refundAll(first)).toMatchObject({ moved: 'taken_back' });
    expect((await sales.standing(first)).filter((cents) => cents !== 0)).toEqual([]);
  });

  it('is known for the codes that moved before we wrote it down (0270)', async () => {
    const since = async () => {
      const rows = await sales.sql<{ code: string; at: Date | null }[]>`
        SELECT code, owned_since AS at FROM creator_codes ORDER BY code
      `;
      return new Map(rows.map(({ code, at }) => [code, at]));
    };
    const [moved] = await sales.sql<{ at: Date }[]>`
      SELECT at FROM audit_log WHERE action = 'code.reassign' AND entity = ${`creator_code:${codeId}`}
    `;
    await sales.sql`UPDATE creator_codes SET owned_since = NULL`;
    const file = readFileSync(join(MIGRATIONS_DIR, '0270_moved_codes.sql'), 'utf8');
    const fill = file
      .split('--> statement-breakpoint')
      .find((statement) => statement.trim().startsWith('UPDATE creator_codes'));
    await sales.sql.unsafe(fill ?? '');
    expect((await since()).get(impostor.code)).toEqual(moved?.at);
    expect((await since()).get(channel.code)).toBeNull();
  });
});
