import type postgres from 'postgres';
import { beforeEach, describe, expect, it } from 'vitest';

import { balances, payableLines, type MoneyByState } from './balances';
import { seedOrder, seedStreamer, type SeededStreamer } from './fixtures';
import { placeHold, releaseHold, type HoldSubject } from './holds';
import {
  seedBoost,
  seedGivenBack,
  seedPayout,
  seedSale,
  seedTakenBack,
  type SaleToSeed,
  type SeededSale,
} from './money-fixtures';
import type { StoredLedgerLine } from './ledger';
import { milestoneMoney } from './milestones';
import { firstClearedSale } from './money-notices';
import { streamerRecaps } from './recaps';
import type { HoldReason } from './schema/ledger';
import { gameEarnings } from './series';
import { ownPurchases, saleRows, shownBalances, type SaleRow } from './shown-money';
import { asApp, useMigratedDatabase } from './test-helpers';

const DAY = 86_400_000;
const NOW = new Date('2027-03-10T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

/** What the horror game brings a streamer with 30%, and what it brings their inviter (plan 5.4). */
const [SHARE, BOOST, REFERRAL] = [762n, 508n, 127n];

const money = (some: Partial<MoneyByState> = {}): MoneyByState => ({
  pendingCents: 0n,
  clearedCents: 0n,
  heldCents: 0n,
  reservedCents: 0n,
  inPayoutCents: 0n,
  paidCents: 0n,
  reversedCents: 0n,
  ...some,
});

/** Seeds, and reads as the application does. */
function world(sql: () => postgres.Sql) {
  let made = 0;
  const streamer = (invitedBy?: SeededStreamer) =>
    seedStreamer(sql(), `shown_${(made += 1)}`, invitedBy ? { invitedBy } : {});
  const sale = (
    by: Pick<SeededStreamer, 'code'>,
    paidDaysAgo: number,
    order: Partial<SaleToSeed> = {},
  ) => seedSale(sql(), { code: by.code, at: daysAgo(paidDaysAgo), ...order });
  /** Enough old sales of different buyers for a first payout, and that payout. */
  const paid = async (by: SeededStreamer, period: string, at: Date) => {
    const sales: SeededSale[] = [];
    for (const day of [80, 81, 82, 83]) sales.push(await sale(by, day));
    await seedPayout(sql(), { creatorId: by.creatorId, period, at, bankReference: 'SP-1' });
    return sales;
  };
  const hold = (of: HoldSubject, reason: HoldReason, at: Date) =>
    sql().begin((tx) => placeHold(tx, of, { reason, actor: 'system:test', now: at }));
  const release = (of: HoldSubject, reason: HoldReason, at: Date) =>
    sql().begin((tx) => releaseHold(tx, of, { reason, actor: 'system:test', now: at }));
  /** The identity check of a recruit and whoever invited them (M2.22). */
  const checked = (
    recruit: SeededStreamer,
    inviter: SeededStreamer,
    result: 'passed' | 'soft',
    at: Date,
  ) => sql()`
    INSERT INTO referral_checks (referred_creator_id, referrer_creator_id, result, matches, actor, created_at)
    VALUES (${recruit.creatorId}, ${inviter.creatorId}, ${result},
            ${result === 'passed' ? [] : ['ip']}, 'system:test', ${at})
  `;
  const batch = (period: string, at: Date) =>
    sql()`
      INSERT INTO payout_batches (period, created_at, cutoff_at) VALUES (${period}, ${at}, ${at})
    `;

  const shown = ({ creatorId }: SeededStreamer, at = NOW) =>
    asApp(sql(), (tx) => shownBalances(tx, creatorId, at));
  const rows = async (
    { creatorId }: SeededStreamer,
    { at = NOW, skip = 0, limit = 50 }: { at?: Date; skip?: number; limit?: number } = {},
  ) => (await asApp(sql(), (tx) => saleRows(tx, { creatorId, now: at, skip, limit }))).rows;
  return { streamer, sale, paid, hold, release, checked, batch, shown, rows };
}

/** A row in short: what it is, its state and its cents. */
const brief = ({ kind, about, state, cents }: SaleRow) => [kind, about, state, Number(cents)];

describe('the sale list (plan 9.4)', () => {
  const db = useMigratedDatabase();
  const { streamer, sale, paid, hold, rows, shown } = world(() => db.sql);
  const horror = { slug: 'horror', title: 'Horror game' };

  it('is empty for a streamer without a sale', async () => {
    const maya = await streamer();
    expect(await rows(maya)).toEqual([]);
    expect(await shown(maya)).toEqual({
      ...money(),
      holds: [],
      firstPayout: { buyers: 0, byHand: false },
      shares: null,
    });
  });

  it('plan 5.4: has what each game brings, to the cent, and the launch boost as a row of its own', async () => {
    const maya = await streamer();
    const sold = await sale(maya, 20);
    await seedBoost(db.sql, sold);
    await sale(maya, 3, { game: 'cozy' });
    await sale(maya, 2, { game: 'szr' });
    const list = await rows(maya);
    expect(list.map((row) => [row.game.slug, row.kind, Number(row.cents), row.state])).toEqual([
      ['szr', 'sale', 326, 'pending'],
      ['cozy', 'sale', 248, 'pending'],
      // The boost comes when the sale clears, 14 days after it was paid.
      ['horror', 'boost', 508, 'reserved'],
      ['horror', 'sale', 762, 'reserved'],
    ]);
    expect(list.map(({ at }) => at)).toEqual([daysAgo(2), daysAgo(3), daysAgo(6), daysAgo(20)]);
    expect(await shown(maya)).toMatchObject(
      money({ pendingCents: 326n + 248n, reservedCents: SHARE + BOOST }),
    );
  });

  it('gives a sale the day it was paid, however late it reached the ledger', async () => {
    const maya = await streamer();
    const { orderId } = await sale(maya, 5);
    await sale(maya, 4);
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE ledger_entries SET created_at = ${daysAgo(1)} WHERE order_id = ${orderId}`;
    });
    expect((await rows(maya)).map(({ at }) => at)).toEqual([daysAgo(4), daysAgo(5)]);
  });

  it('says of each state what a streamer needs to know, and nothing else', async () => {
    const maya = await streamer();
    await paid(maya, '2027-02-01', new Date('2027-02-01T08:00:00Z'));
    const pending = await sale(maya, 13);
    const held = await sale(maya, 30);
    await hold({ orderId: held.orderId }, 'partial_refund', daysAgo(4));
    const [first, second, ...rest] = await rows(maya);
    const sold = { kind: 'sale', about: 'sale', takenBackBy: null, givenBackBy: null } as const;
    const common = { ...sold, takenAgain: false, game: horror, cents: SHARE };
    expect(first).toEqual({
      ...{ ...common, at: pending.at, state: 'pending' },
      clears: { at: daysAgo(-1), windowDays: 14 },
      ...{ held: null, payout: null },
    });
    expect(second).toEqual({
      ...{ ...common, at: held.at, state: 'held', clears: null },
      ...{ held: { reason: 'partial_refund', since: daysAgo(4) }, payout: null },
    });
    expect(rest).toHaveLength(4);
    expect(rest[0]).toEqual({
      ...{ ...common, at: daysAgo(80), state: 'paid', clears: null, held: null },
      payout: {
        ...{ period: '2027-02-01', paidAt: new Date('2027-02-01T08:00:00Z') },
        bankReference: 'SP-1',
      },
    });
  });

  it('says which batch a sale goes out with, and not before a founder has approved that', async () => {
    const maya = await streamer();
    await paid(maya, '2027-01-01', daysAgo(45));
    await sale(maya, 40, { game: 'horror' });
    const [creatorId, at] = [maya.creatorId, daysAgo(1)];
    await seedPayout(db.sql, { creatorId, period: '2027-03-01', at, to: 'approved' });
    const [one] = await rows(maya);
    expect(one).toMatchObject({
      state: 'in_payout',
      payout: { period: '2027-03-01', paidAt: null, bankReference: null },
    });
    await sale(maya, 39);
    await seedPayout(db.sql, { creatorId, period: '2027-04-01', at: NOW, to: 'draft' });
    const [drafted] = await rows(maya);
    expect(drafted).toMatchObject({ state: 'cleared', payout: null });
  });

  it.each(['refund', 'dispute_withdrawn', 'reattribution'] as const)(
    '%s: keeps the sale, with a row that takes it back',
    async (why) => {
      const maya = await streamer();
      const sold = await sale(maya, 20);
      await seedBoost(db.sql, sold);
      await seedTakenBack(db.sql, sold, why, daysAgo(1));
      const list = await rows(maya);
      expect(list.map(brief)).toEqual([
        [why, 'boost', 'reversed', -508],
        [why, 'sale', 'reversed', -762],
        ['boost', 'boost', 'reversed', 508],
        ['sale', 'sale', 'reversed', 762],
      ]);
      expect(list.map(({ at }) => at)).toEqual([daysAgo(1), daysAgo(1), daysAgo(6), sold.at]);
      // The sale and its boost say as well what became of them.
      expect(list.map(({ takenBackBy }) => takenBackBy)).toEqual([null, null, why, why]);
      expect(await shown(maya)).toMatchObject(money({ reversedCents: SHARE + BOOST }));
    },
  );

  it.each([
    ['refund', 'refund_failed'],
    ['dispute_withdrawn', 'dispute_reinstated'],
  ] as const)('%s, then %s: the sale counts again, and all three rows stay', async (why, after) => {
    const maya = await streamer();
    const sold = await sale(maya, 10);
    const taken = await seedTakenBack(db.sql, sold, why, daysAgo(5));
    await seedGivenBack(db.sql, sold, after, taken, daysAgo(2));
    const list = await rows(maya);
    expect(list.map(brief)).toEqual([
      [after, 'sale', 'pending', 762],
      [why, 'sale', 'pending', -762],
      ['sale', 'sale', 'pending', 762],
    ]);
    // All three clear with the sale, whenever they were written.
    expect(list.map(({ clears }) => clears?.at)).toEqual(list.map(() => daysAgo(-4)));
    expect(list.map(({ takenBackBy }) => takenBackBy)).toEqual([null, null, null]);
    // What it brings has cleared nowhere yet, so this is not what became of a payout.
    expect(list.map(({ givenBackBy }) => givenBackBy)).toEqual([null, null, null]);
    expect(await shown(maya)).toMatchObject(money({ pendingCents: SHARE }));
  });

  it.each([
    ['refund', 'refund_failed', '2027-07-01'],
    ['dispute_withdrawn', 'dispute_reinstated', '2027-08-01'],
  ] as const)(
    '%s of a sale that was paid out, then %s: the two rows come to nothing, and the sale stands',
    async (why, after, period) => {
      const maya = await streamer();
      const [sold] = await paid(maya, period, daysAgo(30));
      if (!sold) throw new Error('no sale');
      const taken = await seedTakenBack(db.sql, sold, why, daysAgo(9));
      await seedGivenBack(db.sql, sold, after, taken, daysAgo(6));
      const ends = async () =>
        (await rows(maya)).map(({ kind, state, cents, takenBackBy, givenBackBy, takenAgain }) => [
          ...[kind, state, Number(cents), takenBackBy, givenBackBy, takenAgain],
        ]);
      const pair = (takenAgain: boolean) => [
        [after, 'reversed', 762, null, after, takenAgain],
        [why, 'reversed', -762, null, after, takenAgain],
      ];
      const paidOut = [1, 2, 3, 4].map(() => ['sale', 'paid', 762, null, null, false]);
      expect(await ends()).toEqual([...pair(false), ...paidOut]);
      // No sale was reversed.
      expect(await shown(maya)).toMatchObject(money({ paidCents: 4n * SHARE }));
      // Taken back once more after that, it does come off a payout, and the pair no longer says that the
      // sale stands. Should that be given back as well, it does again.
      const again = why === 'refund' ? 'dispute_withdrawn' : 'refund';
      const lines = await seedTakenBack(db.sql, sold, again, daysAgo(2));
      expect(await ends()).toEqual([
        [again, 'cleared', -762, null, null, false],
        ...pair(true),
        ...paidOut,
      ]);
      const back = again === 'refund' ? 'refund_failed' : 'dispute_reinstated';
      await seedGivenBack(db.sql, sold, back, lines, daysAgo(1));
      expect(await ends()).toEqual([
        [back, 'reversed', 762, null, back, false],
        [again, 'reversed', -762, null, back, false],
        ...pair(false),
        ...paidOut,
      ]);
    },
  );

  it('keeps a sale that was paid out as paid, and takes its refund off what comes next', async () => {
    const maya = await streamer();
    const [sold] = await paid(maya, '2027-05-01', daysAgo(30));
    if (!sold) throw new Error('no sale');
    await seedTakenBack(db.sql, sold, 'refund', daysAgo(1));
    const [back, ...before] = await rows(maya);
    expect(back && brief(back)).toEqual(['refund', 'sale', 'cleared', -762]);
    expect(before.map(({ state }) => state)).toEqual(['paid', 'paid', 'paid', 'paid']);
    // It was theirs, and it was paid: the row of the refund says what came after.
    expect(before.map(({ takenBackBy }) => takenBackBy)).toEqual([null, null, null, null]);
    expect(await shown(maya)).toMatchObject(money({ clearedCents: -SHARE, paidCents: 4n * SHARE }));
  });

  it('gives a page at a time, the newest first, each row once', async () => {
    const maya = await streamer();
    for (const day of [3, 1, 2, 1, 5]) await sale(maya, day);
    const all = await rows(maya);
    expect(all.map(({ at }) => at)).toEqual([1, 1, 2, 3, 5].map(daysAgo));
    const page = (skip: number) =>
      asApp(db.sql, (tx) => saleRows(tx, { creatorId: maya.creatorId, now: NOW, skip, limit: 2 }));
    expect(await page(0)).toEqual({ rows: all.slice(0, 2), more: true });
    expect(await page(2)).toEqual({ rows: all.slice(2, 4), more: true });
    expect(await page(4)).toEqual({ rows: all.slice(4), more: false });
    expect(await page(6)).toEqual({ rows: [], more: false });
  });

  it('is only about their own sales: neither another streamer’s, nor their share in one', async () => {
    const inviter = await streamer();
    const recruit = await streamer(inviter);
    const other = await streamer();
    await seedPayout(db.sql, { creatorId: other.creatorId, period: '2027-06-01', at: NOW });
    await sale(recruit, 13);
    const stopped = await sale(recruit, 21);
    await seedTakenBack(db.sql, stopped, 'refund', daysAgo(19));
    expect(await rows(inviter)).toEqual([]);
    expect(await rows(other)).toEqual([]);
    expect((await rows(recruit)).map(brief)).toEqual([
      ['sale', 'sale', 'pending', 762],
      ['refund', 'sale', 'reversed', -762],
      ['sale', 'sale', 'reversed', 762],
    ]);
  });

  it('AT-36: says nothing about the buyer or the order', async () => {
    const maya = await streamer();
    const buyer = { email: 'reveal.me.4711@buyer.test' };
    const order = await sale(maya, 9, { buyer, taxCents: 216n });
    const [row] = await rows(maya);
    expect(Object.keys(row ?? {}).sort()).toEqual(
      [
        ...['about', 'at', 'cents', 'clears', 'game', 'held', 'kind', 'payout', 'state'],
        ...['givenBackBy', 'takenAgain', 'takenBackBy'],
      ].sort(),
    );
    const said = JSON.stringify(row, (_, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
    );
    const [paidFor] = await db.sql<{ id: string }[]>`
      SELECT id FROM ledger_entries WHERE order_id = ${order.orderId} AND line = 'commission'
    `;
    for (const secret of [
      ...['reveal', 'buyer.test', '2699', '2915', '26.99', '216'],
      ...[order.orderId, order.buyerUserId, order.entitlementId ?? '-', paidFor?.id ?? '-'],
    ]) {
      expect(said.toLowerCase()).not.toContain(secret.toLowerCase());
    }
  });
});

describe('a streamer’s own purchases (Creator Terms 13.1)', () => {
  const db = useMigratedDatabase();
  const { streamer, sale } = world(() => db.sql);

  it('are the paid orders with any code of theirs that count as their own', async () => {
    const [maya, alex] = [await streamer(), await streamer()];
    await db.sql`
      INSERT INTO creator_codes (creator_id, code, is_primary)
      VALUES (${maya.creatorId}, 'MAYASNEWCODE', false)
    `;
    const own = { attribution: 'self_purchase' } as const;
    await seedOrder(db.sql, { ...own, code: maya.code, at: daysAgo(40) });
    await seedOrder(db.sql, { ...own, code: 'MAYASNEWCODE', game: 'cozy', at: daysAgo(3) });
    await seedOrder(db.sql, { ...own, code: alex.code, at: daysAgo(2) });
    await sale(maya, 5);
    // Found only later, when the sale had long been theirs.
    const found = await sale(maya, 10);
    await seedTakenBack(db.sql, found, 'reattribution', daysAgo(1));
    expect(await asApp(db.sql, (tx) => ownPurchases(tx, maya.creatorId))).toEqual([
      { game: { slug: 'cozy', title: 'Cozy platformer' }, paidAt: daysAgo(3) },
      { game: { slug: 'horror', title: 'Horror game' }, paidAt: daysAgo(10) },
      { game: { slug: 'horror', title: 'Horror game' }, paidAt: daysAgo(40) },
    ]);
  });
});

describe('what streamers they invited bring them (plan 12.6, Creator Terms 36.18)', () => {
  const db = useMigratedDatabase();
  const { streamer, sale, paid, hold, release, checked, batch, shown } = world(() => db.sql);
  // A batch is everybody's, so each test starts without one.
  beforeEach(() =>
    db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM payout_items`;
      await tx`DELETE FROM payouts`;
      await tx`DELETE FROM payout_batches`;
    }),
  );

  it('is one total by state, and up to date once two of them have sales', async () => {
    const inviter = await streamer();
    const [one, two] = [await streamer(inviter), await streamer(inviter)];
    await sale(one, 2);
    await sale(two, 1);
    await sale(two, 20);
    await checked(two, inviter, 'passed', daysAgo(10));
    expect(await shown(inviter)).toEqual({
      ...money({ pendingCents: 2n * REFERRAL, reservedCents: REFERRAL }),
      holds: [],
      firstPayout: { buyers: 0, byHand: false },
      shares: {
        ...money({ pendingCents: 2n * REFERRAL, reservedCents: REFERRAL }),
        asOf: null,
      },
    });
    // The sales of their own are told apart from it.
    await sale(inviter, 3);
    const both = await shown(inviter);
    expect(both).toMatchObject({ pendingCents: SHARE + 2n * REFERRAL });
    expect(both.shares).toMatchObject({ pendingCents: 2n * REFERRAL });
  });

  it('says that a share waits for the check of the two of them, and never since when', async () => {
    const inviter = await streamer();
    const [one, two] = [await streamer(inviter), await streamer(inviter)];
    await sale(one, 30);
    const disputed = await sale(two, 25);
    await checked(two, inviter, 'passed', daysAgo(20));
    await hold({ orderId: disputed.orderId }, 'partial_dispute', daysAgo(6));
    // What is on hold there is the recruit's business: a dispute is a sale of theirs.
    const both = { heldCents: 2n * REFERRAL };
    expect(await shown(inviter)).toMatchObject({
      ...money(both),
      holds: [{ reason: 'referral_check', since: null, cents: 2n * REFERRAL }],
    });
    // A hold on their own payouts is their own, and holds the shares as well.
    await release({ orderId: disputed.orderId }, 'partial_dispute', daysAgo(5));
    await hold({ creatorId: inviter.creatorId }, 'bank_change', daysAgo(2));
    await sale(inviter, 31);
    expect(await shown(inviter)).toMatchObject({
      ...money({ heldCents: SHARE + 2n * REFERRAL }),
      holds: [
        { reason: 'bank_change', since: daysAgo(2), cents: SHARE + REFERRAL },
        { reason: 'referral_check', since: null, cents: REFERRAL },
      ],
      shares: money({ heldCents: 2n * REFERRAL }),
    });
  });

  it('moves once a month while only one of them has sales', async () => {
    const inviter = await streamer();
    const recruit = await streamer(inviter);
    const nothing = {
      ...money(),
      holds: [],
      firstPayout: { buyers: 0, byHand: false },
      shares: null,
    };
    const first = await sale(recruit, 60);
    await checked(recruit, inviter, 'passed', daysAgo(45));
    // No batch yet, and nothing on the page that would say that somebody bought.
    expect(await shown(inviter)).toEqual(nothing);

    const prepared = new Date('2027-03-01T08:00:00Z');
    await batch('2027-03-01', prepared);
    const march = {
      ...money({ reservedCents: REFERRAL }),
      holds: [],
      firstPayout: { buyers: 1, byHand: false },
      shares: { ...money({ reservedCents: REFERRAL }), asOf: prepared },
    };
    expect(await shown(inviter, prepared)).toEqual(march);
    // Until the next one, nothing that becomes of the recruit's sales shows.
    await sale(recruit, 4);
    expect(await shown(inviter)).toEqual(march);
    await hold({ orderId: first.orderId }, 'partial_dispute', daysAgo(3));
    expect(await shown(inviter)).toEqual(march);
    await seedTakenBack(db.sql, first, 'refund', daysAgo(2));
    expect(await shown(inviter)).toEqual(march);
    await checked(recruit, inviter, 'soft', daysAgo(1));
    expect(await shown(inviter)).toEqual(march);
    // The truth, which a payout goes by, has moved.
    expect(await balances(db.sql, inviter.creatorId, NOW)).toMatchObject({
      ...money({ pendingCents: REFERRAL, reversedCents: REFERRAL }),
    });

    const april = new Date('2027-04-01T08:00:00Z');
    await batch('2027-04-01', april);
    expect(await shown(inviter, new Date('2027-04-20T08:00:00Z'))).toEqual({
      ...money({ heldCents: REFERRAL, reversedCents: REFERRAL }),
      holds: [{ reason: 'referral_check', since: null, cents: REFERRAL }],
      firstPayout: { buyers: 0, byHand: false },
      shares: { ...money({ heldCents: REFERRAL, reversedCents: REFERRAL }), asOf: april },
    });
    // Asked about March, that batch is still to come.
    expect(await shown(inviter)).toEqual(march);
    // With the first sale of a second one nobody can tell whose they are, and it is all there at once.
    await sale(await streamer(inviter), 1);
    const both = money({ heldCents: 0n, pendingCents: 2n * REFERRAL, reversedCents: REFERRAL });
    expect(await shown(inviter)).toMatchObject({ ...both, shares: { ...both, asOf: null } });
  });

  it('says of their own sales the same, whatever the only recruit sells: recap, card and emails', async () => {
    const inviter = await streamer();
    const recruit = await streamer(inviter);
    await checked(recruit, inviter, 'passed', daysAgo(60));
    // $30.48 were paid out and taken back. One sale has cleared since, on their last stream, and their
    // payouts wait: that holds nothing, since together it is below zero.
    for (const sold of await paid(inviter, '2027-09-01', daysAgo(50))) {
      await seedTakenBack(db.sql, sold, 'refund', daysAgo(40));
    }
    const { creatorId } = inviter;
    const sold = await sale(inviter, 20);
    await db.sql`UPDATE orders SET cleared_at = ${daysAgo(6)} WHERE id = ${sold.orderId}`;
    await db.sql`
      WITH stream AS (
        INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                             started_at, ended_at, evidence)
        SELECT ${creatorId}, 'twitch', '77', 'of-the-inviter', id, ${daysAgo(20.1)}, ${daysAgo(19.9)}, '{}'
        FROM games WHERE slug = 'horror' RETURNING id
      )
      INSERT INTO recaps (creator_id, stream_id, made_at)
      SELECT ${creatorId}, id, ${daysAgo(19)} FROM stream
    `;
    await hold({ creatorId }, 'bank_change', daysAgo(5));
    const said = () =>
      asApp(db.sql, async (tx) => ({
        recap: await streamerRecaps(tx, { creatorId, now: NOW }, { latest: true }),
        card: await milestoneMoney(tx, { creatorId, name: 'first_sale_cleared', now: NOW }),
        cleared: await firstClearedSale(tx, { creatorId, now: NOW }),
        series: await gameEarnings(tx, { creatorId, game: 'horror', now: NOW }),
      }));
    const before = await said();
    expect(before).toMatchObject({
      recap: [{ sales: 1, cents: SHARE, heldCents: 0n }],
      ...{ card: { cents: SHARE }, cleared: { cents: SHARE } },
      series: { sales: 1, cents: SHARE },
    });
    for (let i = 0; i < 19; i += 1) await sale(recruit, 30);
    // With those shares there is something to hold. Nobody but us knows of them before the batch.
    expect((await balances(db.sql, creatorId, NOW)).heldCents).toBeGreaterThan(0n);
    expect(await said()).toEqual(before);
  });

  it('leaves what a payout takes as it is, shown or not', async () => {
    const inviter = await streamer();
    const recruit = await streamer(inviter);
    await checked(recruit, inviter, 'passed', daysAgo(60));
    for (const at of [50, 51, 52]) await sale(inviter, at);
    for (const at of [40, 41]) await sale(recruit, at);
    // Three sales of their own are $22.86, and only the two shares make it $25.
    expect(await shown(inviter)).toMatchObject({
      ...money({ clearedCents: 3n * SHARE }),
      ...{ firstPayout: { buyers: 3 }, shares: null },
    });
    const { amountCents, lines } = await payableLines(db.sql, inviter.creatorId, NOW);
    expect(amountCents).toBe(3n * SHARE + 2n * REFERRAL);
    expect(lines).toHaveLength(5);
  });

  it('shows money that goes out with a batch, whenever its line was written', async () => {
    const inviter = await streamer();
    const recruit = await streamer(inviter);
    await paid(inviter, '2027-01-01', daysAgo(45));
    await checked(recruit, inviter, 'passed', daysAgo(50));
    const late = await sale(recruit, 40);
    const at = daysAgo(5);
    const [creatorId, before] = [inviter.creatorId, 4n * SHARE];
    // Stripe named the card fee after the batch of the month was made, and a founder drew it up again.
    await seedPayout(db.sql, { creatorId, period: '2027-03-01', at, to: 'approved' });
    expect(await shown(inviter)).toMatchObject(
      money({ paidCents: before, inPayoutCents: REFERRAL }),
    );
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE ledger_entries SET created_at = ${daysAgo(4)} WHERE order_id = ${late.orderId}`;
    });
    expect(await shown(inviter)).toMatchObject({
      ...money({ paidCents: before, inPayoutCents: REFERRAL }),
      shares: money({ inPayoutCents: REFERRAL }),
    });
  });

  it('does not move when a hidden share clears, or gets old enough for the first payout', async () => {
    const inviter = await streamer();
    const recruit = await streamer(inviter);
    await checked(recruit, inviter, 'passed', daysAgo(60));
    // 24 and 4 days old when the batch was prepared; 34 and 14 now.
    await sale(recruit, 34);
    await sale(recruit, 14);
    const prepared = daysAgo(10);
    await batch('2027-05-01', prepared);
    const shares = money({ reservedCents: REFERRAL, pendingCents: REFERRAL });
    expect(await shown(inviter)).toEqual({
      ...shares,
      ...{ holds: [], firstPayout: { buyers: 0, byHand: false } },
      shares: { ...shares, asOf: prepared },
    });
    expect(await balances(db.sql, inviter.creatorId, NOW)).toMatchObject({
      ...money({ reservedCents: 2n * REFERRAL }),
      firstPayout: { buyers: 1 },
    });
  });

  it('does not count a hidden sale as a buyer of the first payout', async () => {
    const inviter = await streamer();
    const recruit = await streamer(inviter);
    await checked(recruit, inviter, 'passed', daysAgo(60));
    await batch('2027-02-01', daysAgo(20));
    await sale(inviter, 41);
    await sale(inviter, 42);
    const old = await sale(recruit, 40);
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE ledger_entries SET created_at = ${daysAgo(19)} WHERE order_id = ${old.orderId}`;
    });
    expect(await balances(db.sql, inviter.creatorId, NOW)).toMatchObject({
      ...money({ pendingCents: 0n, clearedCents: 2n * SHARE + REFERRAL, reservedCents: 0n }),
      firstPayout: { buyers: 3 },
    });
    expect(await shown(inviter)).toMatchObject({
      ...money({ reservedCents: 2n * SHARE }),
      ...{ firstPayout: { buyers: 2 }, shares: null },
    });
  });
});

describe('the summary and the list', () => {
  const db = useMigratedDatabase();
  const { streamer, hold, release, checked, shown, rows } = world(() => db.sql);

  const STATES = [
    ...(['pendingCents', 'clearedCents', 'heldCents', 'reservedCents'] as const),
    ...(['inPayoutCents', 'paidCents', 'reversedCents'] as const),
  ];
  const each = (of: (state: (typeof STATES)[number]) => bigint) =>
    Object.fromEntries(STATES.map((state) => [state, of(state)])) as unknown as MoneyByState;
  /** What each state comes to on the list, as the summary counts it. */
  const listed = (list: readonly SaleRow[]) => {
    const total = (state: SaleRow['state']) =>
      list.reduce((sum, row) => {
        if (row.state !== state) return sum;
        // A sale that was taken back comes to nothing. What it was is said beside it.
        const own = row.kind === 'sale' || row.kind === 'boost';
        return state === 'reversed' && !own ? sum : sum + row.cents;
      }, 0n);
    return money({
      ...{ pendingCents: total('pending'), clearedCents: total('cleared') },
      ...{ heldCents: total('held'), reservedCents: total('reserved') },
      ...{ inPayoutCents: total('in_payout'), paidCents: total('paid') },
      reversedCents: total('reversed'),
    });
  };

  it('agree to the cent whatever happens, and never tell of a single recruit’s sales', async () => {
    let seed = 36_18;
    /** The same numbers on every run: 0 to n - 1. */
    const roll = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * n);
    };
    const pick = <T>(list: readonly T[]): T | undefined => list[roll(list.length)];
    const met = { alone: 0, together: 0, states: new Set<string>() };
    for (let round = 0; round < 6; round += 1) {
      const inviter = await streamer();
      const recruits = [await streamer(inviter)];
      if (round % 2 === 1) recruits.push(await streamer(inviter));
      let now = new Date(Date.UTC(2030 + round, 0, 4, 9));
      const sales: (SeededSale & {
        by: SeededStreamer;
        boosted?: true;
        taken?: { why: 'refund' | 'dispute_withdrawn'; lines: readonly StoredLedgerLine[] | null };
      })[] = [];
      const held: { of: HoldSubject; own: boolean }[] = [];
      const own = (one?: { by: SeededStreamer }) => one?.by === inviter;
      const sell = async (by: SeededStreamer) => {
        const game = pick(['horror', 'cozy', 'szr']) ?? 'horror';
        sales.push({ ...(await seedSale(db.sql, { code: by.code, at: now, game })), by });
        return by === inviter;
      };
      // Some have sold enough before for a payout in the first batch.
      for (const day of round % 3 > 0 ? [40, 41, 42, 43, 44] : []) {
        const at = new Date(now.getTime() - day * DAY);
        sales.push({ ...(await seedSale(db.sql, { code: inviter.code, at })), by: inviter });
      }
      /** What may happen. Each says whether it is about the inviter's own sales or payouts. */
      const steps: (() => Promise<boolean>)[] = [
        () => sell(inviter),
        () => sell(inviter),
        () => sell(pick(recruits) ?? inviter),
        () => sell(pick(recruits) ?? inviter),
        async () => {
          const one = sales.find(
            ({ at, boosted, taken }) =>
              now.getTime() - at.getTime() >= 14 * DAY && !boosted && !taken,
          );
          if (one) await seedBoost(db.sql, one);
          if (one) one.boosted = true;
          return own(one);
        },
        async () => {
          const one = pick(sales.filter(({ taken }) => !taken));
          const why = pick(['refund', 'dispute_withdrawn'] as const) ?? 'refund';
          if (one) one.taken = { why, lines: await seedTakenBack(db.sql, one, why, now) };
          return own(one);
        },
        async () => {
          const one = sales.find(({ taken }) => taken?.lines);
          if (!one?.taken?.lines) return false;
          const { why, lines } = one.taken;
          const after = why === 'refund' ? 'refund_failed' : 'dispute_reinstated';
          await seedGivenBack(db.sql, one, after, lines, now);
          one.taken = { why, lines: null };
          return own(one);
        },
        async () => {
          const one = roll(8) > 0 ? pick(sales) : undefined;
          const hers = one ? own(one) : true;
          const of = one ? { orderId: one.orderId } : { creatorId: inviter.creatorId };
          await hold(of, 'fraud_review', now);
          held.push({ of, own: hers });
          return hers;
        },
        async () => {
          const last = held.shift();
          if (last) await release(last.of, 'fraud_review', now);
          return last?.own ?? false;
        },
        async () => {
          const result = pick(['passed', 'passed', 'soft'] as const) ?? 'passed';
          await checked(pick(recruits) ?? inviter, inviter, result, now);
          return false;
        },
      ];
      for (let step = 0; step < 34; step += 1) {
        const where = { round, step };
        const month = now.getUTCMonth();
        now = new Date(now.getTime() + roll(4 * 24) * 3_600_000 + 1);
        if (now.getUTCMonth() !== month) {
          await seedPayout(db.sql, {
            ...{ creatorId: inviter.creatorId, at: now },
            period: `${now.toISOString().slice(0, 7)}-01`,
            to: (round + now.getUTCMonth()) % 2 === 0 ? 'approved' : 'paid',
          });
          now = new Date(now.getTime() + 1);
        }
        const before = await shown(inviter, now);
        const aboutTheInviter = await pick(steps)?.();
        const summary = await shown(inviter, now);

        const list = await rows(inviter, { at: now, limit: 500 });
        for (const { state } of list) met.states.add(state);
        const [inList, shares] = [listed(list), summary.shares ?? money()];
        expect({ where, ...each((state) => inList[state] + shares[state]) }).toEqual({
          where,
          ...each((state) => summary[state]),
        });
        const waiting = summary.holds.reduce((sum, { cents }) => sum + cents, 0n);
        expect({ where, waiting }).toEqual({ where, waiting: summary.heldCents });

        const sellers = new Set(sales.filter(({ by }) => by !== inviter).map(({ by }) => by));
        if (sellers.size > 1) {
          met.together += 1;
          expect({ where, asOf: summary.shares?.asOf ?? null }).toEqual({ where, asOf: null });
          const truth = await balances(db.sql, inviter.creatorId, now);
          expect({ where, ...each((state) => summary[state]) }).toEqual({
            where,
            ...each((state) => truth[state]),
          });
        } else if (!aboutTheInviter) {
          met.alone += 1;
          expect({ where, summary }).toEqual({ where, summary: before });
        }
      }
    }
    expect([...met.states].sort()).toEqual(
      ['cleared', 'held', 'in_payout', 'paid', 'pending', 'reserved', 'reversed'].sort(),
    );
    expect(met.alone).toBeGreaterThan(40);
    expect(met.together).toBeGreaterThan(40);
  }, 240_000);
});
