import type { DisputeFacts, PaymentFacts, RefundFacts } from '@sp/domain';
import fc from 'fast-check';
import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { seedOrder, type SeededOrder } from './fixtures';
import { openQueueItem } from './founder-queue';
import { followRefunds, refundByItself, refundToSend, saleMoney, unsentRefunds } from './refunds';
import { recordSecondPayment } from './second-payments';
import { asApp, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-04T20:00:00Z');
const LATER = new Date('2027-03-05T20:00:00Z');

describe('the refunds of a payment (plan 5.5, P4)', () => {
  const db = useMigratedDatabase();

  let made = 0;
  const refund = (amountCents: bigint, more: Partial<RefundFacts> = {}): RefundFacts => ({
    ...{ id: `re_${(made += 1)}`, paymentIntentId: null, chargeId: null, amountCents },
    ...{ currency: 'usd', status: 'succeeded', refundId: null, failure: null },
    createdAt: new Date(NOW.getTime() + made * 1000),
    ...more,
  });
  /** What Stripe says of a paid payment with these refunds. */
  const facts = (totalCents: bigint, taxCents: bigint, refunds: RefundFacts[]): PaymentFacts => ({
    checkout: {
      ...{ id: 'cs_1', orderId: null, status: 'complete', paymentStatus: 'paid', currency: 'usd' },
      ...{ totalCents, taxCents, taxCountry: 'US', taxState: 'WA', paymentIntentId: 'pi_1' },
      ...{ url: null, expiresAt: NOW },
    },
    ...{ charge: null, failed: false, refunds, disputes: [], warnings: [] },
  });
  const own = ({ orderId }: SeededOrder) => ({ orderId, secondPaymentId: null });
  /** Another payment of the same order, all of it money too much. */
  const paidAgain = async (tx: postgres.TransactionSql, { orderId }: SeededOrder, id: string) => {
    const payment = { totalCents: 2999n, taxCents: 0n, paidAt: NOW };
    await recordSecondPayment(tx, {
      ...{ orderId, paymentIntentId: id, chargeId: `ch_of_${id}`, ...payment },
    });
    return { orderId, secondPaymentId: id };
  };
  const rows = async (tx: postgres.TransactionSql, { orderId }: SeededOrder) =>
    (
      await tx`
        SELECT path, status, amount_cents, tax_cents FROM refunds WHERE order_id = ${orderId}
        ORDER BY created_at, id
      `
    ).map((row) => [row.path, row.status, Number(row.amount_cents), Number(row.tax_cents)]);

  it('carry the same part of the tax as of the total', async () => {
    // $26.99 and 9% of tax, given back in three parts.
    const order = await seedOrder(db.sql, { taxCents: 243n });
    await asApp(db.sql, async (tx) => {
      const parts = [refund(1000n), refund(1n), refund(1941n)];
      expect(await followRefunds(tx, own(order), facts(2942n, 243n, parts), NOW)).toEqual({
        ...{ leftCents: 0n, leftTaxCents: 0n, changed: true },
        arrived: [expect.any(String), expect.any(String), expect.any(String)],
        failed: [],
      });
      expect(await rows(tx, order)).toEqual([
        // 1000 x 243 / 2942 = 82.6
        ['external', 'succeeded', 1000, 83],
        ['external', 'succeeded', 1, 0],
        ['external', 'succeeded', 1941, 160],
      ]);
    });
  });

  it('come to all of the tax with the last cent, however the payment was split', async () => {
    const order = await seedOrder(db.sql);
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt(1n, 20_000n),
        fc.integer({ min: 0, max: 100 }),
        fc.array(fc.tuple(fc.integer({ min: 1, max: 100 }), fc.boolean()), { maxLength: 6 }),
        async (totalCents, taxPercent, cuts) => {
          const taxCents = (totalCents * BigInt(taxPercent)) / 125n;
          const parts: RefundFacts[] = [];
          let left = totalCents;
          for (const [percent, works] of cuts) {
            const amount = (left * BigInt(percent)) / 100n;
            if (amount === 0n) continue;
            // One that the bank did not accept took nothing with it.
            parts.push(refund(amount, works ? {} : { status: 'failed' }));
            if (works) left -= amount;
          }
          if (left > 0n) parts.push(refund(left, { status: 'pending' }));
          await asApp(db.sql, async (tx) => {
            const seen = facts(totalCents, taxCents, parts);
            const after = await followRefunds(tx, own(order), seen, NOW);
            expect(after).toMatchObject({ leftCents: 0n, leftTaxCents: 0n });
            const standing = (await rows(tx, order)).filter(([, status]) => status !== 'failed');
            const sum = (column: 2 | 3) =>
              standing.reduce((total, row) => total + Number(row[column]), 0);
            expect(sum(2)).toBe(Number(totalCents));
            expect(sum(3)).toBe(Number(taxCents));
            expect(standing.every(([, , , tax]) => Number(tax) >= 0)).toBe(true);
          });
        },
      ),
      { numRuns: 60 },
    );
  });

  it('keep their part of the tax when another one comes after them', async () => {
    const order = await seedOrder(db.sql, { taxCents: 243n });
    await asApp(db.sql, async (tx) => {
      const [first, second] = [refund(100n), refund(100n)];
      await followRefunds(tx, own(order), facts(2942n, 243n, [first]), NOW);
      // 100 x 243 / 2942 = 8.3, and for both of them 16.5. Stripe lists the newest first.
      expect(await rows(tx, order)).toEqual([['external', 'succeeded', 100, 8]]);
      await followRefunds(tx, own(order), facts(2942n, 243n, [second, first]), NOW);
      expect(await rows(tx, order)).toEqual([
        ['external', 'succeeded', 100, 8],
        ['external', 'succeeded', 100, 9],
      ]);
    });
  });

  it('of a second payment of an order say which one it was', async () => {
    const order = await seedOrder(db.sql);
    await asApp(db.sql, async (tx) => {
      const second = await paidAgain(tx, order, 'pi_2');
      await followRefunds(tx, second, facts(2999n, 0n, [refund(2999n)]), NOW);
      expect(
        await tx`SELECT path, second_payment_id AS payment FROM refunds WHERE order_id = ${order.orderId}`,
      ).toEqual([{ path: 'external', payment: 'pi_2' }]);
    });
    const unknown = { orderId: order.orderId, secondPaymentId: 'pi_unheard_of' };
    const lost = asApp(db.sql, (tx) =>
      followRefunds(tx, unknown, facts(2999n, 0n, [refund(2999n)]), NOW),
    );
    await expect(lost).rejects.toThrow('refunds_second_payment');
  });

  it('say which of them the buyer has got since the last time', async () => {
    const order = await seedOrder(db.sql);
    await asApp(db.sql, async (tx) => {
      const [one, other] = [refund(1000n, { status: 'pending' }), refund(500n)];
      const look = async (...refunds: RefundFacts[]) => {
        const { changed, arrived } = await followRefunds(
          tx,
          own(order),
          facts(2999n, 0n, refunds),
          NOW,
        );
        const [row] = await tx<{ ids: Record<string, string> }[]>`
          SELECT jsonb_object_agg(stripe_refund_id, id) AS ids FROM refunds
          WHERE order_id = ${order.orderId}
        `;
        const [oneId, otherId] = [row?.ids[one.id] ?? '', row?.ids[other.id] ?? ''];
        return { changed, one: arrived.includes(oneId), other: arrived.includes(otherId) };
      };
      expect(await look(one)).toEqual({ changed: true, one: false, other: false });
      expect(await look(one)).toEqual({ changed: false, one: false, other: false });
      expect(await look(one, other)).toEqual({ changed: true, one: false, other: true });
      const there = { ...one, status: 'succeeded' };
      expect(await look(there, other)).toEqual({ changed: true, one: true, other: false });
      expect(await look(there, other)).toEqual({ changed: false, one: false, other: false });
      const failed = { ...one, status: 'failed' };
      expect(await look(failed, other)).toEqual({ changed: true, one: false, other: false });
    });
  });

  describe('say which of them came back, and why', () => {
    const back = (cents: bigint, failure = 'lost_or_stolen_card') =>
      refund(cents, { status: 'failed', failure });
    /** What came back of a payment, by Stripe's IDs, and a way to tell the founders of one. */
    const watched = async (tx: postgres.TransactionSql) => {
      const order = await seedOrder(db.sql);
      const idOf = async (stripeId: string) => {
        const [row] = await tx<{ id: string }[]>`
          SELECT id FROM refunds WHERE stripe_refund_id = ${stripeId}
        `;
        return row?.id ?? '';
      };
      const came = async (refunds: RefundFacts[], disputes: DisputeFacts[] = [], now = NOW) => {
        const seen = { ...facts(2999n, 0n, refunds), disputes };
        const { failed } = await followRefunds(tx, own(order), seen, now);
        const known = await Promise.all(refunds.map(async ({ id }) => [await idOf(id), id]));
        const names = Object.fromEntries(known) as Record<string, string>;
        return failed.map(({ id, why, at }) => [names[id], why, at]);
      };
      const tell = async ({ id, failure, amountCents }: RefundFacts) =>
        openQueueItem(tx, {
          ...{ kind: 'failed_refund', subject: `refund:${await idOf(id)}`, now: NOW },
          evidence: {
            ...{ order_id: order.orderId, game: 'Horror', cause: 'other', why: failure },
            ...{ amount_cents: Number(amountCents), total_cents: 2999 },
            failed_at: NOW.toISOString(),
          },
        });
      return { order, came, tell };
    };
    /** The bank has all of the payment for a dispute, or gave it back when it found for us. */
    const dispute = (won: boolean): DisputeFacts => ({
      ...{ id: 'du_1', paymentIntentId: 'pi_1', chargeId: 'ch_1', amountCents: 2999n },
      ...{ currency: 'usd', status: won ? 'won' : 'under_review', reason: 'general' },
      ...{ createdAt: NOW, answerBy: null },
      transactions: (won ? [-2999n, 2999n] : [-2999n]).map((amount, i) => ({
        ...{ id: `txn_${i}`, type: 'adjustment', reportingCategory: 'dispute', amount, fee: 0n },
        ...{ net: amount, currency: 'usd', exchangeRate: null, fees: [], sourceId: 'du_1' },
        createdAt: NOW,
      })),
    });

    it('until a founder has heard of it, and with the day on which it came back', async () => {
      await asApp(db.sql, async (tx) => {
        const { came, tell } = await watched(tx);
        const [one, other] = [refund(1000n), refund(500n, { status: 'pending' })];
        expect(await came([one, other])).toEqual([]);
        const failed = { ...one, status: 'failed', failure: 'lost_or_stolen_card' };
        const word = [one.id, 'lost_or_stolen_card', NOW];
        expect(await came([failed, other])).toEqual([word]);
        expect(await came([failed, other], [], LATER)).toEqual([word]);
        await tell(failed);
        expect(await came([failed, other])).toEqual([]);
        // One that somebody took back before it was sent did not fail.
        expect(await came([failed, { ...other, status: 'canceled' }])).toEqual([]);
        // And one that had failed before we heard of it.
        const third = back(1n, 'declined');
        expect(await came([failed, other, third])).toEqual([[third.id, 'declined', NOW]]);
      });
    });

    it('not while the bank has the money, and once it is with us again', async () => {
      await asApp(db.sql, async (tx) => {
        const { came } = await watched(tx);
        const whole = back(2999n);
        expect(await came([whole], [dispute(false)])).toEqual([]);
        expect(await came([whole], [dispute(true)], LATER)).toEqual([
          [whole.id, 'lost_or_stolen_card', NOW],
        ]);
      });
    });

    it('and none whose money has gone back since, to the cent', async () => {
      await asApp(db.sql, async (tx) => {
        const { came } = await watched(tx);
        const first = back(500n);
        // What went before it says nothing about it.
        const before = refund(500n, { createdAt: new Date(NOW.getTime() - 1000) });
        expect(await came([before, first])).toHaveLength(1);
        expect(await came([before, first, refund(499n)])).toHaveLength(1);
        expect(await came([before, first, refund(500n, { status: 'pending' })])).toEqual([]);
      });
    });

    it('and of one that was tried again, only the last try', async () => {
      await asApp(db.sql, async (tx) => {
        const { order, came } = await watched(tx);
        const theirs = back(2999n);
        expect(await came([theirs])).toHaveLength(1);
        const [ours] = await tx<{ id: string }[]>`
          INSERT INTO refunds (order_id, amount_cents, path, reason, status, created_at)
          VALUES (${order.orderId}, 2999, 'review', 'not_working', 'pending', ${LATER}) RETURNING id
        `;
        const again = back(2999n, 'declined');
        expect(await came([theirs, { ...again, refundId: ours?.id ?? '' }], [], LATER)).toEqual([
          [again.id, 'declined', LATER],
        ]);
      });
    });
  });

  it('say when all of the money goes back, when it has arrived, and when it is here again', async () => {
    const order = await seedOrder(db.sql, { taxCents: 243n });
    await asApp(db.sql, async (tx) => {
      const stands = async (...refunds: RefundFacts[]) => {
        await followRefunds(tx, own(order), facts(3242n, 243n, refunds), NOW);
        const { state, out } = await saleMoney(tx, order.orderId);
        return [state, ...out.map(({ id }) => id)];
      };
      expect(await stands()).toEqual(['here']);
      const part = refund(3241n);
      expect(await stands(part)).toEqual(['part', part.id]);
      const rest = refund(1n, { status: 'pending' });
      expect(await stands(part, rest)).toEqual(['leaving', part.id, rest.id]);
      const whole = { ...rest, status: 'succeeded' };
      expect(await stands(whole, part)).toEqual(['back', part.id, rest.id]);
      // The bank could not accept the first one, so the buyer has a cent.
      const failed = { ...part, status: 'failed' };
      expect(await stands(failed, whole)).toEqual(['part', rest.id]);
      expect(await stands(failed, { ...rest, status: 'canceled' })).toEqual(['here']);
    });
  });

  it('of a second payment say nothing of the sale’s money', async () => {
    const order = await seedOrder(db.sql);
    await asApp(db.sql, async (tx) => {
      const second = await paidAgain(tx, order, 'pi_2');
      await followRefunds(tx, second, facts(2999n, 0n, [refund(2999n)]), NOW);
      expect(await saleMoney(tx, order.orderId)).toMatchObject({ state: 'here', out: [] });
    });
  });

  it('are the rows that we asked with, and new ones for what somebody did at Stripe', async () => {
    const [order, another] = [await seedOrder(db.sql), await seedOrder(db.sql)];
    await asApp(db.sql, async (tx) => {
      const decide = {
        reason: 'fraud_warning',
        left: { leftCents: 2999n, leftTaxCents: 0n },
      } as const;
      expect(await refundByItself(tx, own(order), { ...decide, now: NOW })).toBe(true);
      expect(await refundByItself(tx, own(another), { ...decide, now: NOW })).toBe(true);
      const [mine, theirs] = [
        await refundToSend(tx, own(order), 'pi_1'),
        await refundToSend(tx, own(another), 'pi_2'),
      ];
      expect(mine).toEqual({
        ...{ refundId: expect.any(String), orderId: order.orderId, paymentIntentId: 'pi_1' },
        ...{ reason: null, tries: 0 },
      });
      const refunds = [
        // Notes that somebody typed in, and another order's row.
        refund(1n, { refundId: 'as agreed' }),
        refund(1n, { refundId: theirs?.refundId ?? '' }),
        refund(2997n, { refundId: mine?.refundId ?? '', status: 'requires_action' }),
      ];
      await followRefunds(tx, own(order), facts(2999n, 0n, refunds), LATER);
      expect(await rows(tx, order)).toEqual([
        // As it was decided before the others were made.
        ['automatic', 'pending', 2997, 0],
        ['external', 'succeeded', 1, 0],
        ['external', 'succeeded', 1, 0],
      ]);
      expect(await rows(tx, another)).toEqual([['automatic', 'pending', 2999, 0]]);
      // It is at Stripe now.
      expect(await refundToSend(tx, own(order), 'pi_1')).toBeNull();
    });
  });

  it('are not touched when nothing happened since', async () => {
    const order = await seedOrder(db.sql);
    await asApp(db.sql, async (tx) => {
      const seen = facts(2999n, 0n, [refund(1000n)]);
      const when = async () => {
        const [row] =
          await tx`SELECT updated_at AS at FROM refunds WHERE order_id = ${order.orderId}`;
        return row?.at;
      };
      await followRefunds(tx, own(order), seen, NOW);
      await followRefunds(tx, own(order), seen, LATER);
      expect(await when()).toEqual(NOW);
      const [first] = seen.refunds;
      const failed = first ? [{ ...first, status: 'failed' }] : [];
      const left = await followRefunds(tx, own(order), { ...seen, refunds: failed }, LATER);
      expect(left).toMatchObject({ leftCents: 2999n, leftTaxCents: 0n });
      expect(await when()).toEqual(LATER);
    });
  });

  it('are ours only once for a payment, whoever decides', async () => {
    const order = await seedOrder(db.sql);
    const { orderId } = order;
    const ours = (tx: postgres.TransactionSql, more: Record<string, string> = {}) =>
      tx`INSERT INTO refunds ${tx({ order_id: orderId, amount_cents: 2999, path: 'self_serve', status: 'pending', ...more })}`;
    await asApp(db.sql, async (tx) => {
      await ours(tx);
      // Of Stripe's dashboard, and of the second payment, there may be more.
      await ours(tx, { path: 'external' });
      await paidAgain(tx, order, 'pi_2');
      await ours(tx, { second_payment_id: 'pi_2' });
      await tx`UPDATE refunds SET status = 'failed' WHERE order_id = ${orderId} AND path = 'self_serve'`;
      await ours(tx);
    });
    for (const status of ['requested', 'pending', 'succeeded']) {
      const twice = asApp(db.sql, async (tx) => {
        await ours(tx, { status });
        await ours(tx);
      });
      await expect(twice).rejects.toThrow('refunds_one_of_ours');
    }
  });

  it('are told to Stripe with what a buyer asked for, or what we found', async () => {
    const order = await seedOrder(db.sql);
    const told = (path: string, reason: string | null) =>
      asApp(db.sql, async (tx) => {
        await tx`
          INSERT INTO refunds (order_id, amount_cents, path, reason, status)
          VALUES (${order.orderId}, 2999, ${path}, ${reason}, 'pending')
        `;
        return (await refundToSend(tx, own(order), 'pi_1'))?.reason;
      });
    expect(await told('self_serve', null)).toBe('requested_by_customer');
    expect(await told('review', 'not_working')).toBe('requested_by_customer');
    expect(await told('automatic', 'paid_twice')).toBe('duplicate');
    expect(await told('automatic', 'fraud_warning')).toBeNull();
  });

  it('wait for the sweep once they are decided, and no longer than that', async () => {
    const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    const wanted = [
      { status: 'pending', updated_at: at(2) },
      { status: 'pending', updated_at: at(1) },
      { status: 'requested', updated_at: at(1) },
      { status: 'pending', updated_at: at(1), stripe_refund_id: 're_there' },
      { status: 'canceled', updated_at: at(1) },
    ];
    const seeded: SeededOrder[] = [];
    for (const row of wanted) {
      const order = await seedOrder(db.sql);
      seeded.push(order);
      const of = { order_id: order.orderId, amount_cents: 2999, path: 'self_serve' };
      await db.sql`INSERT INTO refunds ${db.sql({ ...of, ...row })}`;
    }
    const [second, first] = seeded.map(({ paymentIntentId }) => paymentIntentId);
    const waiting = async (before: Date, limit = 10) =>
      (await unsentRefunds(db.sql, before, limit)).map((one) => one.paymentIntentId);
    expect(await waiting(at(3))).toEqual([first, second]);
    expect(await waiting(at(3), 1)).toEqual([first]);
    expect(await waiting(at(2))).toEqual([first]);
    expect(await waiting(at(1))).toEqual([]);
  });
});
