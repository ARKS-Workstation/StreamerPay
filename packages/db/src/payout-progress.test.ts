import { randomBytes } from 'node:crypto';

import { payoutBar } from '@sp/domain';
import fc from 'fast-check';
import type postgres from 'postgres';
import { beforeEach, describe, expect, it } from 'vitest';

import { payableLines } from './balances';
import { seedStreamer, type SeededStreamer } from './fixtures';
import { placeHold } from './holds';
import { seedBoost, seedPayout, seedSale, seedTakenBack, type SaleToSeed } from './money-fixtures';
import { payoutProgress } from './payout-progress';
import { shownBalances } from './shown-money';
import { asApp, useMigratedDatabase } from './test-helpers';

/** How far a streamer is from their next payout (plan 7.1, 9.10), as the application reads it. */

const DAY = 86_400_000;
const NOW = new Date('2027-03-10T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);
const day = (date: Date | null | undefined) => date?.toISOString().slice(0, 10) ?? null;
/** What a sale of each game brings (plan 5.4). */
const [HORROR, COZY] = [762n, 248n];
/** What a buyer pays with a code. */
const PRICE = { horror: 2699n, cozy: 899n };

/** A sale that brings exactly so much: the card fee takes the rest. */
const brings = (cents: bigint, game: keyof typeof PRICE = 'horror'): Partial<SaleToSeed> => ({
  game,
  feeCents: PRICE[game] - (cents * 10n + 2n) / 3n,
});

function world(sql: () => postgres.Sql) {
  let made = 0;
  const streamer = (invitedBy?: SeededStreamer) =>
    seedStreamer(sql(), `payout_${(made += 1)}`, invitedBy ? { invitedBy } : {});
  const sale = (by: SeededStreamer, at: number | Date, order: Partial<SaleToSeed> = {}) =>
    seedSale(sql(), { code: by.code, at: typeof at === 'number' ? daysAgo(at) : at, ...order });
  /** Bank details of the streamer, as they stand. */
  const profile = (
    { creatorId }: SeededStreamer,
    { checked = true, needsUpdate = false } = {},
  ) => sql()`
    INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, ending_encrypted,
      key_version, account_hmac, details_hmac, account_end_hmac, hmac_key_version, payout_name,
      country, verified_at, sanctions_checked_at, needs_update_at)
    SELECT ${creatorId}, coalesce(max(version), 0) + 1, ${Buffer.alloc(48, 5)},
      ${Buffer.alloc(32, 5)}, 1, ${'f'.repeat(64)}, ${'f'.repeat(64)}, ${'f'.repeat(64)}, 1,
      'Test Payee', 'SE', ${daysAgo(90)}, ${checked ? daysAgo(90) : null},
      ${needsUpdate ? daysAgo(1) : null}
    FROM payout_profiles WHERE creator_id = ${creatorId}
  `;
  const progress = ({ creatorId }: SeededStreamer, now = NOW) =>
    asApp(sql(), async (tx) =>
      payoutProgress(tx, { creatorId, now, shown: await shownBalances(tx, creatorId, now) }),
    );
  /** March has had its batch, as every month has on its first working day, whoever is paid. */
  const batchOfMarch = async () => {
    const prepared = new Date('2027-03-01T06:00:00Z');
    await sql()`
      INSERT INTO payout_batches (period, created_at, cutoff_at)
      VALUES ('2027-03-01', ${prepared}, ${prepared}) ON CONFLICT DO NOTHING
    `;
  };
  return { streamer, sale, profile, progress, batchOfMarch };
}

describe('before the first payout', () => {
  const db = useMigratedDatabase();
  const { streamer, sale, profile, progress, batchOfMarch } = world(() => db.sql);
  beforeEach(batchOfMarch);

  it('is nothing for a streamer without a sale', async () => {
    expect(await progress(await streamer())).toEqual({
      ...{ minimumCents: 2500n, clearedCents: 0n, pendingCents: 0n, sells: null },
      first: { buyers: 0, byHand: false, oldEnoughOn: null },
      ...{ nextBatch: new Date('2027-04-01T00:00:00Z'), batch: null },
      ...{ onHold: false, payTo: 'nowhere' },
    });
  });

  it('goes by the game that sells most for them, at what a sale of it brings without the boost', async () => {
    const maya = await streamer();
    await seedBoost(db.sql, await sale(maya, 20));
    await sale(maya, 5, { game: 'cozy' });
    // One each: the later one.
    expect((await progress(maya)).sells).toEqual({
      ...{ title: 'Cozy platformer', sales: 1, cents: COZY },
    });
    await sale(maya, 9);
    const found = await progress(maya);
    expect(found).toMatchObject({
      // The boost counts for the payout, and not for what the next sale will bring.
      ...{ clearedCents: HORROR + 508n, pendingCents: HORROR + COZY },
      sells: { title: 'Horror game', sales: 2, cents: 2n * HORROR },
      first: { buyers: 3, oldEnoughOn: daysAgo(-10) },
    });
    // $22.80 is there: $2.20 more is one sale.
    expect(payoutBar(found, { moment: String, day: String }).label).toBe(
      '1 more Horror game sale to your payout',
    );
  });

  it('leaves out a sale that was refunded, and one that is on hold', async () => {
    const maya = await streamer();
    await seedTakenBack(db.sql, await sale(maya, 40), 'refund', daysAgo(39));
    const held = await sale(maya, 35);
    await db.sql.begin((tx) =>
      placeHold(
        tx,
        { orderId: held.orderId },
        { reason: 'radar_elevated', actor: 'system:test', now: daysAgo(34) },
      ),
    );
    await sale(maya, 10);
    expect(await progress(maya)).toMatchObject({
      ...{ clearedCents: 0n, pendingCents: HORROR, onHold: false },
      // The one on hold did sell.
      sells: { sales: 2, cents: 2n * HORROR },
      first: { buyers: 1, oldEnoughOn: daysAgo(-20) },
    });
  });

  it('counts one buyer once', async () => {
    const maya = await streamer();
    const { buyerUserId } = await sale(maya, 12);
    await sale(maya, 11, { game: 'cozy', buyer: { userId: buyerUserId } });
    await sale(maya, 10);
    expect((await progress(maya)).first).toMatchObject({ buyers: 2 });
  });

  it('names the first batch in which every sale it takes is 30 days old', async () => {
    const maya = await streamer();
    const april = new Date('2027-04-01T00:00:00Z');
    const thirtyBefore = new Date(april.getTime() - 30 * DAY);
    for (const later of [0, 1000, 2000]) {
      await sale(maya, new Date(thirtyBefore.getTime() - later));
    }
    // $22.86 is not enough, and with $30.48 one of the four is a second too young for April.
    expect((await progress(maya)).batch).toBeNull();
    const last = await sale(maya, new Date(thirtyBefore.getTime() + 1000));
    expect(day((await progress(maya)).batch)).toBe('2027-05-03');
    // One that is old enough to the second is in it.
    await seedTakenBack(db.sql, last, 'refund', daysAgo(1));
    await sale(maya, thirtyBefore);
    expect(day((await progress(maya)).batch)).toBe('2027-04-01');
  });

  it('takes exactly $25 from exactly 3 buyers, and not a cent or a buyer less', async () => {
    const batchOf = async (amounts: readonly [bigint, bigint, bigint, bigint], buyers: 2 | 3) => {
      const maya = await streamer();
      const [first, second, third, fourth] = amounts;
      // Two accounts on one computer are one buyer.
      const deviceHash = randomBytes(32).toString('hex');
      const { buyerUserId } = await sale(maya, 60, { ...brings(first), deviceHash });
      const again = { buyer: { userId: buyerUserId }, deviceHash };
      await sale(maya, 60, { ...brings(second, 'cozy'), ...again });
      await sale(maya, 60, brings(third));
      await sale(maya, 60, { ...brings(fourth), ...(buyers === 2 ? { deviceHash } : {}) });
      const { clearedCents, first: rule, batch } = await progress(maya);
      return [clearedCents, rule?.buyers, day(batch)];
    };
    expect(await batchOf([759n, 225n, 758n, 758n], 3)).toEqual([2500n, 3, '2027-04-01']);
    expect(await batchOf([758n, 225n, 758n, 758n], 3)).toEqual([2499n, 3, null]);
    expect(await batchOf([759n, 225n, 758n, 758n], 2)).toEqual([2500n, 2, null]);
  });

  it('says where a payout would go', async () => {
    const maya = await streamer();
    const payTo = async () => (await progress(maya)).payTo;
    expect(await payTo()).toBe('nowhere');
    await profile(maya, { checked: false });
    expect(await payTo()).toBe('being checked');
    await profile(maya);
    expect(await payTo()).toBe('their bank');
    // The bank sent a payout back.
    await profile(maya, { needsUpdate: true });
    expect(await payTo()).toBe('sent back');
  });
});

describe('after the first payout', () => {
  const db = useMigratedDatabase();
  const { streamer, sale, profile, progress, batchOfMarch } = world(() => db.sql);
  beforeEach(batchOfMarch);
  /** Paid $25 and more in a batch of its own month. */
  let month = 0;
  const paid = async () => {
    const maya = await streamer();
    const sales = [];
    for (const at of [80, 81, 82, 83]) sales.push(await sale(maya, at));
    const { creatorId } = maya;
    const period = `2026-${String((month += 1)).padStart(2, '0')}-01`;
    await seedPayout(db.sql, { creatorId, period, at: daysAgo(40) });
    return { maya, sales };
  };

  it('takes exactly $50, and not a cent less', async () => {
    for (const [last, batch] of [
      [625n, '2027-04-01'],
      [624n, null],
    ] as const) {
      const { maya } = await paid();
      expect(await progress(maya)).toMatchObject({
        ...{ minimumCents: 5000n, clearedCents: 0n, pendingCents: 0n, first: null, batch: null },
        // What was paid out says what a sale brings, too.
        sells: { sales: 4, cents: 4n * HORROR },
      });
      for (let i = 1; i < 8; i += 1) await sale(maya, 20, brings(625n));
      await sale(maya, 20, brings(last));
      expect(day((await progress(maya)).batch)).toBe(batch);
    }
  });

  it('counts what clears by the day of a batch, and what a refund took', async () => {
    const { maya, sales } = await paid();
    for (let i = 0; i < 6; i += 1) await sale(maya, 20);
    expect(await progress(maya)).toMatchObject({ clearedCents: 6n * HORROR, batch: null });
    // It clears on 6 April, five days after the batch.
    await sale(maya, new Date('2027-03-23T00:00:00Z'));
    const later = new Date('2027-03-24T00:00:00Z');
    expect(await progress(maya, later)).toMatchObject({ pendingCents: HORROR });
    expect(day((await progress(maya, later)).batch)).toBe('2027-05-03');
    // And one that clears on the very day is in.
    await sale(maya, new Date('2027-03-18T00:00:00Z'));
    expect(day((await progress(maya, later)).batch)).toBe('2027-04-01');
    if (sales[0]) await seedTakenBack(db.sql, sales[0], 'refund', new Date('2027-03-23T12:00Z'));
    expect(day((await progress(maya, later)).batch)).toBe('2027-05-03');
  });

  it('goes below zero with a refund, and sales make up for it', async () => {
    const { maya, sales } = await paid();
    if (sales[0]) await seedTakenBack(db.sql, sales[0], 'refund', daysAgo(2));
    expect(await progress(maya)).toMatchObject({ clearedCents: -HORROR, batch: null });
  });

  it('is in this month’s batch from its draft on, and starts again once it is approved', async () => {
    const { maya } = await paid();
    await profile(maya);
    await db.sql`DELETE FROM payout_batches WHERE period = '2027-03-01'`;
    const march = new Date('2027-03-01T06:00:00Z');
    for (let i = 0; i < 8; i += 1) await sale(maya, 30);
    // On the day itself, before the job has run.
    expect(day((await progress(maya, new Date('2027-03-01T05:00:00Z'))).batch)).toBe('2027-03-01');
    const { creatorId } = maya;
    await seedPayout(db.sql, { creatorId, period: '2027-03-01', at: march, to: 'draft' });
    expect(await progress(maya)).toMatchObject({
      ...{ clearedCents: 8n * HORROR, batch: new Date('2027-03-01') },
      nextBatch: new Date('2027-04-01T00:00:00Z'),
    });
    await db.sql`
      UPDATE payout_batches SET status = 'approved', approved_at = ${march},
        approved_by = (SELECT user_id FROM founders LIMIT 1)
      WHERE period = '2027-03-01'
    `;
    expect(await progress(maya)).toMatchObject({ clearedCents: 0n, batch: null });
    // The day is not over, and its batch is made: the next one is next month's.
    expect(await progress(maya, new Date('2027-03-01T08:00:00Z'))).toMatchObject({
      nextBatch: new Date('2027-04-01T00:00:00Z'),
    });
  });

  it('has no batch while payouts are on hold', async () => {
    const { maya } = await paid();
    for (let i = 0; i < 8; i += 1) await sale(maya, i < 4 ? 20 : 3);
    expect(day((await progress(maya)).batch)).toBe('2027-04-01');
    const { creatorId } = maya;
    const now = daysAgo(1);
    await db.sql.begin((tx) =>
      placeHold(tx, { creatorId }, { reason: 'bank_change', actor: 'system:test', now }),
    );
    expect(await progress(maya)).toMatchObject({
      ...{ onHold: true, batch: null, clearedCents: 0n, pendingCents: 4n * HORROR },
    });
  });
});

describe('with shares in others’ sales (Creator Terms 36.18)', () => {
  const db = useMigratedDatabase();
  const { streamer, sale, progress } = world(() => db.sql);
  /** Somebody they invited, and whom we have checked. */
  const recruitOf = async (inviter: SeededStreamer) => {
    const recruit = await streamer(inviter);
    await db.sql`
      INSERT INTO referral_checks (referred_creator_id, referrer_creator_id, result, matches, actor,
        created_at)
      VALUES (${recruit.creatorId}, ${inviter.creatorId}, 'passed', '{}', 'system:test', ${daysAgo(40)})
    `;
    return recruit;
  };

  it('tells nothing of a single recruit’s sales until a batch is prepared, and never of a day', async () => {
    const maya = await streamer();
    const recruit = await recruitOf(maya);
    // Hers alone are $22.86 of three buyers. With two shares of $1.27 it is enough. Those are 20 days
    // old when the batch is prepared, and old enough for the next one.
    for (const at of [50, 51, 52]) await sale(maya, at);
    for (const at of [29, 30]) await sale(recruit, at);
    const before = await progress(maya);
    expect(before).toMatchObject({ clearedCents: 3n * HORROR, batch: null, first: { buyers: 3 } });

    const prepared = new Date('2027-03-01T06:00:00Z');
    await db.sql`
      INSERT INTO payout_batches (period, created_at, cutoff_at)
      VALUES ('2027-03-01', ${prepared}, ${prepared})
    `;
    const after = await progress(maya);
    expect(after.clearedCents + after.pendingCents).toBe(3n * HORROR + 254n);
    expect(day(after.batch)).toBe('2027-04-01');

    // Two buyers of three games each bring enough. The third buyer is one of a sale that she cannot
    // see yet, and the bar does not give that away.
    const alex = await streamer();
    for (const at of [60, 61]) {
      const { buyerUserId } = await sale(alex, at, brings(809n));
      for (const game of ['cozy', 'szr']) {
        await sale(alex, at, { game, buyer: { userId: buyerUserId }, feeCents: 0n });
      }
    }
    await sale(await recruitOf(alex), 3);
    const hidden = await progress(alex);
    expect(hidden).toMatchObject({ batch: null, first: { buyers: 2 }, pendingCents: 0n });
    expect(hidden.clearedCents).toBeGreaterThan(2500n);

    // Somebody whose only money is a share learns how much, and not how old that sale is.
    const quiet = await streamer();
    const [one, two] = [await streamer(quiet), await streamer(quiet)];
    await sale(one, 5);
    await sale(two, 4);
    expect(await progress(quiet)).toMatchObject({
      ...{ pendingCents: 254n, sells: null },
      first: { buyers: 2, oldEnoughOn: null },
    });
  });
});

describe('the batch that it names', () => {
  const db = useMigratedDatabase();
  const { streamer, sale, progress, batchOfMarch } = world(() => db.sql);

  it('is today’s while this month’s is late, and next month’s for what clears after that', async () => {
    const [ready, soon] = [await streamer(), await streamer()];
    for (const at of [40, 41, 42, 43]) {
      await sale(ready, at);
      await sale(soon, at - 12);
    }
    const today = new Date('2027-03-10T00:00:00Z');
    expect(await progress(ready)).toMatchObject({ nextBatch: today, batch: today });
    // By then the last of these is 30 days old.
    expect(await progress(soon)).toMatchObject({
      ...{ nextBatch: today, batch: new Date('2027-04-01T00:00:00Z') },
    });
  });

  it('is the first one whose payout would take something, whatever was sold', async () => {
    await batchOfMarch();
    let month = 0;
    const sold = fc.record({
      days: fc.integer({ min: 0, max: 75 }),
      cents: fc.integer({ min: 300, max: 790 }).map(BigInt),
      refunded: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(sold, { minLength: 2, maxLength: 9 }),
        fc.boolean(),
        async (sales, wasPaid) => {
          const maya = await streamer();
          const { creatorId } = maya;
          if (wasPaid) {
            for (const at of [110, 111, 112, 113]) await sale(maya, at);
            month += 1;
            const period = `20${10 + Math.floor(month / 12)}-${String((month % 12) + 1).padStart(2, '0')}-01`;
            await seedPayout(db.sql, { creatorId, period, at: daysAgo(80) });
          }
          for (const { days, cents, refunded } of sales) {
            const made = await sale(maya, days, brings(cents));
            if (refunded) await seedTakenBack(db.sql, made, 'refund', daysAgo(days / 2));
          }
          const { batch, nextBatch } = await progress(maya);
          let first: string | null = null;
          for (const at of ['2027-04-01', '2027-05-03', '2027-06-01']) {
            const { amountCents } = await payableLines(db.sql, creatorId, new Date(at));
            if (amountCents > 0n) first ??= at;
          }
          expect(day(nextBatch)).toBe('2027-04-01');
          expect(day(batch)).toBe(first);
        },
      ),
      { numRuns: 25 },
    );
  }, 120_000);
});
