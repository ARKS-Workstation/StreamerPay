import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { SeededOrder, SeededStreamer } from './fixtures';
import { insertEntryGroup, type NewLedgerLine } from './ledger';
import { atOnce, payOut, recordReferralVoid, someoneWaits } from './test-helpers';
import { useSales } from './test-sales';

const DAY = 86_400_000;

describe('a sale whose money went back (plan 5.5)', () => {
  const sales = useSales();

  /** The line of a streamer on an order. */
  const lineOf = async ({ orderId }: SeededOrder, line: string): Promise<string> => {
    const [row] = await sales.sql<{ id: string }[]>`
      SELECT id FROM ledger_entries WHERE order_id = ${orderId} AND line = ${line}
    `;
    return row?.id ?? '';
  };
  const lastGroup = async (order: SeededOrder) => (await sales.groups(order)).at(-1);
  /** Moves lines of an order to other accounts, as the kinds of posting between two sales do. */
  const move = (order: SeededOrder, kind: 'void' | 'reattribution', lines: NewLedgerLine[]) =>
    sales.sql.begin(async (tx) => {
      if (kind === 'reattribution') {
        await tx`
          UPDATE orders SET attribution = 'self_purchase', attribution_reasons = '{card}'
          WHERE id = ${order.orderId}
        `;
      }
      await insertEntryGroup(tx, {
        ...{ key: `${kind}:${order.orderId}`, kind, orderId: order.orderId, lines },
      });
    });
  const now = () => ({ availableAt: sales.now });

  describe('AT-06 a full refund', () => {
    interface Example {
      name: string;
      with: { code?: boolean; referred?: boolean; boosted?: boolean; own?: boolean };
      /** The lines it takes back, as the plan's example 5.4 posts them. */
      takes: (whose: { maya: string; bo: string; publisher: string }) => [string, string, number][];
    }
    const examples: Example[] = [
      {
        name: 'of a normal sale',
        with: { code: true },
        takes: ({ maya, publisher }) => [
          ['reversal', maya, -762],
          ['reversal', 'platform', -127],
          ['reversal', publisher, -1651],
        ],
      },
      {
        name: 'of a referred sale',
        with: { code: true, referred: true },
        takes: ({ maya, bo, publisher }) => [
          ['reversal', maya, -762],
          ['referral_reversal', bo, -127],
          ['reversal', publisher, -1651],
        ],
      },
      {
        name: 'of a boosted sale',
        with: { code: true, boosted: true },
        takes: ({ maya, publisher }) => [
          ['reversal', maya, -762],
          ['reversal', 'platform', -127],
          ['reversal', publisher, -1651],
          ['reversal', maya, -508],
          ['reversal', publisher, 508],
        ],
      },
      {
        name: 'of a boosted and referred sale',
        with: { code: true, referred: true, boosted: true },
        takes: ({ maya, bo, publisher }) => [
          ['reversal', maya, -762],
          ['referral_reversal', bo, -127],
          ['reversal', publisher, -1651],
          ['reversal', maya, -508],
          ['reversal', publisher, 508],
        ],
      },
      {
        name: 'of a streamer’s own purchase',
        with: { code: true, own: true },
        takes: ({ publisher }) => [
          ['reversal', 'platform', -127],
          ['reversal', publisher, -2413],
        ],
      },
      {
        name: 'without a code',
        with: {},
        takes: ({ publisher }) => [
          ['reversal', 'platform', -142],
          ['reversal', publisher, -2698],
        ],
      },
    ];

    it.each(examples)(
      'nets every line to zero, and the company bears the card fee: $name',
      async ({ with: { code, referred, boosted, own }, takes }) => {
        const bo = await sales.streamer();
        const maya = await sales.streamer(referred ? bo : undefined);
        const order = await sales.sale({
          ...(code ? { code: maya.code } : {}),
          ...(own ? { buyer: { userId: maya.userId } } : {}),
        });
        if (boosted) await sales.boost(order);
        const publisher = await sales.publisher(order);

        const { stripeId } = await sales.refund(order);
        const settled = await sales.settle(order);
        expect(settled).toEqual({
          attributed: null,
          sale: null,
          moved: 'taken_back',
          settled: true,
        });
        expect(await lastGroup(order)).toEqual({
          ...{ key: `refund:${stripeId}`, kind: 'refund' },
          lines: [
            ...takes({ maya: maya.creatorId, bo: bo.creatorId, publisher }),
            ['unreturned_fee', 'company_cost', -159],
          ],
        });
        expect((await sales.standing(order)).every((cents) => cents === 0)).toBe(true);
        // AT-15: nobody but the company has paid for it.
        const { company_cost: company, ...others } = await sales.sums(order);
        expect(company).toBe(-159);
        expect(Object.values(others).every((cents) => cents === 0)).toBe(true);
      },
    );

    it('adds up whatever was charged, taxed and taken', async () => {
      const bo = await sales.streamer();
      const [maya, cleo] = [await sales.streamer(), await sales.streamer(bo)];
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom('horror', 'cozy', 'szr'),
          fc.constantFrom<SeededStreamer | null>(null, maya, cleo),
          fc.bigInt(0n, 800n),
          fc.boolean(),
          fc.bigInt(0n, 3_100n),
          // Parts of it that went back first, and the days until the next one.
          fc.array(fc.tuple(fc.integer({ min: 1, max: 99 }), fc.integer({ min: 1, max: 20 })), {
            maxLength: 3,
          }),
          async (game, streamer, taxCents, taxInPrice, fee, parts) => {
            const code = streamer ? { code: streamer.code } : {};
            const order = await sales.sale({ game, taxCents, taxInPrice, fee, ...code });
            const [charged] = await sales.sql<{ total: string; n: string }[]>`
              SELECT total_cents AS total, n_cents AS n FROM orders WHERE id = ${order.orderId}
            `;
            const posted = await sales.groups(order);
            let left = BigInt(charged?.total ?? 0);
            for (const [percent, days] of parts) {
              const cents = (left * BigInt(percent)) / 100n;
              if (cents === 0n) continue;
              await sales.refund(order, { cents });
              left -= cents;
              sales.later(days);
              expect(await sales.settle(order)).toMatchObject({ moved: null, settled: true });
            }
            expect(await sales.groups(order)).toEqual(posted);

            const { stripeId } = await sales.refund(order, { cents: left });
            expect(await sales.settle(order)).toMatchObject({ moved: 'taken_back' });
            const taken = await lastGroup(order);
            expect(taken?.key).toBe(`refund:${stripeId}`);
            const shares = (taken?.lines ?? []).map(([, , cents]) => cents);
            expect(shares.pop()).toBe(Number(-fee));
            const n = Number(charged?.n);
            expect(shares.reduce((sum, cents) => sum + cents, 0)).toBe(n > 0 ? -n : 0);
            expect((await sales.standing(order)).every((cents) => cents === 0)).toBe(true);
          },
        ),
        { numRuns: 60 },
      );
    }, 60_000);
  });

  describe('its reversal', () => {
    it('counts from when its line would have, or from now when that has passed', async () => {
      const { code } = await sales.streamer(await sales.streamer());
      const dates = async (order: SeededOrder) => {
        const rows = await sales.sql<{ line: string; at: Date }[]>`
          SELECT e.line, e.available_at AS at
          FROM ledger_entries e JOIN ledger_entry_groups g ON g.id = e.entry_group_id
          WHERE e.order_id = ${order.orderId} AND g.kind = 'refund' ORDER BY e.position
        `;
        return rows.map(({ line, at }) => [line, at]);
      };
      const paidAt = sales.now;
      const [soon, late] = [await sales.sale({ code }), await sales.sale({ code })];
      const refundedAt = sales.later(13);
      await sales.refundAll(soon);
      const clears = new Date(paidAt.getTime() + 14 * DAY);
      expect(await dates(soon)).toEqual([
        ['reversal', clears],
        ['referral_reversal', clears],
        ['reversal', clears],
        ['unreturned_fee', refundedAt],
      ]);

      const after = sales.later(2);
      await sales.refundAll(late);
      expect((await dates(late)).map(([, at]) => at)).toEqual([after, after, after, after]);
    });

    it('is posted once, whoever hears of it and however often', async () => {
      const { code } = await sales.streamer();
      const order = await sales.sale({ code });
      await sales.refund(order);
      const settled = await atOnce(
        sales.sql,
        (tx) => tx`SELECT FROM orders WHERE id = ${order.orderId} FOR UPDATE`,
        [1, 2, 3, 4].map(() => () => sales.settle(order, 159n)),
      );
      expect(settled.map(({ moved }) => moved).filter(Boolean)).toEqual(['taken_back']);
      sales.later(1);
      expect(await sales.settle(order)).toMatchObject({ moved: null, settled: true });
      expect((await sales.groups(order)).map(({ kind }) => kind)).toEqual(['sale', 'refund']);
    });

    it('waits until the buyer has all of it, and is then named after what made it all', async () => {
      const { code } = await sales.streamer();
      const order = await sales.sale({ code });
      await sales.refund(order, { cents: 2000n });
      expect(await sales.settle(order)).toMatchObject({ moved: null });
      sales.later(1);
      const rest = await sales.refund(order, { cents: 699n, status: 'pending' });
      expect(await sales.settle(order)).toMatchObject({ moved: null });
      expect((await sales.groups(order)).map(({ kind }) => kind)).toEqual(['sale']);
      await sales.sql`UPDATE refunds SET status = 'succeeded' WHERE id = ${rest.id}`;
      expect(await sales.settle(order)).toMatchObject({ moved: 'taken_back' });
      expect((await lastGroup(order))?.key).toBe(`refund:${rest.stripeId}`);
    });

    it('takes back what a void or a later match had moved, from where it is now', async () => {
      const bo = await sales.streamer();
      const maya = await sales.streamer(bo);
      const [voided, own] = [
        await sales.sale({ code: maya.code }),
        await sales.sale({ code: maya.code }),
      ];
      const publisher = await sales.publisher(own);
      await sales.boost(own);
      const creator = { accountType: 'creator' } as const;
      const referral = { ...creator, accountId: bo.creatorId, amountCents: -127n, ...now() };
      await move(own, 'reattribution', [
        {
          ...{ ...creator, accountId: maya.creatorId, line: 'reversal', amountCents: -762n },
          ...{ ...now(), reversesEntryId: await lineOf(own, 'commission') },
        },
        {
          ...{ ...creator, accountId: maya.creatorId, line: 'reversal', amountCents: -508n },
          ...{ ...now(), reversesEntryId: await lineOf(own, 'boost') },
        },
        {
          ...{ accountType: 'publisher', accountId: publisher, line: 'reversal' },
          ...{ amountCents: 508n, ...now() },
          reversesEntryId: await (async () => {
            const [row] = await sales.sql<{ id: string }[]>`
              SELECT id FROM ledger_entries
              WHERE order_id = ${own.orderId} AND line = 'publisher_share' AND amount_cents < 0
            `;
            return row?.id ?? '';
          })(),
        },
        { ...referral, line: 'referral_reversal', reversesEntryId: await lineOf(own, 'referral') },
        {
          ...{ accountType: 'publisher', accountId: publisher, line: 'publisher_share' },
          ...{ amountCents: 762n, ...now() },
        },
        { accountType: 'platform', line: 'platform_share', amountCents: 127n, ...now() },
      ]);
      await recordReferralVoid(sales.sql, maya.creatorId);
      await move(voided, 'void', [
        { ...referral, line: 'void_transfer', reversesEntryId: await lineOf(voided, 'referral') },
        { accountType: 'platform', line: 'void_transfer', amountCents: 127n, ...now() },
      ]);

      for (const order of [voided, own]) expect((await sales.refundAll(order)).moved).toBeTruthy();
      expect((await lastGroup(voided))?.lines).toEqual([
        ['reversal', maya.creatorId, -762],
        ['reversal', publisher, -1651],
        ['reversal', 'platform', -127],
        ['unreturned_fee', 'company_cost', -159],
      ]);
      expect((await lastGroup(own))?.lines).toEqual([
        ['reversal', publisher, -1651],
        ['reversal', publisher, -762],
        ['reversal', 'platform', -127],
        ['unreturned_fee', 'company_cost', -159],
      ]);
      for (const order of [voided, own]) {
        expect((await sales.standing(order)).every((cents) => cents === 0)).toBe(true);
      }
    });
  });

  it('takes back only what is left of a line, a part of which had gone elsewhere', async () => {
    const bo = await sales.streamer();
    const maya = await sales.streamer(bo);
    const order = await sales.sale({ code: maya.code });
    await recordReferralVoid(sales.sql, maya.creatorId);
    await move(order, 'void', [
      {
        ...{ accountType: 'creator', accountId: bo.creatorId, line: 'void_transfer' },
        ...{ amountCents: -100n, ...now(), reversesEntryId: await lineOf(order, 'referral') },
      },
      { accountType: 'platform', line: 'void_transfer', amountCents: 100n, ...now() },
    ]);
    expect(await sales.refundAll(order)).toMatchObject({ moved: 'taken_back' });
    expect((await lastGroup(order))?.lines).toEqual([
      ['reversal', maya.creatorId, -762],
      ['referral_reversal', bo.creatorId, -27],
      ['reversal', await sales.publisher(order), -1651],
      ['reversal', 'platform', -100],
      ['unreturned_fee', 'company_cost', -159],
    ]);
  });

  describe('AT-15 what was paid out already', () => {
    it('is the company’s loss also when the first transfer had come back', async () => {
      const bo = await sales.streamer();
      const maya = await sales.streamer(bo);
      const order = await sales.sale({ code: maya.code });
      sales.later(20);
      const share = [await lineOf(order, 'referral')];
      await payOut(sales.sql, bo.creatorId, share, { to: 'failed' });
      await payOut(sales.sql, bo.creatorId, share, { to: 'paid' });
      await sales.refundAll(order);
      expect((await lastGroup(order))?.lines).toContainEqual([
        ...['referrer_absorbed', 'company_cost', -127],
      ]);
    });

    it.each([
      { to: 'draft', line: 'referral_reversal', company: -159 },
      { to: 'approved', line: 'referral_reversal', company: -159 },
      { to: 'exported', line: 'referrer_absorbed', company: -286 },
      { to: 'paid', line: 'referrer_absorbed', company: -286 },
      // The bank sent it back: it was not paid after all.
      { to: 'failed', line: 'referral_reversal', company: -159 },
    ] as const)(
      'is the company’s loss when it was an inviter’s share: $to',
      async ({ to, line, company }) => {
        const bo = await sales.streamer();
        const maya = await sales.streamer(bo);
        const order = await sales.sale({ code: maya.code });
        sales.later(20);
        await payOut(sales.sql, bo.creatorId, [await lineOf(order, 'referral')], { to });
        await payOut(sales.sql, maya.creatorId, [await lineOf(order, 'commission')], { to });
        await sales.refundAll(order);

        const absorbed = line === 'referrer_absorbed';
        const whose = absorbed ? 'company_cost' : bo.creatorId;
        expect((await lastGroup(order))?.lines).toContainEqual([line, whose, -127]);
        expect(await sales.sums(order)).toEqual({
          // The streamer's own share comes back from what they earn next.
          [maya.creatorId]: 0,
          [bo.creatorId]: absorbed ? 127 : 0,
          ...{ platform: 0, [await sales.publisher(order)]: 0 },
          company_cost: company,
        });
      },
    );

    it('is seen also when the bank’s file is made at that very moment', async () => {
      const bo = await sales.streamer();
      const maya = await sales.streamer(bo);
      const order = await sales.sale({ code: maya.code });
      sales.later(20);
      const payout = await payOut(sales.sql, bo.creatorId, [await lineOf(order, 'referral')], {
        to: 'approved',
      });
      await sales.refund(order);
      let settled: ReturnType<typeof sales.settle> | undefined;
      await sales.sql.begin(async (tx) => {
        await tx`UPDATE payouts SET status = 'exported' WHERE id = ${payout}`;
        await tx`
          UPDATE payout_batches SET status = 'exported', exported_at = now(),
            file_sha256 = ${'e'.repeat(64)}
          WHERE id = (SELECT batch_id FROM payouts WHERE id = ${payout})
        `;
        settled = sales.settle(order);
        await someoneWaits(sales.sql);
      });
      expect(await settled).toMatchObject({ moved: 'taken_back' });
      expect((await lastGroup(order))?.lines).toContainEqual([
        ...['referrer_absorbed', 'company_cost', -127],
      ]);
    });
  });

  describe('before the sale was posted', () => {
    it('waits with it for the card fee, and both are posted in one go', async () => {
      const { code, creatorId } = await sales.streamer();
      const order = await sales.paid({ code, status: 'refunded' });
      expect(await sales.settle(order)).toEqual({
        ...{ attributed: 'credited', sale: 'waits_for_fee', moved: null, settled: false },
      });
      expect(await sales.groups(order)).toEqual([]);
      expect(await sales.settle(order, 159n)).toEqual({
        ...{ attributed: null, sale: 'posted', moved: 'taken_back', settled: true },
      });
      const groups = await sales.groups(order);
      expect(groups.map(({ kind }) => kind)).toEqual(['sale', 'refund']);
      expect((await sales.sums(order))[creatorId]).toBe(0);
    });

    it('costs the company the card fee also when the sale left nothing to share', async () => {
      const { code } = await sales.streamer();
      for (const fee of [2699n, 2750n]) {
        const order = await sales.sale({ code, fee });
        expect(await sales.refundAll(order)).toMatchObject({ moved: 'taken_back' });
        expect((await sales.groups(order)).map(({ kind, lines }) => [kind, lines])).toEqual([
          ['refund', [['unreturned_fee', 'company_cost', -Number(fee)]]],
        ]);
        expect(await sales.settle(order)).toMatchObject({ moved: null });
      }
    });
  });

  it('is off the list of what the ledger lacks as soon as it is posted, and not before', async () => {
    const { code } = await sales.streamer();
    const since = async ({ orderId }: SeededOrder) => {
      const [row] = await sales.sql<{ at: Date | null }[]>`
        SELECT unsettled_since AS at FROM orders WHERE id = ${orderId}
      `;
      return row?.at;
    };
    const order = await sales.paid({ code, status: 'refunded' });
    expect(await since(order)).toEqual(sales.now);
    const paidAt = sales.now;
    sales.later(1);
    await sales.settle(order);
    expect(await since(order)).toEqual(paidAt);
    await sales.settle(order, 159n);
    expect(await since(order)).toBeNull();
  });
});
