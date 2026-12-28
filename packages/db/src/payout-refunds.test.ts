import { generateKeyEntry, parseKeyring } from '@sp/domain';
import { beforeAll, describe, expect, it } from 'vitest';

import { balances } from './balances';
import type { SeededOrder, SeededStreamer } from './fixtures';
import type { TransactionalQueue } from './messages';
import { findFaults, MONEY_CHECKS, moneyCheck } from './money-checks';
import { approveBatch, draftPayouts, payoutBatch } from './payout-batches';
import {
  bankFileStore,
  byBankFile,
  exportPayoutBatch,
  takeBankFile,
  type PayoutExportDeps,
} from './payout-export';
import { markPayoutArrived, markPayoutFailed, markPayoutsPaid } from './payout-results';
import { books, seedPayee } from './test-books';
import { useSales } from './test-sales';

const key = (name: string) => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, name);
const keys = { sealing: key('SEALING_KEYS'), accounts: key('ACCOUNT_HASH_KEYS') };
const queue: TransactionalQueue = { send: async () => 'job' };

/**
 * AT-14 from end to end (plan 5.5, T23, P4; Creator Terms 14.6 and 36.24): sales, refunds and batches
 * by the code that does them in production. What an inviter was paid for a sale that is refunded
 * afterwards is the company's loss. What the streamer themselves was paid comes off their next payout.
 */
describe('AT-14 a refund after the payout', () => {
  const sales = useSales();
  let founderId = '';
  /** Invited Maya. */
  let bo: SeededStreamer;
  let maya: SeededStreamer;
  let sold: SeededOrder[] = [];

  const deps = (): PayoutExportDeps => {
    const clock = () => sales.now;
    const provider = byBankFile(bankFileStore(sales.app, keys, clock));
    return { sql: sales.app, sealing: keys.sealing, provider, clock };
  };
  const seen = async (batchId: string) => {
    const batch = await payoutBatch(sales.app, batchId, sales.now);
    if (!batch) throw new Error('no such batch');
    return batch;
  };
  const approved = async () => {
    const drafted = await draftPayouts(sales.app, sales.now);
    const { id: batchId, digest } = await seen(drafted?.batchId ?? '');
    const by = { founderId, requestId: 'r', now: sales.now };
    expect(await approveBatch(sales.app, queue, { batchId, digest, ...by })).toBe('approved');
    return batchId;
  };
  /** The worker hands it over, and a founder takes the file to the bank. */
  const toTheBank = async (batchId: string) => {
    expect(await exportPayoutBatch(deps(), batchId)).toBe('exported');
    const { fileTakenAt } = await seen(batchId);
    const file = await takeBankFile(sales.app, keys.sealing, {
      ...{ batchId, founderId, seen: { fileTakenAt }, now: sales.now },
    });
    if (typeof file === 'string' || !('content' in file)) throw new Error(JSON.stringify(file));
    return file.content;
  };
  const context = () => ({ queue, actor: `founder:${founderId}`, requestId: 'r', now: sales.now });
  const paid = async (batchId: string) => {
    const open = (await seen(batchId)).payouts.filter(({ status }) => status === 'exported');
    const cents = open.reduce((sum, { amountCents }) => sum + amountCents, 0n);
    const marked = await markPayoutsPaid(sales.app, context(), {
      ...{ batchId, payoutId: null, reference: 'SP-1' },
      seen: { transfers: open.length, cents },
    });
    expect(marked).toBe('marked');
  };
  const money = ({ creatorId }: SeededStreamer) => balances(sales.app, creatorId, sales.now);
  /** The last posting for an order. */
  const lastLines = async (order: SeededOrder) => (await sales.groups(order)).at(-1)?.lines ?? [];
  const absorbed = ['referrer_absorbed', 'company_cost', -127];

  beforeAll(async () => {
    const [founder] = await sales.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('ada@group.test', 'ada@group.test') RETURNING id
    `;
    founderId = founder?.id ?? '';
    await sales.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  /** On 4 January Bo sells four games, and Maya, whom Bo invited, sells five. On 1 March both are due. */
  const january = async () => {
    await sales.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`TRUNCATE payout_items, payouts, payout_batches, payout_files, payout_profiles CASCADE`;
    });
    sales.now = new Date('2027-01-04T20:00:00Z');
    bo = await sales.streamer();
    maya = await sales.streamer(bo);
    for (let i = 0; i < 4; i += 1) await sales.sale({ code: bo.code });
    sold = [];
    for (let i = 0; i < 5; i += 1) sold.push(await sales.sale({ code: maya.code }));
    for (const { creatorId } of [bo, maya]) await seedPayee(sales.sql, keys, creatorId);
    const book = books(() => sales.sql, sales.now);
    await book.checked({ ...maya, inviter: { ...bo } }, 'passed');
    sales.now = new Date('2027-03-01T06:00:00Z');
  };

  it('comes when the inviter’s share is at the bank, or was paid: they keep it, and owe nothing', async () => {
    await january();
    // Four sales of 762 cents, and 127 of each of Maya's five.
    expect(await money(bo)).toMatchObject({ clearedCents: 3048n + 635n });
    const march = await approved();
    const file = await toTheBank(march);
    expect(file).toContain('USD 36.83');
    expect(file).toContain('USD 38.10');

    // While both transfers are on their way.
    const [first, second, third] = sold;
    if (!first || !second || !third) throw new Error('nothing sold');
    expect(await sales.refundAll(first)).toMatchObject({ moved: 'taken_back' });
    expect(await lastLines(first)).toContainEqual(absorbed);
    expect(await money(bo)).toMatchObject({ inPayoutCents: 3683n, clearedCents: 0n });
    expect(await money(maya)).toMatchObject({ inPayoutCents: 3810n, clearedCents: -762n });
    // The batch is not worked out again: our bank has it.
    expect((await seen(march)).payouts.map(({ amountCents }) => amountCents)).toEqual([
      ...[3810n, 3683n],
    ]);

    // After both have arrived.
    sales.later(2);
    await paid(march);
    expect(await sales.refundAll(second)).toMatchObject({ moved: 'taken_back' });
    expect(await lastLines(second)).toContainEqual(absorbed);
    expect(await money(bo)).toMatchObject({ paidCents: 3683n, clearedCents: 0n });
    expect(await money(maya)).toMatchObject({ paidCents: 3810n, clearedCents: -1524n });

    // April pays neither, and asks neither for anything.
    sales.now = new Date('2027-04-01T06:00:00Z');
    expect((await draftPayouts(sales.app, sales.now))?.payouts).toBe(0);
    // What Maya earns next makes up for it first; the inviter's share of it is theirs in full.
    for (let i = 0; i < 9; i += 1) await sales.sale({ code: maya.code });
    sales.now = new Date('2027-05-03T06:00:00Z');
    const may = await approved();
    const payouts = (await seen(may)).payouts.map(({ creatorId, amountCents }) => ({
      ...{ creatorId, amountCents },
    }));
    expect(payouts).toEqual([{ creatorId: maya.creatorId, amountCents: 9n * 762n - 1524n }]);
    expect((await money(bo)).clearedCents).toBe(9n * 127n);
    // No line of a payout is on the account of anybody but its payee, and none is below zero.
    const [least] = await sales.sql<{ cents: string }[]>`
      SELECT min(amount_cents)::text AS cents FROM payouts
    `;
    expect(BigInt(least?.cents ?? '0')).toBeGreaterThan(0n);
  });

  it('comes before the bank has the batch: the share is taken back from the inviter’s next money', async () => {
    await january();
    const [first, second] = sold;
    if (!first || !second) throw new Error('nothing sold');
    // In a draft it is worked out again, so nobody approves what is no longer so.
    const drafted = await draftPayouts(sales.app, sales.now);
    const before = await seen(drafted?.batchId ?? '');
    await sales.refundAll(first);
    const by = { batchId: before.id, digest: before.digest, founderId, requestId: 'r' };
    expect(await approveBatch(sales.app, queue, { ...by, now: sales.now })).toBe('changed');
    const after = await seen(before.id);
    expect(after.payouts.map(({ amountCents }) => amountCents)).toEqual([3683n - 127n, 3048n]);

    // Approved, and not at the bank yet: it pays what was approved, and the next one evens it out.
    const again = { ...by, digest: after.digest, now: sales.now };
    expect(await approveBatch(sales.app, queue, again)).toBe('approved');
    await sales.refundAll(second);
    expect(await lastLines(second)).toContainEqual(['referral_reversal', bo.creatorId, -127]);
    expect(await money(bo)).toMatchObject({ inPayoutCents: 3556n, clearedCents: -127n });
    await toTheBank(before.id);
    await paid(before.id);
    expect(await money(bo)).toMatchObject({ paidCents: 3556n, clearedCents: -127n });
  });

  it('comes after a transfer that the bank sent back: that share was not paid after all', async () => {
    await january();
    const [first, second] = sold;
    if (!first || !second) throw new Error('nothing sold');
    const batchId = await approved();
    await toTheBank(batchId);
    await sales.refundAll(first);
    const payout = (await seen(batchId)).payouts.find((one) => one.creatorId === bo.creatorId);
    sales.later(3);
    const failed = await markPayoutFailed(sales.app, context(), {
      ...{ payoutId: payout?.id ?? '', failure: 'returned', reason: 'Closed.', newDetails: true },
      ...{ feeCents: 0n, seen: { status: 'exported', leftAt: payout?.leftAt ?? null } },
      notice: () => ({ kind: 'payout', subject: 'x', body: 'x' }),
    });
    expect(failed).toBe('marked');
    // What the company bore while it was out stays the company's, and is Bo's to be paid again.
    expect((await money(bo)).clearedCents).toBe(3683n);
    await sales.refundAll(second);
    expect(await lastLines(second)).toContainEqual(['referral_reversal', bo.creatorId, -127]);
    expect((await money(bo)).clearedCents).toBe(3683n - 127n);
  });

  // Creator Terms 36.26: a share that was paid is not taken back, whatever our books said meanwhile.
  it('comes while we thought that the transfer had failed: the company bears it once it turns out', async () => {
    await january();
    const [refunded, disputed, before] = sold;
    if (!refunded || !disputed || !before) throw new Error('nothing sold');
    const batchId = await approved();
    await toTheBank(batchId);
    await sales.refundAll(before);
    const payoutOf = async ({ creatorId }: SeededStreamer) => {
      const payout = (await seen(batchId)).payouts.find((one) => one.creatorId === creatorId);
      if (!payout) throw new Error('not in the batch');
      return payout;
    };
    const { id: payoutId, leftAt } = await payoutOf(bo);
    const notice = () => ({ kind: 'payout', subject: 'x', body: 'x' }) as const;
    sales.later(3);
    const failed = await markPayoutFailed(sales.app, context(), {
      ...{ payoutId, failure: 'not_sent', reason: 'Not sent.', newDetails: false, feeCents: 0n },
      ...{ seen: { status: 'exported', leftAt }, notice },
    });
    expect(failed).toBe('marked');
    sales.later(1);
    await sales.refundAll(refunded);
    await sales.dispute(disputed);
    await sales.settle(disputed);
    for (const order of [refunded, disputed]) {
      expect(await lastLines(order)).toContainEqual(['referral_reversal', bo.creatorId, -127]);
    }
    expect((await money(bo)).clearedCents).toBe(3683n - 254n);

    const { failedAt } = await payoutOf(bo);
    sales.later(1);
    const arrived = { payoutId, failedAt: failedAt ?? sales.now, reference: 'SP-1', notice };
    expect(
      await markPayoutArrived(sales.app, context(), { ...arrived, reason: 'On our statement.' }),
    ).toBe('marked');
    expect(await money(bo)).toMatchObject({ paidCents: 3683n, clearedCents: 0n });
    for (const order of [refunded, disputed, before]) {
      expect(await lastLines(order)).toContainEqual(absorbed);
      expect((await sales.standing(order)).filter((cents) => cents !== 0)).toEqual([]);
      expect((await sales.sums(order))[bo.creatorId]).toBe(127);
    }
    // Nobody else has more or less than before, and the books still agree with the money.
    expect(await sales.sums(refunded)).toMatchObject({
      ...{ [maya.creatorId]: 0, company_cost: -127 - 159 },
    });
    for (const check of MONEY_CHECKS) {
      const ids = { order: sold.map(({ orderId }) => orderId), payout: [payoutId], streamer: [] };
      const about = { ids: ids[moneyCheck(check).of], now: sales.now };
      expect(await findFaults(sales.app, check, about), check).toEqual([]);
    }
    // And if the refund does not reach the buyer in the end, the company gets that back.
    const [refund] = await sales.sql<{ id: string }[]>`
      SELECT id FROM refunds WHERE order_id = ${refunded.orderId}
    `;
    await sales.sentBack({ id: refund?.id ?? '' });
    await sales.settle(refunded);
    expect(await sales.sums(refunded)).toMatchObject({
      ...{ [maya.creatorId]: 762, [bo.creatorId]: 127, company_cost: 0 },
    });
  });
});
