import { placeHold } from '@sp/db';
import { seedOrder, seedStreamer } from '@sp/db/fixtures';
import {
  seedBoost,
  seedPayout,
  seedSale,
  seedTakenBack,
  type SaleToSeed,
} from '@sp/db/money-fixtures';
import type { Sql } from 'postgres';

import type { E2eCreator } from './creator';
import { e2eState } from './db';

/**
 * What a creator earned, in the ledger, for the pages that show it. The days are fixed ones, so that
 * a picture stays as it is; only money that has not cleared yet has to be of this week.
 */

type Seller = Pick<E2eCreator, 'creatorId' | 'code'>;

const DAY = 86_400_000;
const on = (day: string) => new Date(`${day}T10:00:00Z`);
export const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

const sell = (sql: Sql, { code }: Seller, at: Date, order: Partial<SaleToSeed> = {}) =>
  seedSale(sql, { code, at, ...order });

/** Whether they have sold something already: the server is kept between local runs. */
const hasSales = async (sql: Sql, { creatorId }: Seller) =>
  (await sql`SELECT 1 FROM ledger_entries WHERE account_id = ${creatorId} LIMIT 1`).length > 0;

/** Before the first payout: a sale in each state, one of them refunded and one with a boost. */
export async function firstSales(sql: Sql, creator: Seller): Promise<void> {
  if (await hasSales(sql, creator)) return;
  await sell(sql, creator, daysAgo(2), { game: 'szr' });
  const boosted = await sell(sql, creator, on('2025-09-02'));
  await seedBoost(sql, boosted);
  const { orderId } = await sell(sql, creator, on('2025-08-28'), { game: 'cozy' });
  await sql.begin((tx) =>
    placeHold(
      tx,
      { orderId },
      { reason: 'radar_elevated', actor: 'system:test', now: on('2025-08-29') },
    ),
  );
  const back = await sell(sql, creator, on('2025-08-20'));
  await seedTakenBack(sql, back, 'refund', on('2025-08-24'));
}

/** Before the first payout, with enough for it: the bar is full, and past its mark. */
export async function enoughSales(sql: Sql, creator: Seller): Promise<void> {
  if (await hasSales(sql, creator)) return;
  for (const day of ['2025-08-01', '2025-08-02', '2025-08-03', '2025-08-04'] as const) {
    await sell(sql, creator, on(day));
  }
  await sell(sql, creator, daysAgo(3));
}

/**
 * After a payout: what was sent, what is in the next one, and a refund of what was sent, which takes
 * the balance below zero. Two streamers they invited have sold something, and one order was their
 * own. A month has one batch, so each use takes two `months` of its own.
 */
export async function paidSales(
  sql: Sql,
  creator: Seller,
  months: readonly [string, string],
): Promise<void> {
  if (await hasSales(sql, creator)) return;
  const { creatorId, code } = creator;
  const approvedBy = e2eState().founderUserId;
  const sent = [];
  for (const day of ['2025-07-03', '2025-07-04', '2025-07-09'] as const) {
    sent.push(await sell(sql, creator, on(day)));
  }
  await seedPayout(sql, {
    ...{ creatorId, approvedBy, period: months[0], at: on('2025-09-01') },
    ...{ paidAt: on('2025-09-03'), bankReference: 'SP-2025-09-0007' },
  });
  await sell(sql, creator, on('2025-09-05'), { game: 'szr' });
  await seedPayout(sql, {
    ...{ creatorId, approvedBy, period: months[1], at: on('2025-10-01'), to: 'approved' },
  });
  const [first] = sent;
  if (first) await seedTakenBack(sql, first, 'refund', on('2025-10-06'));
  await seedOrder(sql, {
    ...{ code, attribution: 'self_purchase', at: on('2025-08-15'), game: 'cozy' },
  });
  for (const name of ['leo', 'ana']) {
    const one = await seedStreamer(sql, `${name}_for_${code.toLowerCase()}`, {
      invitedBy: creator,
    });
    await sell(sql, one, new Date());
  }
}
