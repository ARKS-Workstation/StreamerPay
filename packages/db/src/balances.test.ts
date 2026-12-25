import { randomUUID } from 'node:crypto';

import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import {
  acceptFewBuyers,
  type Balances,
  balances,
  LINE_STATES,
  lineStates,
  payableLines,
} from './balances';
import { sameBuyer } from './buyers';
import { seedOrder, type SeededOrder } from './fixtures';
import { placeHold, releaseHold } from './holds';
import { insertEntryGroup, type NewLedgerLine } from './ledger';
import type { HoldReason } from './schema/ledger';
import {
  asApp,
  payOut,
  recordReferralVoid,
  seedCreator,
  useMigratedDatabase,
} from './test-helpers';

const DAY = 86_400_000;
const NOW = new Date('2027-03-10T12:00:00Z');
const daysAgo = (days: number, at = NOW) => new Date(at.getTime() - days * DAY);

interface Streamer {
  creatorId: string;
  userId: string;
  code: string;
  /** Who invited them. */
  inviter?: Streamer;
}

interface Sale extends SeededOrder {
  streamer: Streamer;
  /** The streamer's commission line. */
  commission: string;
  /** The inviter's line of it. */
  referral: string | null;
}

/** What a streamer's money comes to, with nothing in any state that is not named. */
const money = (some: Partial<Balances> = {}) => ({
  pendingCents: 0n,
  clearedCents: 0n,
  heldCents: 0n,
  reservedCents: 0n,
  inPayoutCents: 0n,
  paidCents: 0n,
  reversedCents: 0n,
  holds: [],
  ...some,
});

/** The ledger as the money handlers write it, on the tests' own clock. */
function books(sql: () => postgres.Sql) {
  let made = 0;

  async function streamer(inviter?: Streamer): Promise<Streamer> {
    made += 1;
    const code = `S${made}${randomUUID().slice(0, 6).toUpperCase()}`;
    // A referral is written in the transaction that creates the recruit's account (plan 12.1).
    const account = await sql().begin(async (tx) => {
      const { creatorId, userId } = await seedCreator(tx, code.toLowerCase());
      if (inviter) {
        await tx`
          INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
          VALUES (${creatorId}, ${inviter.creatorId}, 'invite_link')
        `;
      }
      return { creatorId, userId };
    });
    await sql()`
      INSERT INTO creator_codes (creator_id, code, is_primary) VALUES (${account.creatorId}, ${code}, true)
    `;
    return { ...account, code, ...(inviter ? { inviter } : {}) };
  }

  const post = (
    kind: 'sale' | 'boost' | 'refund' | 'refund_failed',
    orderId: string,
    lines: NewLedgerLine[],
  ) =>
    sql().begin((tx) =>
      insertEntryGroup(tx, { key: `${kind}:${randomUUID()}`, kind, orderId, lines }),
    );

  /** A sale that was paid so many days ago; it clears 14 days after that. */
  async function sale(
    by: Streamer,
    paidDaysAgo: number,
    {
      cents = 762n,
      ...order
    }: { cents?: bigint } & Omit<Parameters<typeof seedOrder>[1] & object, 'code' | 'at'> = {},
  ): Promise<Sale> {
    const at = daysAgo(paidDaysAgo);
    const seeded = await seedOrder(sql(), { feeCents: 0n, ...order, code: by.code, at });
    const [amounts] = await sql()<{ n: string; publisher: string }[]>`
      SELECT o.n_cents::text AS n, g.publisher_id AS publisher
      FROM orders o JOIN games g ON g.id = o.game_id WHERE o.id = ${seeded.orderId}
    `;
    const n = BigInt(amounts?.n ?? '0');
    const availableAt = new Date(at.getTime() + 14 * DAY);
    const { entries } = await post('sale', seeded.orderId, [
      {
        ...{ accountType: 'creator', accountId: by.creatorId, line: 'commission' },
        ...{ amountCents: cents, availableAt },
      } as NewLedgerLine,
      ...(by.inviter
        ? [
            {
              ...{ accountType: 'creator', accountId: by.inviter.creatorId, line: 'referral' },
              ...{ amountCents: 5n, availableAt, sourceIndex: 0 },
            } as NewLedgerLine,
          ]
        : []),
      {
        ...{ accountType: 'platform', line: 'platform_share', availableAt },
        amountCents: by.inviter ? 0n : 5n,
      } as NewLedgerLine,
      {
        ...{ accountType: 'publisher', accountId: amounts?.publisher, line: 'publisher_share' },
        ...{ amountCents: n - cents - 5n, availableAt },
      } as NewLedgerLine,
    ]);
    return {
      ...seeded,
      streamer: by,
      commission: entries[0]?.id ?? '',
      referral: by.inviter ? (entries[1]?.id ?? '') : null,
    };
  }

  /** The boost of a cleared sale (plan 5.3); the streamer's line of it. */
  async function boost(of: Sale, slot: number, cents = 508n): Promise<string> {
    return sql().begin(async (tx) => {
      const [publisher] = await tx<{ id: string }[]>`
        SELECT publisher_id AS id FROM games WHERE id = ${of.gameId}
      `;
      const { groupId, entries } = await insertEntryGroup(tx, {
        key: `boost:${of.orderId}`,
        kind: 'boost',
        orderId: of.orderId,
        lines: [
          {
            ...{ accountType: 'creator', accountId: of.streamer.creatorId, line: 'boost' },
            ...{ amountCents: cents, availableAt: daysAgo(0.01) },
          } as NewLedgerLine,
          {
            ...{ accountType: 'publisher', accountId: publisher?.id, line: 'publisher_share' },
            ...{ amountCents: -cents, availableAt: daysAgo(0.01) },
          } as NewLedgerLine,
        ],
      });
      await tx`
        INSERT INTO creator_boosts (creator_id, slot, order_id, entry_group_id)
        VALUES (${of.streamer.creatorId}, ${slot}, ${of.orderId}, ${groupId})
      `;
      return entries[0]?.id ?? '';
    });
  }

  /**
   * A full refund some days ago (plan 5.5): every line that stands is reversed on the later of then
   * and its own date, and an inviter who was paid keeps theirs. Gives the lines it wrote.
   */
  async function refund(of: Sale, refundedDaysAgo = 0) {
    const at = daysAgo(refundedDaysAgo);
    const standing = await sql()<
      {
        id: string;
        line: string;
        account_type: 'creator' | 'publisher' | 'platform';
        account_id: string | null;
        available_at: Date;
        remaining: string;
        gone: boolean;
      }[]
    >`
      SELECT e.id, e.line, e.account_type, e.account_id, e.available_at, x.remaining::text,
        EXISTS (SELECT FROM payout_items i JOIN payouts p ON p.id = i.payout_id
                WHERE i.ledger_entry_id = e.id AND p.status IN ('exported', 'paid')) AS gone
      FROM ledger_order_originals(${of.orderId}) x JOIN ledger_entries e ON e.id = x.entry_id
    `;
    const { entries } = await post(
      'refund',
      of.orderId,
      standing.map((e): NewLedgerLine => {
        const absorbed = e.line === 'referral' && e.gone;
        return {
          accountType: absorbed ? 'company_cost' : e.account_type,
          ...(e.account_id && !absorbed ? { accountId: e.account_id } : {}),
          line: absorbed
            ? 'referrer_absorbed'
            : e.line === 'referral'
              ? 'referral_reversal'
              : 'reversal',
          amountCents: -BigInt(e.remaining),
          availableAt: new Date(Math.max(at.getTime(), e.available_at.getTime())),
          reversesEntryId: e.id,
        };
      }),
    );
    return entries;
  }

  /** The refund did not reach the buyer (plan 5.5 step 5): what it took is put back. */
  const refundFailed = async (
    of: Sale,
    taken: Awaited<ReturnType<typeof refund>>,
    failedDaysAgo = 0,
  ) =>
    (
      await post(
        'refund_failed',
        of.orderId,
        taken.map((e): NewLedgerLine => {
          const at = daysAgo(failedDaysAgo).getTime();
          return {
            accountType: e.accountType,
            ...(e.accountId ? { accountId: e.accountId } : {}),
            line: e.line,
            amountCents: -e.amountCents,
            availableAt: new Date(Math.max(at, e.availableAt.getTime())),
            reversesEntryId: e.id,
          };
        }),
      )
    ).entries;

  /** What the identity check found about a recruit and who invited them (M2.22). */
  const checked = (
    recruit: Streamer,
    result: 'passed' | 'soft' | 'hard',
    {
      matches = [],
      actor = 'system:referral-check',
      at = NOW,
      inviter = recruit.inviter,
    }: { matches?: string[]; actor?: string; at?: Date; inviter?: Streamer } = {},
  ) =>
    sql()`
      INSERT INTO referral_checks (referred_creator_id, referrer_creator_id, result, matches, actor, created_at)
      VALUES (${recruit.creatorId}, ${inviter?.creatorId ?? ''}, ${result}, ${matches}, ${actor}, ${at})
    `;

  const change = (reason: HoldReason, at = NOW) => ({ reason, actor: 'system:test', now: at });
  const hold = (of: Parameters<typeof placeHold>[1], reason: HoldReason, at = NOW) =>
    sql().begin((tx) => placeHold(tx, of, change(reason, at)));
  const release = (of: Parameters<typeof placeHold>[1], reason: HoldReason, at = NOW) =>
    sql().begin((tx) => releaseHold(tx, of, change(reason, at)));

  /** Three old sales of other buyers, so that the first payout's rules are met. */
  const enoughSales = async (by: Streamer, cents = 762n) => [
    await sale(by, 40, { cents }),
    await sale(by, 41, { cents }),
    await sale(by, 42, { cents }),
  ];

  /** A streamer who was paid once, for three old sales. */
  async function paidStreamer() {
    const by = await streamer();
    const sales = await enoughSales(by);
    await payOut(
      sql(),
      by.creatorId,
      sales.map(({ commission }) => commission),
    );
    return { by, sales, paidCents: 3n * 762n };
  }

  return {
    ...{ streamer, sale, boost, refund, refundFailed, checked, hold, release },
    ...{ enoughSales, paidStreamer },
  };
}

describe('balance states (plan 5.6)', () => {
  const db = useMigratedDatabase();
  const book = books(() => db.sql);
  const of = async (who: Streamer, at = NOW) => {
    const { firstPayout, ...rest } = await balances(db.sql, who.creatorId, at);
    void firstPayout;
    return rest;
  };
  /** The state of each of some lines. */
  const states = async (who: Streamer, ids: readonly string[], at = NOW) => {
    const { lines } = await lineStates(db.sql, who.creatorId, at);
    const rows = await db.sql<{ id: string; state: string }[]>`
      WITH ${lines} SELECT id, state FROM line_states
    `;
    return ids.map((id) => rows.find((row) => row.id === id)?.state);
  };

  it('are all empty for a streamer without a sale', async () => {
    const maya = await book.streamer();
    expect(await balances(db.sql, maya.creatorId, NOW)).toEqual({
      ...money(),
      firstPayout: { buyers: 0, byHand: false },
    });
    await expect(balances(db.sql, randomUUID(), NOW)).rejects.toThrow('no such creator');
  });

  it('Pending: a sale in its refund window, until the moment that it ends', async () => {
    const { by, paidCents } = await book.paidStreamer();
    await book.sale(by, 13);
    expect(await of(by)).toEqual(money({ pendingCents: 762n, paidCents }));
    expect(await of(by, daysAgo(-1))).toEqual(money({ clearedCents: 762n, paidCents }));
    expect(await of(by, new Date(daysAgo(-1).getTime() - 1))).toMatchObject({ pendingCents: 762n });
  });

  it('Cleared: past its window, with its boost', async () => {
    const { by, sales, paidCents } = await book.paidStreamer();
    const sold = await book.sale(by, 14);
    const boost = await book.boost(sold, 1);
    expect(await states(by, [sold.commission, boost])).toEqual(['cleared', 'cleared']);
    expect(await of(by)).toEqual(money({ clearedCents: 762n + 508n, paidCents }));
    // The sales they were paid for stay paid.
    expect(
      await states(
        by,
        sales.map((s) => s.commission),
      ),
    ).toEqual(['paid', 'paid', 'paid']);
  });

  it('Reserved: cleared, but younger than 30 days or from fewer than 3 buyers', async () => {
    const maya = await book.streamer();
    const old = await book.sale(maya, 30);
    const older = await book.sale(maya, 45);
    const young = await book.sale(maya, 29);
    const pending = await book.sale(maya, 2);
    // Two buyers of old sales are too few, so even those cannot be paid out.
    expect(await of(maya)).toEqual(money({ reservedCents: 3n * 762n, pendingCents: 762n }));
    const third = await book.sale(maya, 31);
    const ids = [old, older, third, young, pending].map((s) => s.commission);
    expect(await states(maya, ids)).toEqual([
      ...['cleared', 'cleared', 'cleared'],
      ...['reserved', 'pending'],
    ]);
    expect(await balances(db.sql, maya.creatorId, NOW)).toEqual({
      ...money({ clearedCents: 3n * 762n, reservedCents: 762n, pendingCents: 762n }),
      firstPayout: { buyers: 3, byHand: false },
    });
    // A day later the young one is old enough.
    expect(await states(maya, [young.commission], daysAgo(-1))).toEqual(['cleared']);
  });

  it('Reserved is gone after the first payout, for a sale of any age and any buyer', async () => {
    const { by, sales, paidCents } = await book.paidStreamer();
    await book.sale(by, 15, {
      buyer: { userId: sales[0]?.buyerUserId ?? '' },
      game: 'cozy',
      cents: 100n,
    });
    expect(await balances(db.sql, by.creatorId, NOW)).toEqual({
      ...money({ clearedCents: 100n, paidCents }),
      firstPayout: null,
    });
  });

  it('In payout: from the founder’s approval until the bank confirms the transfer', async () => {
    const all = 3n * 762n;
    for (const [to, expected] of [
      ['draft', money({ clearedCents: all })],
      ['approved', money({ inPayoutCents: all })],
      ['exported', money({ inPayoutCents: all })],
      ['paid', money({ paidCents: all })],
      // The bank sent it back, so it goes with the next one (7.3).
      ['failed', money({ clearedCents: all })],
    ] as const) {
      const maya = await book.streamer();
      const sales = await book.enoughSales(maya);
      await payOut(
        db.sql,
        maya.creatorId,
        sales.map((s) => s.commission),
        { to },
      );
      expect({ to, ...(await of(maya)) }).toEqual({ to, ...expected });
      const { firstPayout } = await balances(db.sql, maya.creatorId, NOW);
      expect({ to, first: firstPayout !== null }).toEqual({ to, first: to !== 'paid' });
    }
  });

  describe('Reversed', () => {
    it('a refund in the window, or before a payout, comes to nothing', async () => {
      const { by, paidCents } = await book.paidStreamer();
      const pending = await book.sale(by, 3);
      const cleared = await book.sale(by, 20);
      const boost = await book.boost(cleared, 1);
      const taken = [...(await book.refund(pending)), ...(await book.refund(cleared))]
        .filter(({ accountType }) => accountType === 'creator')
        .map(({ id }) => id);
      expect(taken).toHaveLength(3);
      const lines = [pending.commission, cleared.commission, boost, ...taken];
      expect(new Set(await states(by, lines))).toEqual(new Set(['reversed']));
      expect(await of(by)).toEqual(money({ reversedCents: 2n * 762n + 508n, paidCents }));
    });

    it('is undone when the refund fails: the sale is where it would have been', async () => {
      const { by, paidCents } = await book.paidStreamer();
      const pending = await book.sale(by, 3);
      const cleared = await book.sale(by, 20);
      await book.refundFailed(pending, await book.refund(pending));
      await book.refundFailed(cleared, await book.refund(cleared));
      expect(await of(by)).toEqual(money({ pendingCents: 762n, clearedCents: 762n, paidCents }));
    });

    it('a refund while the payout is a draft', async () => {
      const maya = await book.streamer();
      const [one, two, three] = await book.enoughSales(maya);
      const ids = [one, two, three].map((s) => s?.commission ?? '');
      await payOut(db.sql, maya.creatorId, ids, { to: 'draft' });
      if (one) await book.refund(one);
      // One sale less, and so one buyer less.
      expect(await of(maya)).toEqual(money({ reservedCents: 2n * 762n, reversedCents: 762n }));
    });
  });

  describe('a balance below zero', () => {
    it('is a refund of a sale that was paid out, until the next sales make up for it', async () => {
      const { by, sales, paidCents } = await book.paidStreamer();
      const [paid] = sales;
      if (!paid) throw new Error('no sale');
      const [taken] = (await book.refund(paid)).filter((e) => e.accountType === 'creator');
      expect(await states(by, [paid.commission, taken?.id ?? ''])).toEqual(['paid', 'cleared']);
      expect(await of(by)).toEqual(money({ clearedCents: -762n, paidCents }));

      // A pending sale does not count yet; a cleared one does.
      await book.sale(by, 1);
      expect(await of(by)).toMatchObject({ clearedCents: -762n, pendingCents: 762n });
      await book.sale(by, 20, { cents: 1000n });
      expect(await of(by)).toMatchObject({ clearedCents: 238n, pendingCents: 762n });
    });

    it('is put right by a refund that failed, before and after it was made up for', async () => {
      const { by, sales, paidCents } = await book.paidStreamer();
      const [one, two] = sales;
      if (!one || !two) throw new Error('no sales');
      const takenOne = await book.refund(one);
      const takenTwo = await book.refund(two);
      expect(await of(by)).toMatchObject({ clearedCents: -2n * 762n });
      await book.refundFailed(one, takenOne);
      expect(await of(by)).toEqual(money({ clearedCents: -762n, paidCents }));

      // The other one was made up for in a payout, so what is put back is theirs again.
      const more = await book.sale(by, 25, { cents: 2000n });
      const [reversal] = takenTwo.filter((e) => e.accountType === 'creator');
      await payOut(db.sql, by.creatorId, [more.commission, reversal?.id ?? '']);
      expect(await of(by)).toEqual(money({ paidCents: paidCents + 2000n - 762n }));
      await book.refundFailed(two, takenTwo);
      expect(await of(by)).toEqual(
        money({ clearedCents: 762n, paidCents: paidCents + 2000n - 762n }),
      );
    });

    it('comes off at once when a sale of a payout on its way is refunded', async () => {
      const maya = await book.streamer();
      const sales = await book.enoughSales(maya);
      await payOut(
        db.sql,
        maya.creatorId,
        sales.map((s) => s.commission),
        { to: 'exported' },
      );
      if (sales[0]) await book.refund(sales[0]);
      // Their first payout is not confirmed yet, so a young sale is still reserved.
      await book.sale(maya, 20);
      expect(await of(maya)).toEqual(
        money({ inPayoutCents: 3n * 762n, clearedCents: -762n, reservedCents: 762n }),
      );
    });
  });

  describe('Held', () => {
    it('an order holds once its window is over, with the reason and since when', async () => {
      const { by, paidCents } = await book.paidStreamer();
      const risky = await book.sale(by, 14);
      await book.sale(by, 15);
      await book.hold({ orderId: risky.orderId }, 'radar_elevated', daysAgo(14));
      expect(await of(by, daysAgo(0.5))).toMatchObject({ pendingCents: 762n, holds: [] });
      expect(await of(by)).toEqual(
        money({
          ...{ heldCents: 762n, clearedCents: 762n, paidCents },
          holds: [{ reason: 'radar_elevated', since: daysAgo(14), cents: 762n }],
        }),
      );
      await book.release({ orderId: risky.orderId }, 'radar_elevated');
      expect(await of(by)).toEqual(money({ clearedCents: 2n * 762n, paidCents }));
    });

    it('is over when the last reason is, and says the one that began first', async () => {
      const { by } = await book.paidStreamer();
      const sold = await book.sale(by, 20);
      const order = { orderId: sold.orderId };
      await book.hold(order, 'partial_refund', daysAgo(3));
      await book.hold(order, 'radar_elevated', daysAgo(20));
      await book.hold({ entryId: sold.commission }, 'fraud_review', daysAgo(2));
      const reasons = async () => (await of(by)).holds.map(({ reason }) => reason);
      expect(await reasons()).toEqual(['radar_elevated']);
      await book.release(order, 'radar_elevated');
      expect(await reasons()).toEqual(['partial_refund']);
      await book.release(order, 'partial_refund');
      expect(await reasons()).toEqual(['fraud_review']);
      await book.release({ entryId: sold.commission }, 'fraud_review');
      expect(await of(by)).toMatchObject({ heldCents: 0n, clearedCents: 762n, holds: [] });
    });

    it('covers what it names: an order, one streamer’s lines of it, or one line', async () => {
      const inviter = await book.streamer();
      const recruit = await book.streamer(inviter);
      const sold = await book.sale(recruit, 40);
      const other = await book.sale(recruit, 40);
      await book.checked(recruit, 'passed');
      const held = async () => [(await of(recruit)).heldCents, (await of(inviter)).heldCents];
      const { orderId } = sold;
      for (const [subject, expected] of [
        [{ orderId }, [762n, 5n]],
        [{ orderId, creatorId: recruit.creatorId }, [762n, 0n]],
        [{ orderId, creatorId: inviter.creatorId }, [0n, 5n]],
        [{ entryId: sold.commission }, [762n, 0n]],
        [{ entryId: other.referral ?? '' }, [0n, 5n]],
        [{ creatorId: inviter.creatorId }, [0n, 10n]],
      ] as const) {
        await book.hold(subject, 'fraud_review');
        expect({ subject, held: await held() }).toEqual({ subject, held: expected });
        await book.release(subject, 'fraud_review');
        expect(await held()).toEqual([0n, 0n]);
      }
    });

    it('a hold on payouts holds what the next one would come to', async () => {
      const { by, sales, paidCents } = await book.paidStreamer();
      if (sales[0]) await book.refund(sales[0]);
      await book.sale(by, 20, { cents: 2000n });
      const pending = await book.sale(by, 2);
      await book.hold({ creatorId: by.creatorId }, 'bank_change', daysAgo(1));
      // The refund comes off what is held, so nothing looks like a debt.
      expect(await of(by)).toEqual(
        money({
          ...{ heldCents: 2000n - 762n, pendingCents: 762n, paidCents },
          holds: [{ reason: 'bank_change', since: daysAgo(1), cents: 2000n - 762n }],
        }),
      );
      expect(await states(by, [pending.commission])).toEqual(['pending']);
      // An order's own hold keeps its own reason.
      const risky = await book.sale(by, 15, { cents: 300n });
      await book.hold({ orderId: risky.orderId }, 'radar_elevated', daysAgo(15));
      expect((await of(by)).holds).toEqual([
        { reason: 'radar_elevated', since: daysAgo(15), cents: 300n },
        { reason: 'bank_change', since: daysAgo(1), cents: 2000n - 762n },
      ]);
    });

    it('a hold on payouts leaves a balance below zero as it is', async () => {
      const { by, sales, paidCents } = await book.paidStreamer();
      if (sales[0]) await book.refund(sales[0]);
      await book.hold({ creatorId: by.creatorId }, 'dispute_rate');
      expect(await of(by)).toEqual(money({ clearedCents: -762n, paidCents }));
    });

    it('comes before Reserved, and does not hold a reversal of a paid sale', async () => {
      const maya = await book.streamer();
      const young = await book.sale(maya, 20);
      await book.hold({ orderId: young.orderId }, 'partial_dispute');
      expect(await of(maya)).toMatchObject({ heldCents: 762n, reservedCents: 0n });

      const { by, sales } = await book.paidStreamer();
      const [paid] = sales;
      if (!paid) throw new Error('no sale');
      await book.hold({ orderId: paid.orderId }, 'partial_refund');
      expect(await of(by)).toMatchObject({ heldCents: 0n });
      await book.refund(paid);
      expect(await of(by)).toMatchObject({ heldCents: 0n, clearedCents: -762n });
    });
  });

  describe('a referral share (plan 5.6, 12.3)', () => {
    /** An inviter who was paid before, and a recruit with one sale. */
    async function invited(paidDaysAgo: number) {
      const { by: inviter, paidCents } = await book.paidStreamer();
      const recruit = await book.streamer(inviter);
      return { inviter, recruit, paidCents, sold: await book.sale(recruit, paidDaysAgo) };
    }

    it('is pending with its sale, then held until the two are known to be two people', async () => {
      const { inviter, recruit, paidCents } = await invited(14);
      expect(await of(inviter, daysAgo(1))).toEqual(money({ pendingCents: 5n, paidCents }));
      const waits = money({
        ...{ heldCents: 5n, paidCents },
        holds: [{ reason: 'referral_check', since: NOW, cents: 5n }],
      });
      // Nobody checked yet.
      expect(await of(inviter)).toEqual(waits);
      await book.checked(recruit, 'soft', { matches: ['ip'], at: daysAgo(3) });
      expect(await of(inviter)).toEqual(waits);
      // A founder looks at the match, and it is a family.
      const founder = `founder:${randomUUID()}`;
      await book.checked(recruit, 'passed', { matches: ['ip'], actor: founder, at: daysAgo(2) });
      expect(await of(inviter)).toEqual(money({ clearedCents: 5n, paidCents }));
      // The next check finds one bank account behind both.
      await book.checked(recruit, 'hard', { matches: ['bank_account'], at: daysAgo(1) });
      expect(await of(inviter)).toEqual(waits);
      // The recruit's own commission never waits for it (36.23).
      expect(await of(recruit)).toMatchObject({ heldCents: 0n, reservedCents: 762n });
    });

    it('goes by the check of its own recruit and inviter', async () => {
      const { inviter, recruit, paidCents } = await invited(40);
      const second = await book.streamer(inviter);
      await book.sale(second, 40);
      await book.checked(second, 'passed');
      // Checked against somebody else: the referral was corrected since (T48).
      await book.checked(recruit, 'passed', { inviter: await book.streamer() });
      expect(await of(inviter)).toEqual(
        money({
          ...{ heldCents: 5n, clearedCents: 5n, paidCents },
          holds: [{ reason: 'referral_check', since: daysAgo(26), cents: 5n }],
        }),
      );
    });

    it('stays paid when the sale is refunded later: the company takes that (AT-14)', async () => {
      const { inviter, recruit, paidCents, sold } = await invited(40);
      await book.checked(recruit, 'passed');
      await payOut(db.sql, inviter.creatorId, [sold.referral ?? '']);
      await book.refund(sold);
      expect(await of(inviter)).toEqual(money({ paidCents: paidCents + 5n }));
      expect(await of(recruit)).toEqual(money({ reversedCents: 762n }));
    });

    it('comes to nothing when a founder voids it', async () => {
      const { inviter, recruit, paidCents, sold } = await invited(40);
      await recordReferralVoid(db.sql, recruit.creatorId);
      await db.sql.begin((tx) =>
        insertEntryGroup(tx, {
          key: `void:${sold.orderId}`,
          kind: 'void',
          orderId: sold.orderId,
          lines: [
            {
              ...{ accountType: 'creator', accountId: inviter.creatorId, line: 'void_transfer' },
              ...{ amountCents: -5n, availableAt: NOW, reversesEntryId: sold.referral ?? '' },
            } as NewLedgerLine,
            { accountType: 'platform', line: 'void_transfer', amountCents: 5n, availableAt: NOW },
          ],
        }),
      );
      expect(await of(inviter)).toEqual(money({ reversedCents: 5n, paidCents }));
    });

    it('counts toward the first payout by the sale and the buyer that it comes from', async () => {
      const inviter = await book.streamer();
      const recruit = await book.streamer(inviter);
      await book.checked(recruit, 'passed');
      await book.sale(recruit, 40);
      await book.sale(recruit, 35);
      await book.sale(inviter, 33);
      await book.sale(recruit, 20);
      expect(await balances(db.sql, inviter.creatorId, NOW)).toEqual({
        ...money({ clearedCents: 762n + 10n, reservedCents: 5n }),
        firstPayout: { buyers: 3, byHand: false },
      });
    });
  });

  it('agree with the plan’s table, line by line, whatever happened', async () => {
    let seed = 20_270_310;
    /** The same numbers on every run: 0 to n - 1. */
    const roll = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * n);
    };
    const pick = <T>(list: readonly T[]): T => {
      const one = list[roll(list.length)];
      if (one === undefined) throw new Error('nothing to pick from');
      return one;
    };
    const seen = new Set<string>();
    for (let world = 0; world < 12; world += 1) {
      const inviter = await book.streamer();
      const recruit = await book.streamer(inviter);
      const both = [inviter, recruit];
      const sales: Sale[] = [];
      const refunds = new Map<Sale, Awaited<ReturnType<typeof book.refund>>>();
      const steps: Record<string, () => Promise<unknown>> = {
        sale: async () =>
          sales.push(
            await book.sale(pick(both), pick([2, 13, 14, 20, 29, 30, 31, 50]), {
              cents: BigInt(100 + roll(1500)),
              cardFingerprint: pick(['card-a', 'card-b', randomUUID()]) + world,
            }),
          ),
        refund: async () => {
          const open = sales.filter((s) => !refunds.has(s));
          if (open.length > 0) {
            const one = pick(open);
            refunds.set(one, await book.refund(one, pick([0, 1, 10])));
          }
        },
        refundFails: async () => {
          const [last] = [...refunds].slice(-1);
          if (last && last[1].length > 0) {
            await book.refundFailed(last[0], last[1]);
            refunds.set(last[0], []);
          }
        },
        hold: async () => {
          const one = pick(sales.length > 0 ? sales : [await book.sale(recruit, 20)]);
          const who = pick(both);
          await book.hold(
            pick([
              { orderId: one.orderId },
              { orderId: one.orderId, creatorId: who.creatorId },
              { entryId: one.commission },
              { creatorId: who.creatorId },
            ]),
            'fraud_review',
          );
        },
        release: async () => {
          const [last] = await db.sql<
            { entry: string | null; order: string | null; creator: string | null }[]
          >`
            SELECT ledger_entry_id AS entry, order_id AS order, creator_id AS creator
            FROM hold_events ORDER BY id DESC LIMIT 1
          `;
          if (last) {
            await book.release(
              {
                ...(last.entry ? { entryId: last.entry } : {}),
                ...(last.order ? { orderId: last.order } : {}),
                ...(last.creator ? { creatorId: last.creator } : {}),
              } as Parameters<typeof placeHold>[1],
              'fraud_review',
            );
          }
        },
        check: () =>
          pick([
            () => book.checked(recruit, 'passed', { at: new Date(Date.now()) }),
            () => book.checked(recruit, 'soft', { matches: ['ip'], at: new Date(Date.now()) }),
          ])(),
        payout: async () => {
          const who = pick(both);
          const { lines } = await lineStates(db.sql, who.creatorId, NOW);
          const cleared = await db.sql<{ id: string; cents: string }[]>`
            WITH ${lines} SELECT id, amount_cents::text AS cents FROM line_states
            WHERE state = 'cleared' AND NOT EXISTS (
              SELECT FROM payout_items i WHERE i.ledger_entry_id = line_states.id AND i.released_at IS NULL)
          `;
          const cents = cleared.reduce((sum, row) => sum + BigInt(row.cents), 0n);
          if (cents <= 0n) return;
          const to = pick(['draft', 'approved', 'exported', 'paid', 'paid', 'failed'] as const);
          await payOut(
            db.sql,
            who.creatorId,
            cleared.map((row) => row.id),
            { to },
          );
        },
      };
      for (let step = 0; step < 26; step += 1) {
        await pick([
          ...[steps.sale, steps.sale, steps.sale, steps.refund, steps.refundFails, steps.hold],
          ...[steps.release, steps.check, steps.payout, steps.payout],
        ])?.();
        if (step % 5 !== 4 && step !== 25) continue;
        for (const who of both) {
          const expected = await byHand(db.sql, who.creatorId, NOW);
          const { lines } = await lineStates(db.sql, who.creatorId, NOW);
          const rows = await db.sql<{ id: string; state: string }[]>`
            WITH ${lines} SELECT id, state FROM line_states
          `;
          const found = Object.fromEntries(rows.map((row) => [row.id, row.state]));
          expect({ world, step, found }).toEqual({ world, step, found: expected });
          for (const { state } of rows) seen.add(state);

          const sums = await balances(db.sql, who.creatorId, NOW);
          const [account] = await db.sql<{ cents: string }[]>`
            SELECT coalesce(sum(amount_cents), 0)::text AS cents FROM ledger_entries
            WHERE account_type = 'creator' AND account_id = ${who.creatorId}
          `;
          expect(
            sums.pendingCents +
              sums.clearedCents +
              sums.heldCents +
              sums.reservedCents +
              sums.inPayoutCents +
              sums.paidCents,
          ).toBe(BigInt(account?.cents ?? '0'));
          expect(sums.holds.reduce((sum, { cents }) => sum + cents, 0n)).toBe(sums.heldCents);
        }
      }
    }
    // The histories were varied enough to meet every state.
    expect([...seen].sort()).toEqual([...LINE_STATES].sort());
  }, 240_000);
});

/**
 * The plan's table (5.6) worked out the slow way, one line at a time, to compare the query with:
 * each line's state by its ID.
 */
async function byHand(sql: postgres.Sql, creatorId: string, now: Date) {
  const lines = await sql<
    {
      id: string;
      line: string;
      amount: string;
      available: Date;
      reverses: string | null;
      order: string;
      paidAt: Date;
      buyer: string;
      card: string | null;
      recruit: string | null;
      payout: string | null;
      batch: string | null;
    }[]
  >`
    SELECT e.id, e.line, e.amount_cents::text AS amount, e.available_at AS available,
      e.reverses_entry_id AS reverses, e.order_id AS order, o.paid_at AS "paidAt",
      o.buyer_user_id AS buyer, o.card_fingerprint AS card, s.account_id AS recruit,
      p.status AS payout, b.status AS batch
    FROM ledger_entries e JOIN orders o ON o.id = e.order_id
    LEFT JOIN ledger_entries s ON s.id = e.source_entry_id
    LEFT JOIN payout_items i ON i.ledger_entry_id = e.id AND i.released_at IS NULL
    LEFT JOIN payouts p ON p.id = i.payout_id LEFT JOIN payout_batches b ON b.id = p.batch_id
    WHERE e.account_type = 'creator' AND e.account_id = ${creatorId}
  `;
  const events = await sql<
    { entry: string | null; order: string | null; creator: string | null; action: string }[]
  >`
    SELECT ledger_entry_id AS entry, order_id AS order, creator_id AS creator, action
    FROM hold_events ORDER BY created_at, id
  `;
  const checks = await sql<{ recruit: string; result: string }[]>`
    SELECT referred_creator_id AS recruit, result FROM referral_checks
    WHERE referrer_creator_id = ${creatorId} ORDER BY created_at, id
  `;
  const [payee] = await sql<{ paid: boolean }[]>`
    SELECT EXISTS (SELECT FROM payouts WHERE creator_id = ${creatorId} AND status = 'paid') AS paid
  `;

  const standing = new Map<string, (typeof events)[number]>();
  for (const event of events) {
    const key = `${event.entry} ${event.order} ${event.creator}`;
    if (event.action === 'place') standing.set(key, event);
    else standing.delete(key);
  }
  const holds = [...standing.values()];
  const out = (line: (typeof lines)[number]) =>
    line.payout === 'paid'
      ? 'paid'
      : line.payout === 'exported' || (line.payout === 'included' && line.batch === 'approved')
        ? 'in_payout'
        : null;
  const byId = new Map(lines.map((line) => [line.id, line]));
  const root = (line: (typeof lines)[number]): (typeof lines)[number] => {
    const back = line.reverses ? byId.get(line.reverses) : undefined;
    return back && out(back) === null ? root(back) : line;
  };

  const state: Record<string, string> = {};
  /** What stands together: the line, and what is left of it. */
  const groups = new Map<string, { root: (typeof lines)[number]; cents: bigint; ids: string[] }>();
  for (const line of lines) {
    const gone = out(line);
    if (gone !== null) {
      state[line.id] = gone;
      continue;
    }
    const top = root(line);
    const group = groups.get(top.id) ?? { root: top, cents: 0n, ids: [] };
    groups.set(top.id, group);
    group.cents += BigInt(line.amount);
    group.ids.push(line.id);
  }
  const month = now.getTime() - 30 * DAY;
  const natural = [...groups.values()].map((group) => {
    const { root: line, cents, ids } = group;
    const checked = checks.filter(({ recruit }) => recruit === line.recruit).at(-1)?.result;
    const held =
      holds.some((h) => h.entry === line.id) ||
      holds.some((h) => h.order === line.order && (h.creator ?? creatorId) === creatorId) ||
      (line.line === 'referral' && checked !== 'passed');
    let is = 'cleared';
    if (ids.length > 1 && cents === 0n) is = 'reversed';
    else if (line.available.getTime() > now.getTime()) is = 'pending';
    else if (cents > 0n && held) is = 'held';
    else if (cents > 0n && !payee?.paid && line.paidAt.getTime() > month) is = 'young';
    return { ...group, is };
  });
  // Different buyers of the old sales: here only the account and the card can be the same.
  const buyers: { buyer: string; card: string | null }[] = [];
  for (const { is, cents, root: line } of natural) {
    if (is !== 'cleared' || cents <= 0n) continue;
    if (!buyers.some((b) => b.buyer === line.buyer || b.card === line.card)) buyers.push(line);
  }
  const free = natural.filter(({ is }) => is === 'cleared' || is === 'young');
  const payoutsHeld =
    holds.some((h) => h.creator === creatorId && h.order === null && h.entry === null) &&
    free.reduce((sum, { cents }) => sum + cents, 0n) > 0n;
  for (const { is, cents, ids } of natural) {
    const few = !payee?.paid && buyers.length < 3 && cents > 0n;
    let final = is;
    if (is === 'young' || (is === 'cleared' && few)) final = 'reserved';
    if (payoutsHeld && (is === 'young' || is === 'cleared')) final = 'held';
    for (const id of ids) state[id] = final;
  }
  return state;
}

describe('what a payout takes (plan 7.1, M2b.5)', () => {
  const db = useMigratedDatabase();
  const book = books(() => db.sql);
  const payable = (who: Streamer, cutoff = NOW, ...earlier: Parameters<typeof payableLines>[3][]) =>
    payableLines(db.sql, who.creatorId, cutoff, ...earlier);
  const rollsOver = { amountCents: 0n, lines: [] };

  it('AT-16: $24.99 gives no first payout and rolls over, and $25.00 is paid', async () => {
    const maya = await book.streamer();
    await book.enoughSales(maya, 833n);
    expect(await payable(maya)).toEqual({
      ...rollsOver,
      ...{ first: true, clearedCents: 2499n, minimumCents: 2500n },
    });
    // One more cent, on another old sale.
    await book.sale(maya, 32, { cents: 1n });
    const next = await payable(maya);
    expect(next).toMatchObject({ amountCents: 2500n, first: true });
    expect(next.lines).toHaveLength(4);
  });

  it('AT-17: a sale 29 days old at the cutoff is Reserved, and paid in a later batch', async () => {
    const maya = await book.streamer();
    const old = await book.enoughSales(maya, 1000n);
    const young = await book.sale(maya, 29, { cents: 900n });
    const first = await payable(maya);
    expect(first).toMatchObject({ amountCents: 3000n, first: true });
    expect(first.lines.map(({ id }) => id).sort()).toEqual(old.map((s) => s.commission).sort());
    expect(await balances(db.sql, maya.creatorId, NOW)).toMatchObject({
      clearedCents: 3000n,
      reservedCents: 900n,
    });
    // At exactly 30 days it counts.
    expect(await payable(maya, daysAgo(-1))).toMatchObject({ amountCents: 3900n });

    await payOut(
      db.sql,
      maya.creatorId,
      first.lines.map(({ id }) => id),
    );
    await book.sale(maya, 20, { cents: 2500n });
    await book.sale(maya, 19, { cents: 1600n });
    const later = await payable(maya, daysAgo(-30));
    expect(later).toMatchObject({ amountCents: 5000n, first: false });
    expect(later.lines.map(({ id }) => id)).toContain(young.commission);
  });

  it('AT-18: two different buyers give no first payout, even above $25', async () => {
    const maya = await book.streamer();
    await book.sale(maya, 40, { cents: 2000n, cardFingerprint: 'one-card' });
    await book.sale(maya, 41, { cents: 2000n });
    expect(await payable(maya)).toMatchObject({ ...rollsOver, clearedCents: 0n });
    // A third account that paid with a card we have seen is not a third buyer.
    await book.sale(maya, 42, { cents: 2000n, cardFingerprint: 'one-card' });
    // A third buyer whose sale is too young, was refunded, or is held, does not help yet.
    await book.sale(maya, 28, { cents: 2000n });
    await book.refund(await book.sale(maya, 43, { cents: 2000n }));
    const risky = await book.sale(maya, 44, { cents: 2000n });
    await book.hold({ orderId: risky.orderId }, 'radar_elevated');
    expect(await payable(maya)).toMatchObject({ ...rollsOver, clearedCents: 0n });
    expect(await balances(db.sql, maya.creatorId, NOW)).toMatchObject({
      firstPayout: { buyers: 2, byHand: false },
      reservedCents: 8000n,
    });
    await book.release({ orderId: risky.orderId }, 'radar_elevated');
    expect(await payable(maya)).toMatchObject({ amountCents: 8000n });
  });

  it('AT-19: after the first payout, $49.99 is not paid and $50.00 is', async () => {
    const { by } = await book.paidStreamer();
    // Two sales of one buyer, both younger than 30 days: neither rule applies any more.
    const { buyerUserId } = await book.sale(by, 15, { cents: 2500n });
    expect(await payable(by)).toMatchObject({ ...rollsOver, first: false, minimumCents: 5000n });
    await book.sale(by, 14, { cents: 499n, buyer: { userId: buyerUserId }, game: 'cozy' });
    await book.sale(by, 16, { cents: 2000n });
    expect(await payable(by)).toMatchObject({ ...rollsOver, clearedCents: 4999n });
    await book.sale(by, 17, { cents: 1n });
    const paid = await payable(by);
    expect(paid).toMatchObject({ amountCents: 5000n });
    expect(paid.lines).toHaveLength(4);
  });

  it('AT-13: a refund after a payout comes off the next one, and is never a debit', async () => {
    const { by, sales } = await book.paidStreamer();
    const [one, two] = sales;
    if (!one || !two) throw new Error('no sales');
    await book.refund(one);
    await book.refund(two);
    const owed = -2n * 762n;
    expect(await payable(by)).toMatchObject({ ...rollsOver, clearedCents: owed });
    // Enough on its own, but not after what was refunded.
    await book.sale(by, 20, { cents: 2500n });
    await book.sale(by, 20, { cents: 2500n });
    expect(await payable(by)).toMatchObject({ ...rollsOver, clearedCents: 5000n + owed });
    await book.sale(by, 20, { cents: 2000n });
    const next = await payable(by);
    expect(next).toMatchObject({ amountCents: 7000n + owed });
    expect(next.lines.filter(({ amountCents }) => amountCents < 0n)).toHaveLength(2);
    await payOut(
      db.sql,
      by.creatorId,
      next.lines.map(({ id }) => id),
    );
    expect(await payable(by)).toMatchObject({ ...rollsOver, clearedCents: 0n });
    // The database itself refuses a payout of nothing or less.
    const [batch] = await db.sql<{ id: string }[]>`
      INSERT INTO payout_batches (period) VALUES ('2099-01-01') RETURNING id
    `;
    const [profile] = await db.sql<{ id: string }[]>`
      SELECT id FROM payout_profiles WHERE creator_id = ${by.creatorId} ORDER BY version DESC LIMIT 1
    `;
    for (const cents of [0, -762]) {
      await expect(db.sql`
        INSERT INTO payouts (batch_id, creator_id, payout_profile_id, amount_cents)
        VALUES (${batch?.id ?? ''}, ${by.creatorId}, ${profile?.id ?? ''}, ${cents})
      `).rejects.toThrow(/payouts_amount_cents_check/);
    }
  });

  it('gives nothing while payouts are held, and pays a suspended account once its review is over', async () => {
    const maya = await book.streamer();
    await book.enoughSales(maya, 2000n);
    await book.hold({ creatorId: maya.creatorId }, 'bank_change');
    expect(await payable(maya)).toMatchObject(rollsOver);
    await book.release({ creatorId: maya.creatorId }, 'bank_change');
    expect(await payable(maya)).toMatchObject({ amountCents: 6000n });
    // Creator Terms 27.2 and 27.10: the hold is for the review, not for the suspension.
    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${maya.creatorId}`;
    await book.hold({ creatorId: maya.creatorId }, 'suspension');
    expect(await payable(maya)).toMatchObject(rollsOver);
    await book.release({ creatorId: maya.creatorId }, 'suspension');
    expect(await payable(maya)).toMatchObject({ amountCents: 6000n });
  });

  it('never takes a sale and its refund, and takes one whose refund failed', async () => {
    const maya = await book.streamer();
    await book.enoughSales(maya, 1000n);
    const gone = await book.sale(maya, 40, { cents: 1000n });
    const back = await book.sale(maya, 40, { cents: 1000n });
    await book.refund(gone);
    await book.refundFailed(back, await book.refund(back));
    const { amountCents, lines } = await payable(maya);
    expect(amountCents).toBe(4000n);
    expect(lines.map(({ id }) => id)).not.toContain(gone.commission);
    expect(lines).toHaveLength(3 + 3);
    // The database checks that the lines come to the amount.
    await payOut(
      db.sql,
      maya.creatorId,
      lines.map(({ id }) => id),
    );
  });

  it('pays a closed account once, however little, when nothing is left to wait for (30.5)', async () => {
    const { by } = await book.paidStreamer();
    const close = () => db.sql`UPDATE creators SET status = 'closed' WHERE id = ${by.creatorId}`;
    await book.sale(by, 25, { cents: 7n });
    const risky = await book.sale(by, 35, { cents: 8n });
    await book.hold({ orderId: risky.orderId }, 'radar_elevated');
    expect(await payable(by)).toMatchObject({ ...rollsOver, minimumCents: 5000n });
    await close();
    expect(await payable(by)).toMatchObject({ ...rollsOver, minimumCents: 1n });
    // One sale is younger than 30 days, and one is held.
    await book.release({ orderId: risky.orderId }, 'radar_elevated');
    expect(await payable(by)).toMatchObject(rollsOver);
    expect(await payable(by, daysAgo(-5))).toMatchObject({ amountCents: 15n });
    const { lines } = await payable(by, daysAgo(-5));
    await payOut(
      db.sql,
      by.creatorId,
      lines.map(({ id }) => id),
    );
    expect(await payable(by, daysAgo(-5))).toMatchObject({ ...rollsOver, clearedCents: 0n });
  });

  describe('without 3 different buyers (Creator Terms 14.7)', () => {
    const founderId = randomUUID();
    const accept = (who: Streamer, now = NOW) =>
      db.sql.begin((tx) => acceptFewBuyers(tx, { creatorId: who.creatorId, founderId, now }));

    it('a founder can let a payout go 90 days after the first sale cleared', async () => {
      const maya = await book.streamer();
      // Refunded inside its window, so it never cleared.
      await book.refund(await book.sale(maya, 300), 295);
      await book.sale(maya, 103.9, { cents: 2500n });
      expect(await accept(maya)).toBe('too_early');
      expect(await payable(maya)).toMatchObject(rollsOver);
      expect(await accept(maya, daysAgo(-0.1))).toBe('accepted');
      expect(await accept(maya, daysAgo(-0.1))).toBe('accepted_before');
      expect(await payable(maya)).toMatchObject({ amountCents: 2500n, first: true });
      expect(await balances(db.sql, maya.creatorId, NOW)).toMatchObject({
        firstPayout: { buyers: 1, byHand: true },
      });
      // The other rules of a first payout still apply.
      await book.sale(maya, 20, { cents: 100n });
      expect(await payable(maya)).toMatchObject({ amountCents: 2500n });
    });

    it('and at once for a closed account (30.5 (c))', async () => {
      const maya = await book.streamer();
      await book.sale(maya, 31, { cents: 9n });
      await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${maya.creatorId}`;
      expect(await payable(maya)).toMatchObject(rollsOver);
      expect(await accept(maya)).toBe('accepted');
      expect(await payable(maya)).toMatchObject({ amountCents: 9n });
    });

    it('is a founder’s word, and nothing places it', async () => {
      const maya = await book.streamer();
      const event = (action: string, actor: string) => db.sql`
        INSERT INTO hold_events (creator_id, action, reason, actor)
        VALUES (${maya.creatorId}, ${action}, 'first_payout_buyers', ${actor})
      `;
      await expect(event('place', `founder:${founderId}`)).rejects.toThrow(/by_hand/);
      await expect(event('release', 'system:clearing')).rejects.toThrow(/by_hand/);
    });
  });

  it('still pays by an old minimum who had reached it when it was raised (29.6)', async () => {
    const raised = { firstPayoutMinCents: 2000, payoutMinCents: 4000 };
    /** Ledger lines are stored now, on the database's clock, so the raise comes after or before that. */
    const soon = { ...raised, until: new Date(Date.now() + DAY) };
    const longAgo = { ...raised, until: new Date(Date.now() - DAY) };

    const first = await book.streamer();
    await book.enoughSales(first, 700n);
    const at = new Date(Math.max(NOW.getTime(), soon.until.getTime() + 60 * DAY));
    const until = { ...soon, until: new Date(at.getTime() - 5 * DAY) };
    expect(await payable(first, at)).toMatchObject({ ...rollsOver, minimumCents: 2500n });
    expect(await payable(first, at, [until])).toMatchObject({
      ...{ amountCents: 2100n, minimumCents: 2000n },
    });
    // Whoever had not reached it goes by the new one.
    expect(await payable(first, at, [longAgo])).toMatchObject({
      ...{ ...rollsOver, minimumCents: 2500n },
    });
    expect(await payable(first, at, [{ ...until, firstPayoutMinCents: 2101 }])).toMatchObject(
      rollsOver,
    );
    // A minimum that was higher once never makes it harder.
    expect(await payable(first, at, [{ ...until, firstPayoutMinCents: 9000 }])).toMatchObject({
      minimumCents: 2500n,
    });

    // After the first payout, the other minimum counts, and a payout since then ends it.
    const { by } = await book.paidStreamer();
    await book.sale(by, 50, { cents: 2100n });
    await book.sale(by, 50, { cents: 2100n });
    expect(await payable(by, at, [until])).toMatchObject({
      ...{ amountCents: 4200n, minimumCents: 4000n },
    });
    const since = { ...raised, until: new Date(Date.now() - 1) };
    await payOut(
      db.sql,
      by.creatorId,
      (await payable(by, at, [until])).lines.map(({ id }) => id),
    );
    await book.sale(by, 50, { cents: 2100n });
    await book.sale(by, 50, { cents: 2100n });
    expect(await payable(by, at, [since])).toMatchObject({ ...rollsOver, minimumCents: 5000n });
  });
});

describe('holds (plan 5.6, 13)', () => {
  const db = useMigratedDatabase();
  const book = books(() => db.sql);
  const events = (orderId: string) => db.sql<{ action: string; actor: string; at: Date }[]>`
    SELECT action, actor, created_at AS at FROM hold_events WHERE order_id = ${orderId}
    ORDER BY created_at, id
  `;

  it('are placed once and released once, however often a job runs', async () => {
    const { orderId } = await book.sale(await book.streamer(), 5);
    const change = { reason: 'radar_elevated', actor: 'system:radar', now: NOW } as const;
    await asApp(db.sql, async (tx) => {
      const holds: boolean[] = [];
      holds.push(await releaseHold(tx, { orderId }, change));
      holds.push(await placeHold(tx, { orderId }, change));
      holds.push(await placeHold(tx, { orderId }, { ...change, now: daysAgo(-1) }));
      // Another reason, and another subject, is another hold.
      holds.push(await placeHold(tx, { orderId }, { ...change, reason: 'partial_refund' }));
      holds.push(await releaseHold(tx, { orderId }, { ...change, reason: 'partial_dispute' }));
      holds.push(await releaseHold(tx, { orderId }, change));
      holds.push(await releaseHold(tx, { orderId }, change));
      expect(holds).toEqual([false, true, false, true, false, true, false]);
      const rows = await tx<{ action: string; reason: string }[]>`
        SELECT action, reason FROM hold_events WHERE order_id = ${orderId} ORDER BY created_at, id
      `;
      expect(rows.map((row) => `${row.action} ${row.reason}`).sort()).toEqual([
        ...['place partial_refund', 'place radar_elevated', 'release radar_elevated'],
      ]);
    });
  });

  it('the last change counts, on a clock that stands still or runs back', async () => {
    const { orderId } = await book.sale(await book.streamer(), 5);
    const at = [NOW, NOW, daysAgo(1), NOW];
    for (const [i, now] of at.entries()) {
      const change = { reason: 'radar_elevated', actor: `system:${i}`, now } as const;
      await db.sql.begin((tx) =>
        i % 2 === 0 ? placeHold(tx, { orderId }, change) : releaseHold(tx, { orderId }, change),
      );
    }
    expect((await events(orderId)).map(({ actor }) => actor)).toEqual([
      ...['system:0', 'system:1', 'system:2', 'system:3'],
    ]);
  });

  it('two jobs at once place one', async () => {
    const { orderId } = await book.sale(await book.streamer(), 5);
    const change = { reason: 'radar_elevated', actor: 'system:radar', now: NOW } as const;
    const placed = await Promise.all(
      [1, 2, 3].map(() => db.sql.begin((tx) => placeHold(tx, { orderId }, change))),
    );
    expect(placed.sort()).toEqual([false, false, true]);
    expect(await events(orderId)).toHaveLength(1);
  });

  it('name what their reason is about', async () => {
    const by = await book.streamer();
    const { orderId, commission } = await book.sale(by, 5);
    const { creatorId } = by;
    const place = (reason: HoldReason, subject: Parameters<typeof placeHold>[1]) =>
      db.sql.begin((tx) => placeHold(tx, subject, { reason, actor: 'system:test', now: NOW }));
    for (const reason of ['radar_elevated', 'partial_refund', 'partial_dispute'] as const) {
      await expect(place(reason, { creatorId })).rejects.toThrow(/hold_events_reason_subject/);
      await expect(place(reason, { entryId: commission })).rejects.toThrow(/reason_subject/);
    }
    for (const reason of [
      ...(['dispute_rate', 'bank_change', 'sanctions_match'] as const),
      ...(['tax_information', 'suspension'] as const),
    ]) {
      await expect(place(reason, { orderId })).rejects.toThrow(/hold_events_reason_subject/);
      await expect(place(reason, { orderId, creatorId })).rejects.toThrow(/reason_subject/);
      expect(await place(reason, { creatorId })).toBe(true);
    }
    await expect(place('because' as HoldReason, { creatorId })).rejects.toThrow(/reason_check/);
    await expect(db.sql`
      INSERT INTO hold_events (ledger_entry_id, order_id, action, reason, actor)
      VALUES (${commission}, ${orderId}, 'place', 'fraud_review', 'system:test')
    `).rejects.toThrow(/hold_events_subject/);
  });
});

describe('the identity check’s record (plan 12.3, P33)', () => {
  const db = useMigratedDatabase();
  const book = books(() => db.sql);

  it('says what matched, passes a match only by a founder, and never changes', async () => {
    const recruit = await book.streamer(await book.streamer());
    const founder = `founder:${randomUUID()}`;
    await book.checked(recruit, 'passed');
    await book.checked(recruit, 'soft', { matches: ['device', 'ip', 'payout_name'] });
    await book.checked(recruit, 'hard', { matches: ['card', 'ip'] });
    await book.checked(recruit, 'passed', { matches: ['card'], actor: founder });
    for (const [result, more] of [
      ['passed', { matches: ['ip'] }],
      ['soft', {}],
      ['soft', { matches: ['card'] }],
      ['hard', { matches: ['ip'] }],
      ['hard', { matches: ['bank_account', 'shoe_size'] }],
    ] as const) {
      await expect(
        book.checked(recruit, result, {
          ...more,
          matches: [...('matches' in more ? more.matches : [])],
        }),
      ).rejects.toThrow(/referral_checks_/);
    }
    // Only a recruit can be checked, and nobody against themselves.
    await expect(
      book.checked(await book.streamer(), 'passed', { inviter: recruit }),
    ).rejects.toThrow(/foreign key/);
    await expect(book.checked(recruit, 'passed', { inviter: recruit })).rejects.toThrow(/check/);
    await expect(db.sql`DELETE FROM referral_checks`).rejects.toThrow(/append-only/);
    await expect(
      asApp(db.sql, (tx) => tx`UPDATE referral_checks SET result = 'passed'`),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('one buyer or two, in SQL (P30)', () => {
  const db = useMigratedDatabase();

  it('is what the rule in @sp/domain says', async () => {
    const domain = await import('@sp/domain');
    const [maya, ben] = [randomUUID(), randomUUID()].map((id) => `${id}@buyer.test`);
    const device = 'ab'.repeat(32);
    const orders: SeededOrder[] = [];
    const first = await seedOrder(db.sql, {
      buyer: { email: maya ?? '' },
      cardFingerprint: 'card-1',
      deviceHash: device,
    });
    orders.push(first);
    // The same account; the same card; the same device; somebody else, who told us nothing.
    orders.push(await seedOrder(db.sql, { buyer: { userId: first.buyerUserId }, game: 'cozy' }));
    orders.push(await seedOrder(db.sql, { cardFingerprint: 'card-1' }));
    orders.push(await seedOrder(db.sql, { deviceHash: device }));
    orders.push(await seedOrder(db.sql, { buyer: { email: ben ?? '' } }));
    // Whoever deletes an account and comes back with the same address is the same buyer.
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${first.buyerUserId}`;
    orders.push(await seedOrder(db.sql, { buyer: { email: maya ?? '' }, game: 'szr' }));

    const pairs = await db.sql<
      {
        same: boolean;
        a: Parameters<typeof domain.sameBuyer>[0];
        b: Parameters<typeof domain.sameBuyer>[1];
      }[]
    >`
      WITH bought AS (
        SELECT o.*, json_build_object('accountId', u.id, 'email', u.email_normalized,
          'cardFingerprint', o.card_fingerprint, 'deviceHash', o.device_id) AS traits
        FROM orders o JOIN users u ON u.id = o.buyer_user_id
        WHERE o.id IN ${db.sql(orders.map(({ orderId }) => orderId))}
      )
      SELECT ${sameBuyer(db.sql, 'one', 'other')} AS same, one.traits AS a, other.traits AS b
      FROM bought one CROSS JOIN bought other
    `;
    expect(pairs).toHaveLength(36);
    for (const { same, a, b } of pairs) expect(same).toBe(domain.sameBuyer(a, b));
    // Itself, and three others: her second game, and by the card, the device and the address.
    const herself = pairs.filter(({ a, same }) => a.accountId === first.buyerUserId && same);
    expect(herself.length).toBeGreaterThan(6);
    expect(pairs.some(({ same }) => !same)).toBe(true);
  });
});
