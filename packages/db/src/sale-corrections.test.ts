import { randomUUID } from 'node:crypto';

import type { NoticeText } from '@sp/domain';
import fc from 'fast-check';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { listAuditRecords } from './audit';
import { balances } from './balances';
import { clearSales } from './clearing';
import type { SeededOrder, SeededStreamer } from './fixtures';
import { followReferrals } from './follow-referrals';
import { openQueueItems } from './founder-queue';
import type { TransactionalQueue } from './messages';
import { findFaults, MONEY_CHECKS, moneyCheck } from './money-checks';
import { creatorNotices } from './notices';
import { findOwnPurchases, foundOwnPurchase } from './own-purchases';
import {
  creditSales,
  holdSales,
  releaseSales,
  takeSalesBack,
  type SaleNamed,
} from './sale-corrections';
import { saleRows } from './shown-money';
import { atOnce, payOut, recordReferralVoid, seedCreator } from './test-helpers';
import { useSales } from './test-sales';

/**
 * What a founder puts right about whose sale an order is (Creator Terms 8.4, 8.6, 28.4), as the
 * application's own role. A sale here costs $26.99 and leaves 2540 cents: 762 for the streamer, 127 for
 * whoever invited them, 1651 for the publisher, and 508 more with the launch boost.
 */
describe('corrections of whose sale an order is', () => {
  const sales = useSales();
  const queue: TransactionalQueue = { send: async () => 'job' };
  let founderId = '';
  let bo: SeededStreamer;
  let maya: SeededStreamer;

  beforeAll(async () => {
    ({ userId: founderId } = await seedCreator(sales.sql, 'ada'));
    await sales.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  beforeEach(async () => {
    sales.later(20);
    bo = await sales.streamer();
    maya = await sales.streamer(bo);
  });

  const heard: SaleNamed[][] = [];
  const notice = (named: SaleNamed[]): NoticeText => {
    heard.push(named);
    return { kind: 'review', subject: 'About a sale', body: `About ${named.length}.` };
  };
  const change = (orders: readonly SeededOrder[], { creatorId } = maya) => ({
    ...{ creatorId, founderId, reason: 'They wrote to us', requestId: 'request' },
    ...{ orderIds: orders.map(({ orderId }) => orderId), now: sales.now },
  });
  const credit = (...orders: SeededOrder[]) =>
    creditSales(sales.app, queue, { ...change(orders), notice });
  const take = (why: Parameters<typeof takeSalesBack>[2]['why'], ...orders: SeededOrder[]) =>
    takeSalesBack(sales.app, queue, { ...change(orders), why, notice });
  /** Maya buys with her own code. */
  const ownPurchase = (game?: 'cozy') =>
    sales.sale({ code: maya.code, buyer: { userId: maya.userId }, ...(game ? { game } : {}) });
  const found = (order: SeededOrder) =>
    sales.app.begin((tx) => foundOwnPurchase(tx, order.orderId, ['card'], sales.now));
  const lineOf = async ({ orderId }: SeededOrder, line: string): Promise<string> => {
    const [row] = await sales.sql<{ id: string }[]>`
      SELECT id FROM ledger_entries
      WHERE order_id = ${orderId} AND line = ${line} AND ledger_line_remaining(id) <> 0
    `;
    return row?.id ?? '';
  };
  const of = async ({ orderId }: SeededOrder) => {
    const [order] = await sales.sql<{ attribution: string; reasons: string[] | null }[]>`
      SELECT attribution, attribution_reasons AS reasons FROM orders WHERE id = ${orderId}
    `;
    return [order?.attribution, ...(order?.reasons ?? [])];
  };
  /** Who has what of an order, and what it cost the company. */
  const sums = async (order: SeededOrder) => {
    const {
      [maya.creatorId]: streamer = 0,
      [bo.creatorId]: inviter = 0,
      ...rest
    } = await sales.sums(order);
    const { platform = 0, company_cost: company = 0, ...publisher } = rest;
    return { streamer, inviter, platform, company, publisher: Object.values(publisher)[0] ?? 0 };
  };
  const CREDITED = { streamer: 762, inviter: 127, platform: 0, company: 0, publisher: 1651 };
  const NOBODY = { streamer: 0, inviter: 0, platform: 127, company: 0, publisher: 2413 };

  describe('one that we took for the streamer’s own purchase', () => {
    it('is credited after all: everybody gets what they would have had, to the cent', async () => {
      const order = await ownPurchase();
      expect(await sums(order)).toEqual(NOBODY);
      sales.later(3);
      await credit(order);
      expect(await of(order)).toEqual(['credited']);
      const publisher = await sales.publisher(order);
      expect((await sales.groups(order)).at(-1)).toEqual({
        key: `correction:${order.orderId}`,
        kind: 'correction',
        lines: [
          ['reversal', 'platform', -127],
          ['reversal', publisher, -2413],
          ['commission', maya.creatorId, 762],
          ['referral', bo.creatorId, 127],
          ['platform_share', 'platform', 0],
          ['publisher_share', publisher, 1651],
        ],
      });
      expect(await sums(order)).toEqual(CREDITED);
      // It clears when it would have: 14 days after it was paid, and not from now.
      const { pendingCents } = await balances(sales.app, maya.creatorId, sales.now);
      expect(pendingCents).toBe(762n);
      const later = await balances(sales.app, maya.creatorId, sales.later(11));
      expect([later.pendingCents, later.clearedCents + later.reservedCents]).toEqual([0n, 762n]);
    });

    it('counts from now on when its refund window is over', async () => {
      const order = await ownPurchase();
      sales.later(40);
      await credit(order);
      const [commission] = await sales.sql<{ at: Date }[]>`
        SELECT available_at AS at FROM ledger_entries WHERE id = ${await lineOf(order, 'commission')}
      `;
      expect(commission?.at).toEqual(sales.now);
    });

    it('gets back what was taken when it was found later, with the launch boost', async () => {
      const order = await sales.sale({ code: maya.code });
      await sales.boost(order);
      const before = await sums(order);
      expect(before).toEqual({ ...CREDITED, streamer: 1270, publisher: 1143 });
      await found(order);
      expect(await sums(order)).toEqual(NOBODY);
      await credit(order);
      expect(await sums(order)).toEqual(before);
      const [slots] = await sales.sql`
        SELECT count(*)::int AS used FROM creator_boosts WHERE creator_id = ${maya.creatorId}
      `;
      expect(slots?.used).toBe(1);
    });

    it('never pays the inviter twice: what the company bore for them, it gets back', async () => {
      const order = await sales.sale({ code: maya.code });
      sales.later(20);
      await payOut(sales.sql, bo.creatorId, [await lineOf(order, 'referral')]);
      await found(order);
      expect(await sums(order)).toEqual({ ...NOBODY, inviter: 127, company: -127 });
      await credit(order);
      expect((await sales.groups(order)).at(-1)?.lines).toContainEqual([
        ...['referrer_absorbed', 'company_cost', 127],
      ]);
      expect(await sums(order)).toEqual(CREDITED);
      const { paidCents, clearedCents, heldCents } = await balances(
        ...([sales.app, bo.creatorId, sales.now] as const),
      );
      expect([paidCents, clearedCents, heldCents]).toEqual([127n, 0n, 0n]);

      // And should it all turn out the other way once more, it is still the company that bears it.
      await take('paid_buyer', order);
      expect(await sums(order)).toEqual({ ...NOBODY, inviter: 127, company: -127 });
      await credit(order);
      expect(await sums(order)).toEqual(CREDITED);
    });

    it('gives the platform its 5% when the inviter turned out to be the same person', async () => {
      const order = await sales.sale({ code: maya.code });
      await found(order);
      await recordReferralVoid(sales.sql, maya.creatorId);
      await credit(order);
      expect(await sums(order)).toEqual({ ...CREDITED, inviter: 0, platform: 127 });
    });

    it('may get the launch boost when it clears, as any other sale', async () => {
      const order = await ownPurchase();
      await credit(order);
      sales.later(15);
      const { failed } = await clearSales(sales.app, sales.now);
      expect(failed).toEqual([]);
      expect(await sums(order)).toEqual({ ...CREDITED, streamer: 1270, publisher: 1143 });
      const [row] = await sales.sql`
        SELECT cleared_at AS at, (
          SELECT count(*)::int FROM funnel_events WHERE subject_id = ${maya.creatorId}
            AND event IN ('creator.first_sale', 'creator.first_sale_cleared')
        ) AS stages FROM orders WHERE id = ${order.orderId}
      `;
      expect(row).toEqual({ at: sales.now, stages: 2 });
    });

    it('says so before the card fee is known, and the sale is posted as it says', async () => {
      const order = await sales.paid({ code: maya.code, buyer: { userId: maya.userId } });
      await sales.settle(order);
      await credit(order);
      expect(await sales.groups(order)).toEqual([]);
      await sales.settle(order, 159n);
      expect(await sums(order)).toEqual(CREDITED);
      expect((await sales.groups(order)).map(({ kind }) => kind)).toEqual(['sale']);
    });
  });

  describe('one that was no real sale', () => {
    it.each(['stolen_card', 'software', 'paid_buyer'] as const)(
      'is taken back as an own purchase is: %s',
      async (why) => {
        const order = await sales.sale({ code: maya.code });
        await sales.boost(order);
        await take(why, order);
        expect(await of(order)).toEqual(['fraud', why]);
        expect(await sums(order)).toEqual(NOBODY);
      },
    );

    it('comes off what clears next once it was paid out, and the company bears the inviter’s', async () => {
      const order = await sales.sale({ code: maya.code });
      sales.later(20);
      await payOut(sales.sql, maya.creatorId, [await lineOf(order, 'commission')]);
      await payOut(sales.sql, bo.creatorId, [await lineOf(order, 'referral')]);
      await take('own_purchase', order);
      expect(await of(order)).toEqual(['self_purchase', 'founder']);
      expect(await sums(order)).toEqual({ ...NOBODY, inviter: 127, company: -127 });
      const { clearedCents, paidCents } = await balances(sales.app, maya.creatorId, sales.now);
      expect([clearedCents, paidCents]).toEqual([-762n, 762n]);
    });

    it('shows on the streamer’s dashboard as what it is, and so does the way back', async () => {
      const order = await sales.sale({ code: maya.code });
      await take('software', order);
      const rows = async () =>
        (await saleRows(sales.app, { creatorId: maya.creatorId, now: sales.now, limit: 10 })).rows
          .map(({ kind, takenBackBy, state, cents }) => [kind, takenBackBy, state, Number(cents)])
          .sort();
      expect(await rows()).toEqual([
        ['correction', null, 'reversed', -762],
        ['sale', 'correction', 'reversed', 762],
      ]);
      await credit(order);
      expect(await rows()).toEqual([
        ['correction', null, 'pending', 762],
        ['correction', null, 'reversed', -762],
        ['sale', 'correction', 'reversed', 762],
      ]);
    });

    it('leaves the buyer’s game and money alone', async () => {
      const order = await sales.sale({ code: maya.code });
      await take('stolen_card', order);
      const [row] = await sales.sql`
        SELECT o.status, (SELECT count(*)::int FROM refunds r WHERE r.order_id = o.id) AS refunds
        FROM orders o WHERE id = ${order.orderId}
      `;
      expect(row).toEqual({ status: 'paid', refunds: 0 });
    });
  });

  describe('stands, whatever comes later', () => {
    it('a check finds the same card again, and changes nothing', async () => {
      const cardFingerprint = `fp_${randomUUID()}`;
      const order = await sales.sale({ code: maya.code, cardFingerprint });
      const own = { buyer: { userId: maya.userId }, cardFingerprint } as const;
      await sales.sale({ ...own, game: 'cozy' });
      expect((await findOwnPurchases(sales.app, sales.now)).found).toBe(1);
      await credit(order);
      expect(await findOwnPurchases(sales.app, sales.now)).toEqual({ found: 0, failed: [] });
      expect(await of(order)).toEqual(['credited']);
      // Nor could it, if it tried.
      await expect(sales.app`
        UPDATE orders SET attribution = 'self_purchase', attribution_reasons = '{card}'
        WHERE id = ${order.orderId}
      `).rejects.toThrow('attribution is fixed');
    });

    it('the money went back before, and comes again: then it is shared as the founder said', async () => {
      const [own, sold] = [await ownPurchase(), await sales.sale({ code: maya.code })];
      const refunds = [await sales.refund(own), await sales.refund(sold)];
      for (const order of [own, sold]) await sales.settle(order);
      heard.length = 0;
      await credit(own);
      await take('software', sold);
      // With the money at the buyer there is nothing to share.
      expect((await sales.groups(own)).at(-1)?.kind).toBe('refund');
      expect((await sales.groups(sold)).at(-1)?.kind).toBe('refund');
      expect(heard.map((all) => all.map(({ back }) => back))).toEqual([[true], [true]]);
      for (const refund of refunds) await sales.sentBack(refund);
      for (const order of [own, sold]) await sales.settle(order);
      expect(await sums(own)).toEqual(CREDITED);
      expect(await sums(sold)).toEqual(NOBODY);
      expect((await sales.groups(own)).slice(-2).map(({ kind }) => kind)).toEqual([
        ...['refund_failed', 'correction'],
      ]);
    });

    it('the streamer reads which of the sales pay nothing, since their money went back', async () => {
      const orders = [await ownPurchase(), await ownPurchase('cozy')];
      const [theirs, back] = orders;
      if (!theirs || !back) throw new Error('no order');
      // It is decided, and Stripe has not said yet that it arrived.
      await sales.refund(back, { status: 'pending' });
      heard.length = 0;
      await credit(...orders);
      const [game] = await sales.sql<{ title: string }[]>`
        SELECT title FROM games WHERE id = ${back.gameId}
      `;
      expect(heard[0]?.filter((sale) => sale.back).map((sale) => sale.game)).toEqual([game?.title]);
      // A bank that took the money of a dispute is another way for it to go.
      const lost = await sales.sale({ code: maya.code });
      await take('software', lost);
      await sales.dispute(lost, { status: 'lost' });
      await sales.settle(lost);
      heard.length = 0;
      await credit(lost);
      expect(heard[0]?.map((sale) => sale.back)).toEqual([true]);
      expect((await sums(lost)).streamer).toBe(0);
    });

    /**
     * Anything that can happen to an order, in any order. What everybody has follows from what is true
     * by then, and not from the way there; every step commits past the checks of the ledger.
     */
    it('any run of events ends in what is true by then', async () => {
      const step = fc.constantFrom(
        ...(['refund', 'refund fails', 'dispute', 'dispute won', 'own purchase found'] as const),
        ...([
          'credit',
          'take back',
          'pays the inviter',
          'pays the streamer',
          'one person',
        ] as const),
      );
      await fc.assert(
        fc.asyncProperty(fc.boolean(), fc.array(step, { minLength: 3, maxLength: 9 }), run),
        { numRuns: 30 },
      );
    }, 120_000);

    async function run(boosted: boolean, steps: readonly string[]): Promise<void> {
      bo = await sales.streamer();
      maya = await sales.streamer(bo);
      const order = await sales.sale({ code: maya.code });
      if (boosted) await sales.boost(order);
      let refund: { id: string } | null = null;
      let dispute: string | null = null;
      let credited = true;
      let corrected = false;
      let inviterPaid = false;
      let onePerson = false;
      for (const step of steps) {
        const ours = !refund && !dispute;
        if (step === 'refund' && ours) refund = await sales.refund(order);
        if (step === 'refund fails' && refund) {
          await sales.sentBack(refund);
          refund = null;
        }
        if (step === 'dispute' && ours) dispute = await sales.dispute(order);
        if (step === 'dispute won' && dispute) {
          await sales.dispute(order, { id: dispute, status: 'won', taken: false });
          dispute = null;
        }
        if (step === 'own purchase found') {
          const by = await found(order);
          expect(by).toBe(credited && !corrected);
          if (by) credited = false;
        }
        if (step === 'credit' && !credited) {
          await credit(order);
          [credited, corrected] = [true, true];
        }
        if (step === 'take back' && credited) {
          await take('software', order);
          [credited, corrected] = [false, true];
        }
        const share = await lineOf(order, 'referral');
        if (step === 'pays the inviter' && share && !inviterPaid) {
          await payOut(sales.sql, bo.creatorId, [share]);
          inviterPaid = true;
        }
        const commission = await lineOf(order, 'commission');
        if (step === 'pays the streamer' && commission) {
          const [out] = await sales.sql`
            SELECT 1 FROM payout_items WHERE ledger_entry_id = ${commission}
          `;
          if (!out) await payOut(sales.sql, maya.creatorId, [commission]);
        }
        if (step === 'one person' && !onePerson) {
          await recordReferralVoid(sales.sql, maya.creatorId);
          onePerson = true;
        }
        await sales.settle(order);
        const followed = await followReferrals(sales.app, {
          ...{ queue, requestId: 'request', now: sales.now },
          words: { released: () => notice([]), voided: () => notice([]) } as never,
        });
        expect(followed.failed).toEqual([]);

        const now = await sums(order);
        const has = !refund && !dispute;
        const earns = credited && has;
        expect(now.streamer).toBe(earns ? 762 + (boosted ? 508 : 0) : 0);
        // What they were paid they keep, and once they are one person they get no more.
        expect(now.inviter).toBe(inviterPaid ? 127 : earns && !onePerson ? 127 : 0);
        expect(now.publisher).toBe(has ? 2540 - 127 - now.streamer : 0);
        // The 5% is there once, whoever has it; what the bank kept is not of this.
        const [fees] = await sales.sql<{ cents: number }[]>`
          SELECT coalesce(sum(amount_cents), 0)::int AS cents FROM ledger_entries
          WHERE order_id = ${order.orderId}
            AND line IN ('unreturned_fee', 'dispute_fee', 'dispute_fee_returned')
        `;
        const five = now.inviter + now.platform + now.company - (fees?.cents ?? 0);
        expect(five).toBe(has ? 127 : 0);
        expect((await sales.standing(order)).reduce((sum, cents) => sum + cents, 0)).toBe(
          has ? 2540 : 0,
        );
        // And the checks that run every hour and every night find nothing in it (M2.34).
        for (const check of MONEY_CHECKS) {
          if (moneyCheck(check).of !== 'order') continue;
          const wrong = await findFaults(sales.app, check, {
            ids: [order.orderId],
            now: sales.now,
          });
          expect(wrong, `${check} after ${steps.join(', ')}`).toEqual([]);
        }
      }
    }
  });

  describe('is a founder’s to make', () => {
    it('once for each of them: two at the same moment, and one is told that it changed', async () => {
      const order = await ownPurchase();
      const twice = await atOnce(
        sales.sql,
        (tx) => tx`SELECT FROM orders WHERE id = ${order.orderId} FOR UPDATE`,
        [1, 2].map(
          () => () =>
            credit(order).then(
              () => 'credited',
              (error: unknown) => String(error),
            ),
        ),
      );
      expect(twice.sort()).toEqual([
        'AccountChangeError: the account cannot be changed: changed',
        'credited',
      ]);
      expect(await sums(order)).toEqual(CREDITED);
      const [rows] = await sales.sql`
        SELECT count(*)::int AS made FROM order_corrections WHERE order_id = ${order.orderId}
      `;
      expect(rows?.made).toBe(1);
    });

    it('for several sales at once, all of them or none, and one notice tells of them', async () => {
      const mine = [await ownPurchase(), await ownPurchase('cozy')];
      const sold = await sales.sale({ code: maya.code });
      const boAsWell = await sales.sale({ code: bo.code, buyer: { userId: bo.userId } });
      for (const wrong of [sold, boAsWell, { ...sold, orderId: 'du_1' }]) {
        await expect(credit(...mine, wrong)).rejects.toThrow('changed');
      }
      await expect(credit()).rejects.toThrow('changed');
      for (const order of mine) expect(await of(order)).toEqual(['self_purchase', 'account']);

      heard.length = 0;
      await credit(...mine);
      for (const order of mine) expect(await of(order)).toEqual(['credited']);
      const games = await sales.sql<{ game: string }[]>`
        SELECT title AS game FROM games
        WHERE id = ANY (${mine.map(({ gameId }) => gameId)}::uuid[]) ORDER BY title
      `;
      expect(heard.map((all) => all.sort((a, b) => a.game.localeCompare(b.game)))).toEqual([
        games.map(({ game }) => ({ game, paidAt: sales.now, back: false })),
      ]);
      const notices = await creatorNotices(sales.app, maya.creatorId, sales.now);
      expect(notices.map(({ subject }) => subject)).toEqual(['About a sale']);
      // Who decided it and why is in the log, of the order and of the streamer.
      const log = await listAuditRecords(sales.sql, { search: maya.creatorId });
      expect(log.filter(({ action }) => action === 'order.correct')).toMatchObject([
        {
          ...{ actor: `founder:${founderId}`, reason: 'They wrote to us' },
          before: { attribution: 'self_purchase', reasons: ['account'] },
          after: { attribution: 'credited', reasons: null, creator: maya.creatorId },
        },
        {},
      ]);
    });

    const asFounder = (orderId: string, to: string, signs: string[] | null, by = founderId) =>
      sales.app.begin(async (tx) => {
        await tx`SELECT correct_attribution(${orderId}, ${to}, ${signs}::text[], 'why', ${by})`;
      });

    it('and the database takes it from nobody else, nor in part', async () => {
      const order = await ownPurchase();
      const { orderId } = order;
      await expect(asFounder(orderId, 'credited', null, maya.userId)).rejects.toThrow('founder');
      await expect(sales.app`
        UPDATE orders SET attribution = 'credited', attribution_reasons = NULL WHERE id = ${orderId}
      `).rejects.toThrow('attribution is fixed');
      await expect(sales.app`
        INSERT INTO order_corrections (order_id, attribution, was, reason, confirmed_by)
        VALUES (${orderId}, 'credited', 'self_purchase', 'why', ${founderId})
      `).rejects.toThrow('permission denied');
      // A decision without what it does to the money, and one without a reason or a kind.
      await expect(asFounder(orderId, 'credited', null)).rejects.toThrow('post its correction');
      await expect(asFounder(orderId, 'fraud', null)).rejects.toThrow('attribution_reasons');
      await expect(asFounder(orderId, 'fraud', ['card'])).rejects.toThrow('attribution_reasons');
      await expect(asFounder(orderId, 'no_code', null)).rejects.toThrow('attribution_check');
      await expect(asFounder(orderId, 'self_purchase', ['card'])).rejects.toThrow('that already');
      const none = await sales.sale();
      await expect(asFounder(none.orderId, 'credited', null)).rejects.toThrow('with a code');
      const sold = await sales.sale({ code: maya.code });
      await expect(asFounder(sold.orderId, 'fraud', ['software'])).rejects.toThrow('not credited');
      expect(await sums(order)).toEqual(NOBODY);
      expect(await sums(sold)).toEqual(CREDITED);
      // From one kind of nobody’s sale to another no money moves.
      await asFounder(orderId, 'fraud', ['paid_buyer']);
      expect(await sums(order)).toEqual(NOBODY);
    });

    it('and nothing of it is ever changed or deleted', async () => {
      const order = await ownPurchase();
      await credit(order);
      for (const change of [
        sales.sql`UPDATE order_corrections SET reason = 'other' WHERE order_id = ${order.orderId}`,
        sales.sql`DELETE FROM order_corrections WHERE order_id = ${order.orderId}`,
        sales.sql`TRUNCATE order_corrections`,
      ]) {
        await expect(change).rejects.toThrow('append-only');
      }
    });
  });

  describe('is posted in one way', () => {
    /** Posts lines of its own for a correction to `to`, as code with a mistake might. */
    const posts = async (
      order: SeededOrder,
      to: 'credited' | 'fraud' | null,
      lines: (ids: Record<string, string>) => [string, string, number, string?][],
    ) => {
      const { orderId } = order;
      const rows = await sales.sql<{ line: string; id: string; publisher: string }[]>`
        SELECT e.line, e.id, g.publisher_id AS publisher
        FROM ledger_entries e JOIN orders o ON o.id = e.order_id JOIN games g ON g.id = o.game_id
        WHERE e.order_id = ${orderId} AND ledger_line_remaining(e.id) <> 0
          AND e.reverses_entry_id IS NULL
      `;
      const ids = Object.fromEntries(rows.map(({ line, id }) => [line, id]));
      const whose: Record<string, [string, string | null]> = {
        ...{ maya: ['creator', maya.creatorId], bo: ['creator', bo.creatorId] },
        ...{ platform: ['platform', null], company: ['company_cost', null] },
        publisher: ['publisher', rows[0]?.publisher ?? null],
      };
      await sales.app.begin(async (tx) => {
        if (to) {
          const signs = to === 'fraud' ? ['software'] : null;
          await tx`
            SELECT correct_attribution(${orderId}, ${to}, ${signs}::text[], 'why', ${founderId})
          `;
        }
        const [group] = await tx<{ id: string }[]>`
          INSERT INTO ledger_entry_groups (idempotency_key, kind, order_id)
          VALUES (${`correction:${orderId}`}, 'correction', ${orderId}) RETURNING id
        `;
        let commission: string | null = null;
        for (const [position, [line, account, cents, reverses]] of lines(ids).entries()) {
          const [type, id] = whose[account] ?? ['', null];
          const entries: { id: string }[] = await tx<{ id: string }[]>`
            INSERT INTO ledger_entries (entry_group_id, position, order_id, account_type, account_id,
              line, amount_cents, reverses_entry_id, source_entry_id, available_at)
            VALUES (${group?.id ?? ''}, ${position}, ${orderId}, ${type}, ${id}, ${line}, ${cents},
              ${reverses ?? null}, ${line === 'referral' ? commission : null}, ${sales.now})
            RETURNING id
          `;
          if (line === 'commission') commission = entries[0]?.id ?? null;
        }
      });
    };
    const taken = (ids: Record<string, string>): [string, string, number, string?][] => [
      ['reversal', 'platform', -127, ids.platform_share],
      ['reversal', 'publisher', -2413, ids.publisher_share],
    ];

    it('all that stands is taken back, and the whole N is shared anew', async () => {
      const order = await ownPurchase();
      const right: [string, string, number][] = [
        ['commission', 'maya', 762],
        ['referral', 'bo', 127],
        ['platform_share', 'platform', 0],
        ['publisher_share', 'publisher', 1651],
      ];
      const wrong: [
        string,
        (ids: Record<string, string>) => [string, string, number, string?][],
      ][] = [
        ['takes back every line', (ids) => [...taken(ids).slice(1), ...right]],
        [
          'shares all of the order',
          (ids) => [...taken(ids), ...right.slice(0, 3), ['publisher_share', 'publisher', 1650]],
        ],
        ['post its correction', (ids) => [...taken(ids), ...right.slice(2)]],
        [
          'the creator whose code',
          (ids) => [...taken(ids), ['commission', 'bo', 762], ...right.slice(2)],
        ],
        [
          "to the streamer's referrer",
          (ids) => [
            ...taken(ids),
            ...right.slice(0, 1),
            ...right.slice(2, 3),
            ['publisher_share', 'publisher', 1778],
          ],
        ],
        [
          'gives the platform nothing',
          (ids) => [
            ...taken(ids),
            ...right.slice(0, 2),
            ['platform_share', 'platform', 1],
            ['publisher_share', 'publisher', 1650],
          ],
        ],
        [
          'gives the boost back that the order had',
          (ids) => [
            ...taken(ids),
            ...right.slice(0, 3),
            ['publisher_share', 'publisher', 1143],
            ['boost', 'maya', 508],
          ],
        ],
        [
          'cannot hold these lines',
          (ids) => [...taken(ids), ...right, ['unreturned_fee', 'company', 0]],
        ],
      ];
      for (const [why, lines] of wrong) {
        await expect(posts(order, 'credited', lines), why).rejects.toThrow(why);
      }
      await expect(posts(order, null, (ids) => [...taken(ids), ...right])).rejects.toThrow(
        'no commission line',
      );
      expect(await sums(order)).toEqual(NOBODY);
      await posts(order, 'credited', (ids) => [...taken(ids), ...right]);
      expect(await sums(order)).toEqual(CREDITED);
      // A sale that is theirs is not shared a second time.
      await expect(
        posts(order, null, (ids) => [
          ['reversal', 'maya', -762, ids.commission],
          ['referral_reversal', 'bo', -127, ids.referral],
          ['reversal', 'publisher', -1651, ids.publisher_share],
          ...right,
        ]),
      ).rejects.toThrow(/changes whether the streamer earns|duplicate key/);
    });

    it('only after a founder’s record, and a share that was paid is not paid again', async () => {
      const order = await sales.sale({ code: maya.code });
      sales.later(20);
      await payOut(sales.sql, bo.creatorId, [await lineOf(order, 'referral')]);
      await found(order);
      const again = (ids: Record<string, string>): [string, string, number, string?][] => [
        ...taken(ids),
        ['commission', 'maya', 762],
        ['referral', 'bo', 127],
        ['platform_share', 'platform', 0],
        ['publisher_share', 'publisher', 1651],
      ];
      // The publisher and the platform have two lines each by now, so the ones that stand are named.
      const standing = await sales.sql<{ id: string; line: string; cents: string }[]>`
        SELECT id, line, ledger_line_remaining(id) AS cents FROM ledger_entries
        WHERE order_id = ${order.orderId} AND reverses_entry_id IS NULL
          AND ledger_line_remaining(id) <> 0
      `;
      const reversals = standing.map(({ id, line, cents }): [string, string, number, string] => [
        ...(['reversal', line === 'platform_share' ? 'platform' : 'publisher'] as const),
        ...([-Number(cents), id] as const),
      ]);
      await expect(
        posts(order, 'credited', (ids) => [...reversals, ...again(ids).slice(2)]),
      ).rejects.toThrow('was paid this share before');
      const [borne] = await sales.sql<{ id: string }[]>`
        SELECT id FROM ledger_entries
        WHERE order_id = ${order.orderId} AND line = 'referrer_absorbed'
      `;
      await expect(
        posts(order, 'credited', (ids) => [
          ...reversals,
          ...again(ids).slice(2, 3),
          ['platform_share', 'platform', 127],
          ['publisher_share', 'publisher', 1524],
          ['referrer_absorbed', 'company', 127, borne?.id],
        ]),
      ).rejects.toThrow('not given a second time');
      await credit(order);
      expect(await sums(order)).toEqual(CREDITED);
    });
  });

  describe('sales that a founder still looks into', () => {
    const states = async (order: SeededOrder) => {
      const { holds } = await balances(sales.app, maya.creatorId, sales.now);
      const [hold] = await sales.sql<{ action: string }[]>`
        SELECT action FROM hold_events WHERE order_id = ${order.orderId}
        ORDER BY created_at DESC, id DESC LIMIT 1
      `;
      return [hold?.action, ...holds.map(({ reason, cents }) => `${reason} ${cents}`)];
    };

    it('are held, and a flag in the queue sees to it that the review ends', async () => {
      const [one, two] = [
        await sales.sale({ code: maya.code }),
        await sales.sale({ code: maya.code }),
      ];
      sales.later(20);
      await holdSales(sales.app, change([one]));
      expect(await states(one)).toEqual(['place', 'fraud_review 762']);
      expect(await states(two)).toEqual([undefined, 'fraud_review 762']);
      const { items } = await openQueueItems(sales.sql);
      expect(items.filter(({ subject }) => subject === `creator:${maya.creatorId}`)).toMatchObject([
        { kind: 'fraud_flag', evidence: { facts: [{ value: { text: 'They wrote to us' } }] } },
      ]);
      await releaseSales(sales.app, change([one]));
      expect(await states(one)).toEqual(['release']);
      await expect(releaseSales(sales.app, change([one]))).rejects.toThrow('changed');
      const log = await listAuditRecords(sales.sql, { search: maya.creatorId });
      expect(log.map(({ action }) => action)).toEqual(['sale.release', 'sale.hold']);
    });

    it('are no longer held once they are taken back, or credited', async () => {
      const order = await sales.sale({ code: maya.code });
      sales.later(20);
      await holdSales(sales.app, change([order]));
      await take('stolen_card', order);
      expect(await states(order)).toEqual(['release']);
      await expect(holdSales(sales.app, change([order]))).rejects.toThrow('changed');
    });
  });
});
