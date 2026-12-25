import { randomUUID } from 'node:crypto';

import { generateKeyEntry, parseKeyring } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { acceptFewBuyers } from './balances';
import type { TransactionalQueue } from './messages';
import {
  approveBatch,
  draftPayouts,
  firstPayoutsToCheck,
  payoutBatch,
  payoutBatches,
  PAYOUT_EXPORT_JOB,
  refreshDraft,
} from './payout-batches';
import { books, seedPayee, type PayeeToSeed, type Streamer } from './test-books';
import { atOnce, payOut, useMigratedDatabase } from './test-helpers';

const DAY = 86_400_000;
/** Monday, the first working day of March. */
const MARCH = new Date('2027-03-01T06:00:00Z');
const later = (days: number, from = MARCH) => new Date(from.getTime() + days * DAY);
const APRIL = new Date('2027-04-01T06:00:00Z');

describe('the monthly payout batch (plan 7.2, P8)', () => {
  const db = useMigratedDatabase();
  const book = books(() => db.sql, MARCH);
  const key = (name: string) => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, name);
  const keys = { sealing: key('SEALING_KEYS'), accounts: key('ACCOUNT_HASH_KEYS') };
  let app: postgres.Sql;
  let founderId = '';
  const jobs: { name: string; payload: unknown }[] = [];
  const queue: TransactionalQueue = {
    send: async (name, { payload }) => {
      jobs.push({ name, payload });
      return 'job';
    },
  };

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const [founder] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('ada@group.test', 'ada@group.test') RETURNING id
    `;
    founderId = founder?.id ?? '';
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });
  // Batches are of the whole company, so each test begins without any.
  beforeEach(async () => {
    jobs.length = 0;
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`TRUNCATE payout_items, payouts, payout_batches, payout_files, payout_profiles CASCADE`;
      await tx`UPDATE creators SET first_payout_at = NULL`;
    });
  });

  const payee = (of: Streamer, details?: PayeeToSeed) =>
    seedPayee(db.sql, keys, of.creatorId, details);
  /** Somebody with three old sales and checked details: $22.86, or what each sale is said to pay. */
  const ready = async (cents = 1000n) => {
    const by = await book.streamer();
    await payee(by);
    return { by, sales: await book.enoughSales(by, cents) };
  };
  /** What a batch pays, as the tables say: whom, how much, and by which lines. */
  const pays = async (batchId: string) => {
    const rows = await db.sql<{ creatorId: string; cents: string; lines: string[] }[]>`
      SELECT p.creator_id AS "creatorId", p.amount_cents::text AS cents,
        array_agg(i.ledger_entry_id ORDER BY i.ledger_entry_id) AS lines
      FROM payouts p JOIN payout_items i ON i.payout_id = p.id
      WHERE p.batch_id = ${batchId} GROUP BY p.id
    `;
    return new Map(rows.map((row) => [row.creatorId, row]));
  };
  const audits = (batchId: string) => db.sql`
    SELECT actor, action, before, after FROM audit_log
    WHERE entity = ${`payout_batch:${batchId}`} ORDER BY id
  `;
  const draft = async (now = MARCH) => {
    const made = await draftPayouts(app, now);
    if (!made) throw new Error('no draft');
    return made;
  };
  const seen = async (batchId: string, now = MARCH) => {
    const batch = await payoutBatch(app, batchId, now);
    if (!batch) throw new Error('no batch');
    return batch;
  };
  const approve = async (batchId: string, digest?: string, now = MARCH) =>
    approveBatch(app, queue, {
      ...{ batchId, founderId, requestId: 'req_payout', now },
      digest: digest ?? (await seen(batchId, now)).digest,
    });

  describe('drafting (step 1)', () => {
    it('takes everybody whose cleared money can be paid, and nobody else', async () => {
      const maya = await ready();
      const erik = await ready(2000n);
      const unscreened = await ready();
      await payee(unscreened.by, { checked: false });
      const refused = await ready();
      await db.sql`UPDATE payout_profiles SET needs_update_at = now() WHERE creator_id = ${refused.by.creatorId}`;
      const onHold = await ready();
      await book.hold({ creatorId: onHold.by.creatorId }, 'dispute_rate');
      const little = await ready(800n);
      const unsold = await book.streamer();
      await payee(unsold);
      const noDetails = await book.streamer();
      await book.enoughSales(noDetails, 1000n);

      const { batchId, payouts } = await draft();
      expect(payouts).toBe(2);
      const paid = await pays(batchId);
      expect([...paid.keys()].sort()).toEqual([maya.by.creatorId, erik.by.creatorId].sort());
      expect(paid.get(maya.by.creatorId)).toMatchObject({
        cents: '3000',
        lines: maya.sales.map((s) => s.commission).sort(),
      });
      expect(paid.get(erik.by.creatorId)?.cents).toBe('6000');
      expect(paid.has(little.by.creatorId)).toBe(false);
      expect(await audits(batchId)).toMatchObject([
        {
          actor: 'system:payout-draft',
          action: 'payout_batch.draft',
          before: null,
          after: { period: '2027-03-01', payouts: 2, cents: '9000' },
        },
      ]);
    });

    it('makes one batch a month, however often and however many jobs run', async () => {
      await ready();
      const made = await atOnce(
        db.sql,
        (tx) => tx`SELECT pg_advisory_xact_lock(hashtextextended('payout_batches:draft', 0))`,
        [() => draftPayouts(app, MARCH), () => draftPayouts(app, MARCH)],
      );
      expect(made.filter(Boolean)).toHaveLength(1);
      await ready();
      expect(await draftPayouts(app, later(9))).toBeNull();
      expect(await payoutBatches(app)).toMatchObject([
        { period: '2027-03-01', status: 'draft', payouts: 1, totalCents: 3000n },
      ]);
    });

    it('has a batch for a month in which nobody can be paid', async () => {
      const { batchId, payouts } = await draft();
      expect(payouts).toBe(0);
      expect(await seen(batchId)).toMatchObject({ period: '2027-03-01', payouts: [] });
      expect(await approve(batchId)).toBe('empty');
      expect(jobs).toEqual([]);
    });

    it('moves a draft that nobody approved to the next month, with what has cleared since', async () => {
      const { by, sales } = await ready();
      const { batchId } = await draft();
      // Paid 10 days before the March batch, so it clears after it, and is old enough in April.
      const next = await book.sale(by, 10, { cents: 500n });
      expect(await draftPayouts(app, later(30))).toBeNull();
      expect(await draft(APRIL)).toEqual({ batchId, payouts: 1 });
      expect(await seen(batchId, APRIL)).toMatchObject({
        period: '2027-04-01',
        cutoffAt: APRIL,
        payouts: [{ amountCents: 3500n }],
      });
      const lines = [...sales, next].map((s) => s.commission).sort();
      expect((await pays(batchId)).get(by.creatorId)?.lines).toEqual(lines);
      expect(await payoutBatches(app)).toHaveLength(1);
      expect((await audits(batchId)).at(-1)).toMatchObject({
        before: { period: '2027-03-01', payouts: 1, cents: '3000' },
        after: { period: '2027-04-01', payouts: 1, cents: '3500' },
      });
    });

    it('leaves alone what an earlier batch pays, and takes what it could not pay', async () => {
      const [maya, erik] = [await ready(), await ready()];
      await payOut(
        db.sql,
        maya.by.creatorId,
        maya.sales.map((s) => s.commission),
        { to: 'approved' },
      );
      await payOut(
        db.sql,
        erik.by.creatorId,
        erik.sales.map((s) => s.commission),
        { to: 'failed' },
      );
      await payee(erik.by);
      const { batchId } = await draft();
      expect([...(await pays(batchId)).keys()]).toEqual([erik.by.creatorId]);
    });
  });

  describe('working a draft out again', () => {
    const refresh = (batchId: string, now = later(1)) =>
      refreshDraft(app, { batchId, founderId, now });

    it('takes up who can be paid by now, for what had cleared by its cutoff', async () => {
      const maya = await ready();
      const erik = await book.streamer();
      await book.enoughSales(erik, 1000n);
      // Clears two days after the cutoff.
      await book.sale(maya.by, 12, { cents: 900n });
      const { batchId } = await draft();
      expect(await refresh(batchId)).toBe('unchanged');
      await payee(erik);
      expect(await refresh(batchId, later(3))).toBe('changed');
      const paid = await pays(batchId);
      expect(paid.get(erik.creatorId)?.cents).toBe('3000');
      expect(paid.get(maya.by.creatorId)?.cents).toBe('3000');
      expect((await seen(batchId)).cutoffAt).toEqual(MARCH);
      expect((await audits(batchId)).slice(1)).toMatchObject([
        {
          actor: `founder:${founderId}`,
          action: 'payout_batch.refresh',
          before: { payouts: 1, cents: '3000' },
          after: { payouts: 2, cents: '6000' },
        },
      ]);
    });

    it('is for a draft only', async () => {
      await ready();
      const { batchId } = await draft();
      expect(await approve(batchId)).toBe('approved');
      expect(await refresh(batchId)).toBe('not_a_draft');
      expect(await refresh(randomUUID())).toBe('not_a_draft');
    });
  });

  describe('approving (step 2)', () => {
    it('approves what the founder saw, and has it handed over', async () => {
      const { by } = await ready();
      const { batchId } = await draft();
      expect(await approve(batchId, undefined, later(1))).toBe('approved');
      expect(await seen(batchId)).toMatchObject({
        status: 'approved',
        approvedBy: 'ada@group.test',
        approvedAt: later(1),
        payouts: [{ creatorId: by.creatorId, status: 'included' }],
      });
      expect(jobs).toEqual([{ name: PAYOUT_EXPORT_JOB, payload: { batchId } }]);
      expect((await audits(batchId)).at(-1)).toMatchObject({
        actor: `founder:${founderId}`,
        action: 'payout_batch.approve',
        after: { period: '2027-03-01', payouts: 1, cents: '3000' },
      });
      expect(await approve(batchId)).toBe('not_a_draft');
      expect(jobs).toHaveLength(1);
    });

    // The note of the M0 review under M2b.6.
    it('a sale refunded since the draft is not paid, and the founder looks again', async () => {
      const [maya, erik] = [await ready(1000n), await ready(1000n)];
      const { batchId } = await draft();
      const { digest } = await seen(batchId);
      const fourth = await book.sale(erik.by, 50, { cents: 400n });
      const [first] = maya.sales;
      if (!first) throw new Error('no sale');
      await book.refund(first);

      expect(await approve(batchId, digest)).toBe('changed');
      expect(jobs).toEqual([]);
      const now = await seen(batchId);
      // $20.00 from two buyers is no first payout. Erik's is worked out again as well.
      expect(now).toMatchObject({
        status: 'draft',
        payouts: [{ creatorId: erik.by.creatorId, amountCents: 3400n }],
      });
      expect((await pays(batchId)).get(erik.by.creatorId)?.lines).toContain(fourth.commission);
      expect((await audits(batchId)).at(-1)).toMatchObject({
        actor: `founder:${founderId}`,
        action: 'payout_batch.refresh',
        before: { payouts: 2, cents: '6000' },
        after: { payouts: 1, cents: '3400' },
      });
      expect(await approve(batchId, now.digest)).toBe('approved');
    });

    it('nor is anybody whose payouts were put on hold, or whose details changed', async () => {
      const [maya, erik, sam] = [await ready(), await ready(), await ready()];
      const { batchId } = await draft();
      const { digest } = await seen(batchId);
      await book.hold({ creatorId: maya.by.creatorId }, 'fraud_review', later(0.5));
      await payee(erik.by, { checked: false });
      expect(await approve(batchId, digest)).toBe('changed');
      expect([...(await pays(batchId)).keys()]).toEqual([sam.by.creatorId]);
    });

    it('whoever can be paid since is not added behind the founder’s back', async () => {
      await ready();
      const { batchId } = await draft();
      const { digest } = await seen(batchId);
      await ready();
      expect(await approve(batchId, digest)).toBe('approved');
      expect((await seen(batchId)).payouts).toHaveLength(1);
    });

    it('refuses figures that another founder has changed meanwhile', async () => {
      await ready();
      const { batchId } = await draft();
      const { digest } = await seen(batchId);
      await ready();
      await refreshDraft(app, { batchId, founderId, now: MARCH });
      expect(await approve(batchId, digest)).toBe('changed');
      expect((await seen(batchId)).status).toBe('draft');
      // The same figures of another month are other figures.
      const now = await seen(batchId);
      await draft(APRIL);
      expect(await approve(batchId, now.digest)).toBe('changed');
    });

    it('two founders at once approve it once', async () => {
      await ready();
      const { batchId } = await draft();
      const { digest } = await seen(batchId);
      const results = await atOnce(
        db.sql,
        (tx) => tx`SELECT 1 FROM payout_batches WHERE id = ${batchId} FOR UPDATE`,
        [() => approve(batchId, digest), () => approve(batchId, digest)],
      );
      expect(results.sort()).toEqual(['approved', 'not_a_draft']);
      expect(jobs).toHaveLength(1);
    });

    it('without the job to hand it over, it is not approved; and only a founder approves', async () => {
      const { by } = await ready();
      const { batchId } = await draft();
      const { digest } = await seen(batchId);
      const input = { batchId, digest, founderId, requestId: 'req_payout', now: MARCH };
      const broken: TransactionalQueue = {
        send: async () => {
          throw new Error('no queue');
        },
      };
      await expect(approveBatch(app, broken, input)).rejects.toThrow('no queue');
      await expect(approveBatch(app, queue, { ...input, founderId: by.userId })).rejects.toThrow(
        'only a founder approves a payout batch',
      );
      expect((await seen(batchId)).status).toBe('draft');
      expect((await audits(batchId)).map(({ action }) => action)).toEqual(['payout_batch.draft']);
    });
  });

  describe('what a founder looks at', () => {
    it('the largest first, with who is new, whose details changed and what is open', async () => {
      const [maya, erik, sam] = [await ready(1000n), await ready(2500n), await ready(2500n)];
      await book.sale(erik.by, 20);
      // Erik was paid before, by the details he has changed since; Sam by the same ones.
      const before = async (who: typeof maya) => {
        const [first] = who.sales;
        await payOut(db.sql, who.by.creatorId, first ? [first.commission] : []);
      };
      await before(erik);
      await payee(erik.by, { name: 'Erik Holm AB', country: 'NO' });
      await before(sam);
      await db.sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        // Theirs were earlier months.
        await tx`UPDATE payout_batches SET period = period - interval '80 years'`;
      });
      await db.sql`
        INSERT INTO founder_queue_items (kind, subject, evidence)
        VALUES ('alert', ${`creator:${maya.by.creatorId}`}, '{"text": "Look at this"}')
      `;
      const { batchId } = await draft();
      const { payouts } = await seen(batchId);
      expect(payouts).toMatchObject([
        {
          ...{ handle: erik.by.code.toLowerCase(), payee: 'Erik Holm AB', country: 'NO' },
          ...{ amountCents: 5762n, sales: 3, first: false, newDetails: true, openItems: 0 },
        },
        {
          ...{ payee: 'Test Payee', country: 'SE', amountCents: 5000n, first: false },
          newDetails: false,
        },
        {
          ...{ payee: 'Maya Lind', country: 'SE', amountCents: 3000n, sales: 3, first: true },
          ...{ byHand: false, newDetails: false, openItems: 1, account: 'active', heldFor: null },
        },
      ]);
    });

    it('a hold that was placed since, and how the account stands', async () => {
      const { by } = await ready();
      const { batchId } = await draft();
      const heldFor = async () => (await seen(batchId)).payouts[0]?.heldFor;
      const { creatorId } = by;
      await book.hold({ creatorId }, 'bank_change', later(1));
      expect(await heldFor()).toBe('bank_change');
      await book.release({ creatorId }, 'bank_change', later(2));
      await approve(batchId);
      // Once approved it pays by the details that it was approved with, and that hold is about others.
      await book.hold({ creatorId }, 'bank_change', later(3));
      expect(await heldFor()).toBeNull();
      await book.hold({ creatorId }, 'suspension', later(4));
      await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
      const [payout] = (await seen(batchId)).payouts;
      expect(payout).toMatchObject({ heldFor: 'suspension', account: 'suspended' });
      await book.release({ creatorId }, 'suspension', later(5));
      expect(await heldFor()).toBeNull();
    });

    it('of a draft, how many could be paid by now whom a founder has freed since', async () => {
      const checked = await ready();
      await payee(checked.by, { checked: false });
      const held = await ready();
      await book.hold({ creatorId: held.by.creatorId }, 'sanctions_match');
      const twice = await ready();
      await book.hold({ creatorId: twice.by.creatorId }, 'details_check');
      await book.hold({ creatorId: twice.by.creatorId }, 'fraud_review');
      const { batchId } = await draft();
      const since = async () => (await seen(batchId)).readySince;
      expect(await since()).toBe(0);

      await db.sql`
        UPDATE payout_profiles SET verified_at = ${later(1)}, sanctions_checked_at = ${later(1)}
        WHERE creator_id = ${checked.by.creatorId} AND verified_at IS NULL
      `;
      await book.release({ creatorId: held.by.creatorId }, 'sanctions_match', later(1));
      // Another hold still stands, so a refresh would not take them in.
      await book.release({ creatorId: twice.by.creatorId }, 'details_check', later(1));
      expect(await since()).toBe(2);
      // Whoever could be paid all along, and was not in it for another reason, is not news.
      await refreshDraft(app, { batchId, founderId, now: later(2) });
      expect([(await seen(batchId)).payouts.length, await since()]).toEqual([2, 0]);
    });

    it('nothing for a batch that is not there', async () => {
      expect(await payoutBatch(app, randomUUID(), MARCH)).toBeNull();
    });

    it('the digest is of whom it pays, how much and by which details', async () => {
      const maya = await ready();
      const { batchId } = await draft();
      const digests = new Set([(await seen(batchId)).digest]);
      const change = async (body: () => Promise<unknown>) => {
        await body();
        await refreshDraft(app, { batchId, founderId, now: MARCH });
        digests.add((await seen(batchId)).digest);
      };
      await change(() => payee(maya.by));
      await change(() => book.sale(maya.by, 60, { cents: 1n }));
      await change(() => ready());
      expect(digests.size).toBe(4);
      expect((await seen(batchId)).digest).toBe((await seen(batchId, later(9))).digest);
    });
  });

  describe('a first payout with fewer than 3 different buyers (Creator Terms 14.7)', () => {
    it('is on a list once a founder may check it, and goes with the draft after that', async () => {
      const waits = await book.streamer();
      await payee(waits);
      await book.sale(waits, 110, { cents: 1500n });
      await book.sale(waits, 111, { cents: 1500n });
      const early = await book.streamer();
      await payee(early);
      await book.sale(early, 60, { cents: 2500n });
      const little = await book.streamer();
      await payee(little);
      await book.sale(little, 110, { cents: 100n });
      await ready();

      const mine = async () =>
        (await firstPayoutsToCheck(app, MARCH)).filter((one) =>
          [waits, early, little].some(({ creatorId }) => creatorId === one.creatorId),
        );
      expect(await mine()).toEqual([
        {
          creatorId: waits.creatorId,
          handle: waits.code.toLowerCase(),
          ...{ buyers: 2, amountCents: 3000n },
        },
      ]);

      const { batchId } = await draft();
      expect((await pays(batchId)).has(waits.creatorId)).toBe(false);
      expect(
        await app.begin((tx) =>
          acceptFewBuyers(tx, { creatorId: waits.creatorId, founderId, now: MARCH }),
        ),
      ).toBe('accepted');
      expect(await mine()).toEqual([]);
      await refreshDraft(app, { batchId, founderId, now: MARCH });
      const { payouts } = await seen(batchId);
      expect(payouts.find(({ creatorId }) => creatorId === waits.creatorId)).toMatchObject({
        ...{ amountCents: 3000n, first: true, byHand: true },
      });
    });
  });
});
