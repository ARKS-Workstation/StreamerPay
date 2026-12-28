import { randomUUID } from 'node:crypto';

import {
  generateKeyEntry,
  parseKeyring,
  type PayoutInstruction,
  type PayoutProvider,
  type PayoutStatus,
} from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { balances } from './balances';
import { closeAccount } from './closing';
import { placeHold } from './holds';
import type { TransactionalQueue } from './messages';
import { approveBatch, draftPayouts, payoutBatch, refreshDraft } from './payout-batches';
import {
  bankFileStore,
  byBankFile,
  exportAgain,
  exportPayoutBatch,
  type FindPayoutProvider,
  takeBankFile,
} from './payout-export';
import {
  markPayoutArrived,
  markPayoutFailed,
  markPayoutsPaid,
  paidPayout,
  PAYOUT_PAID_TEMPLATE_ID,
  type PayoutFailedNotice,
  takeProviderStatuses,
} from './payout-results';
import { books, seedPayee, type Streamer } from './test-books';
import { atOnce, useMigratedDatabase } from './test-helpers';

const DAY = 86_400_000;
const MARCH = new Date('2027-03-01T06:00:00Z');
const days = (count: number, from = MARCH) => new Date(from.getTime() + count * DAY);
const key = (name: string) => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, name);

describe('what became of the transfers (plan 7.2 step 5, 7.3)', () => {
  const db = useMigratedDatabase();
  const book = books(() => db.sql, MARCH);
  const keys = { sealing: key('SEALING_KEYS'), accounts: key('ACCOUNT_HASH_KEYS') };
  let app: postgres.Sql;
  let founderId = '';
  let now = MARCH;
  const clock = () => now;
  const sent: unknown[] = [];
  const queue: TransactionalQueue = {
    send: async (name, { payload }) => {
      sent.push([name, payload]);
      return 'job';
    },
  };
  /** What the streamer would be told: only what it was given. */
  const notice: PayoutFailedNotice = (about) => ({
    kind: 'payout',
    subject: `${about.period} ${about.failure}`,
    body: JSON.stringify(about),
  });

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
  beforeEach(async () => {
    now = MARCH;
    sent.length = 0;
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`TRUNCATE payout_items, payouts, payout_batches, payout_files, payout_profiles CASCADE`;
      await tx`UPDATE creators SET first_payout_at = NULL`;
    });
  });

  const context = (at = now) => ({
    ...{ queue, actor: `founder:${founderId}`, requestId: 'req_mark', now: at },
  });
  const byBank = () => byBankFile(bankFileStore(app, keys, clock));
  const seen = async (batchId: string) => {
    const batch = await payoutBatch(app, batchId, now);
    if (!batch) throw new Error('no batch');
    return batch;
  };
  const ready = async (cents = 1000n) => {
    const by = await book.streamer();
    await seedPayee(db.sql, keys, by.creatorId);
    return { ...by, sales: await book.enoughSales(by, cents) };
  };
  const handOver = (batchId: string, provider: FindPayoutProvider = byBank()) =>
    exportPayoutBatch({ sql: app, sealing: keys.sealing, provider, clock }, batchId);
  /** A founder takes the bank file along. */
  const takeFile = async (batchId: string, at = now) => {
    const file = await takeBankFile(app, keys.sealing, {
      ...{ batchId, founderId, now: at },
      seen: { fileTakenAt: (await seen(batchId)).fileTakenAt },
    });
    if (typeof file === 'string' || !('content' in file)) throw new Error(JSON.stringify(file));
    return file.content;
  };
  /** The batch of the day, approved, and with whoever pays it unless told otherwise. */
  const batchOf = async (at: Date, provider: FindPayoutProvider | null = byBank()) => {
    now = at;
    const made = await draftPayouts(app, at);
    if (!made) throw new Error('no draft');
    const { batchId } = made;
    const { digest } = await seen(batchId);
    const approved = { batchId, digest, founderId, requestId: 'req_payout', now: at };
    expect(await approveBatch(app, queue, approved)).toBe('approved');
    if (provider) {
      expect(await handOver(batchId, provider)).toBe('exported');
      if ((await seen(batchId)).provider === 'bank_file') await takeFile(batchId);
    }
    sent.length = 0;
    return batchId;
  };
  const payoutOf = async (batchId: string, by: Streamer) => {
    const payout = (await seen(batchId)).payouts.find((one) => one.creatorId === by.creatorId);
    if (!payout) throw new Error('not in the batch');
    return payout;
  };
  const pay = async (batchId: string, by: Streamer | null = null, at = now) => {
    const open = (await seen(batchId)).payouts.filter(
      (one) => one.status === 'exported' && (!by || one.creatorId === by.creatorId),
    );
    return markPayoutsPaid(app, context(at), {
      ...{ batchId, payoutId: by ? (open[0]?.id ?? '') : null, reference: 'BANK-0301' },
      seen: {
        transfers: open.length,
        cents: open.reduce((sum, one) => sum + one.amountCents, 0n),
      },
    });
  };
  const fail = async (
    batchId: string,
    by: Streamer,
    failure: 'returned' | 'not_sent' = 'returned',
    { at = now, newDetails = false, feeCents = 0n } = {},
  ) => {
    const { id: payoutId, status, leftAt } = await payoutOf(batchId, by);
    // One that has failed was something else when the founder's page was read.
    const saw = { status: status === 'failed' ? ('exported' as const) : status, leftAt };
    return markPayoutFailed(app, context(at), {
      ...{ payoutId, failure, newDetails, feeCents, notice, seen: saw },
      reason: 'The account is closed.',
    });
  };
  /** A founder sees that it did arrive, on a page that shows the mark as it is, or as it was. */
  const arrive = async (
    batchId: string,
    by: Streamer,
    { at = now, mark = null as Date | null } = {},
  ) => {
    const { id: payoutId, failedAt } = await payoutOf(batchId, by);
    return markPayoutArrived(app, context(at), {
      ...{ payoutId, failedAt: mark ?? failedAt ?? now, reference: 'BANK-0302' },
      reason: 'It is on our statement of March 3.',
      notice: (about) => ({ kind: 'payout', subject: 'Arrived', body: JSON.stringify(about) }),
    });
  };
  const told = async (by: Streamer) =>
    JSON.parse((await notices(by)).at(-1)?.body ?? '{}') as Record<string, unknown>;
  const statuses = async (batchId: string) => {
    const { status, payouts } = await seen(batchId);
    return [status, ...payouts.map((one) => one.status).sort()];
  };
  const audits = (entity: string) => db.sql`
    SELECT actor, action, before, after FROM audit_log WHERE entity = ${entity}
      AND action NOT IN ('payout_batch.draft', 'payout_batch.approve', 'payout_batch.export',
        'payout_batch.download')
    ORDER BY id
  `;
  const emails = (by: Streamer) => db.sql`
    SELECT kind, template_id AS template, payout_id AS payout, recipient FROM messages
    WHERE creator_id = ${by.creatorId} ORDER BY id
  `;
  const notices = (by: Streamer) => db.sql<{ subject: string; body: string }[]>`
    SELECT subject, body FROM account_notices WHERE creator_id = ${by.creatorId} ORDER BY id
  `;
  const money = (by: Streamer, at = now) => balances(app, by.creatorId, at);

  describe('paid', () => {
    it('closes the batch, says so to each streamer once, and their money is Paid', async () => {
      const [maya, erik] = [await ready(), await ready(2000n)];
      const batchId = await batchOf(MARCH);
      const [first, second] = [await payoutOf(batchId, maya), await payoutOf(batchId, erik)];
      now = days(2);
      expect(await pay(batchId)).toBe('marked');
      expect(await seen(batchId)).toMatchObject({
        ...{ status: 'closed', closedAt: now, fileUntil: null, exportable: false },
        payouts: [{ status: 'paid' }, { status: 'paid' }],
      });
      expect(await money(maya)).toMatchObject({ paidCents: 3000n, inPayoutCents: 0n });
      expect(await emails(maya)).toEqual([
        {
          ...{ kind: 'service', template: PAYOUT_PAID_TEMPLATE_ID, payout: first.id },
          recipient: expect.stringMatching(/@streamer\.test$/) as string,
        },
      ]);
      expect(sent).toHaveLength(2);
      expect(await audits(`payout_batch:${batchId}`)).toMatchObject([
        {
          ...{ actor: `founder:${founderId}`, action: 'payout_batch.paid', before: null },
          after: { reference: 'BANK-0301', transfers: 2, cents: '9000', closed: true },
        },
      ]);
      const [row] = await db.sql`
        SELECT bank_reference AS reference, paid_at AS at FROM payouts WHERE id = ${second.id}
      `;
      expect(row).toEqual({ reference: 'BANK-0301', at: now });
      // The second click, or the other founder's.
      expect(await pay(batchId)).toBe('changed');
      expect(sent).toHaveLength(2);
    });

    it('is the end of the funnel, the first time', async () => {
      const maya = await ready();
      const batchId = await batchOf(MARCH);
      await pay(batchId, null, days(2));
      const reached = () => db.sql`
        SELECT event, occurred_at AS at, source FROM funnel_events
        WHERE subject_id = ${maya.creatorId} AND event = 'creator.first_payout_paid'
      `;
      const once = [{ event: 'creator.first_payout_paid', at: days(2), source: 'mark_paid' }];
      expect(await reached()).toEqual(once);
      const [creator] = await db.sql`
        SELECT first_payout_at AS at FROM creators WHERE id = ${maya.creatorId}
      `;
      expect(creator?.at).toEqual(days(2));
      await book.sale(maya, 14, { cents: 2500n });
      await book.sale(maya, 14, { cents: 2500n });
      const april = await batchOf(new Date('2027-04-01T06:00:00Z'));
      await pay(april, null, new Date('2027-04-02T06:00:00Z'));
      expect(await reached()).toEqual(once);
      expect(await emails(maya)).toHaveLength(2);
    });

    it('one transfer at a time leaves the others open', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await batchOf(MARCH);
      expect(await pay(batchId, maya)).toBe('marked');
      expect(await statuses(batchId)).toEqual(['exported', 'exported', 'paid']);
      expect((await seen(batchId)).exportable).toBe(false);
      const { id } = await payoutOf(batchId, maya);
      expect(await audits(`payout:${id}`)).toMatchObject([
        { action: 'payout.paid', after: { transfers: 1, cents: '3000', closed: false } },
      ]);
      expect(await pay(batchId, erik)).toBe('marked');
      expect(await statuses(batchId)).toEqual(['closed', 'paid', 'paid']);
    });

    it('marks nothing when what the founder confirmed is not what is open', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await batchOf(MARCH);
      const all = {
        ...{ batchId, payoutId: null, reference: 'BANK-0301' },
        seen: { transfers: 2, cents: 6000n },
      };
      await fail(batchId, erik);
      expect(await markPayoutsPaid(app, context(), all)).toBe('changed');
      expect(await statuses(batchId)).toEqual(['exported', 'exported', 'failed']);
      for (const wrong of [
        { transfers: 1, cents: 3001n },
        { transfers: 0, cents: 0n },
      ]) {
        expect(await markPayoutsPaid(app, context(), { ...all, seen: wrong })).toBe('changed');
      }
      // Nor for a payout of another batch, or none.
      const { id } = await payoutOf(batchId, erik);
      for (const payoutId of [id, randomUUID()]) {
        const seenNow = { transfers: 1, cents: 3000n };
        expect(await markPayoutsPaid(app, context(), { ...all, payoutId, seen: seenNow })).toBe(
          'changed',
        );
      }
      expect(await emails(maya)).toEqual([]);
      expect(await pay(batchId)).toBe('marked');
    });

    it('two founders at once mark it once', async () => {
      const maya = await ready();
      const batchId = await batchOf(MARCH);
      const results = await atOnce(
        db.sql,
        (tx) => tx`SELECT 1 FROM payout_batches WHERE id = ${batchId} FOR UPDATE`,
        [
          () =>
            markPayoutsPaid(app, context(), {
              ...{ batchId, payoutId: null, reference: 'A' },
              seen: { transfers: 1, cents: 3000n },
            }),
          () =>
            markPayoutsPaid(app, context(), {
              ...{ batchId, payoutId: null, reference: 'B' },
              seen: { transfers: 1, cents: 3000n },
            }),
        ],
      );
      expect(results.sort()).toEqual(['changed', 'marked']);
      expect(await emails(maya)).toHaveLength(1);
    });

    it('is not for a batch that the bank has not got', async () => {
      const maya = await ready();
      const batchId = await batchOf(MARCH, null);
      const { id } = await payoutOf(batchId, maya);
      for (const payoutId of [null, id]) {
        expect(
          await markPayoutsPaid(app, context(), {
            ...{ batchId, payoutId, reference: 'BANK-0301' },
            seen: { transfers: 1, cents: 3000n },
          }),
        ).toBe('not_left');
      }
    });

    it('is not for a transfer before anybody has taken the file along', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await batchOf(MARCH, null);
      await handOver(batchId);
      expect(await pay(batchId)).toBe('not_left');
      expect(await pay(batchId, maya)).toBe('not_left');
      expect(await fail(batchId, erik, 'returned')).toBe('not_left');
      // Nothing was thrown away with it: the file still waits, and nobody heard anything.
      expect((await seen(batchId)).fileUntil).not.toBeNull();
      expect(sent).toEqual([]);
      await takeFile(batchId);
      expect(await pay(batchId)).toBe('marked');
    });
  });

  describe('failed (7.3; Creator Terms 17)', () => {
    it('puts the money back into Cleared, asks for new details, and says why', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await batchOf(MARCH);
      now = days(3);
      expect(await fail(batchId, maya, 'returned', { feeCents: 500n })).toBe('marked');
      expect(await money(maya)).toMatchObject({ clearedCents: 3000n, inPayoutCents: 0n });
      expect(await money(erik)).toMatchObject({ clearedCents: 0n, inPayoutCents: 3000n });
      expect(await statuses(batchId)).toEqual(['exported', 'exported', 'failed']);
      const payout = await payoutOf(batchId, maya);
      expect(payout).toMatchObject({
        ...{ failure: 'returned', failureReason: 'The account is closed.' },
      });
      const [profile] = await db.sql`
        SELECT needs_update_at AS at FROM payout_profiles WHERE creator_id = ${maya.creatorId}
      `;
      expect(profile?.at).toEqual(now);

      // The bank's fee is the company's, and no line of the streamer's changes (Creator Terms 17.2).
      expect(
        await db.sql`
          SELECT account_type AS account, line, amount_cents::text AS cents FROM ledger_entries
          WHERE entry_group_id = (
            SELECT id FROM ledger_entry_groups WHERE idempotency_key = ${`payout_return:${payout.id}`}
          )
        `,
      ).toEqual([{ account: 'company_cost', line: 'bank_return_fee', cents: '-500' }]);

      expect((await notices(maya))[0]?.subject).toBe('2027-03-01 returned');
      expect(await told(maya)).toEqual({
        ...{ period: '2027-03-01', failure: 'returned', reason: 'The account is closed.' },
        ...{ next: '2027-04-01T00:00:00.000Z', details: 'needed', held: null, closed: false },
        less: false,
      });
      expect(await emails(maya)).toMatchObject([{ template: 'account.notice' }]);
      expect(await notices(erik)).toHaveLength(0);
      expect(await audits(`payout:${payout.id}`)).toMatchObject([
        {
          ...{
            action: 'payout.failed',
            before: { status: 'exported', leftAt: MARCH.toISOString() },
          },
          after: {
            ...{ failure: 'returned', newDetails: false, feeCents: '500', closed: false },
            reason: 'The account is closed.',
          },
        },
      ]);
    });

    it('is paid again by the next batch once there are new details', async () => {
      const maya = await ready();
      const march = await batchOf(MARCH);
      await fail(march, maya);
      expect(await statuses(march)).toEqual(['closed', 'failed']);
      const april = new Date('2027-04-01T06:00:00Z');
      const none = await draftPayouts(app, april);
      expect(none?.payouts).toBe(0);
      await seedPayee(db.sql, keys, maya.creatorId, { name: 'Maya at another bank' });
      now = days(1, april);
      const again = none?.batchId ?? '';
      expect(await refreshDraft(app, { batchId: again, founderId, now })).toBe('changed');
      expect((await seen(again)).payouts).toMatchObject([
        { payee: 'Maya at another bank', amountCents: 3000n, first: true },
      ]);
    });

    it('one that was not sent keeps its details, unless they are the reason', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await batchOf(MARCH);
      await fail(batchId, maya, 'not_sent');
      await fail(batchId, erik, 'not_sent', { newDetails: true });
      const profiles = await db.sql<{ id: string; waits: boolean }[]>`
        SELECT creator_id AS id, needs_update_at IS NOT NULL AS waits FROM payout_profiles
      `;
      expect(new Map(profiles.map(({ id, waits }) => [id, waits]))).toEqual(
        new Map([
          [maya.creatorId, false],
          [erik.creatorId, true],
        ]),
      );
      const april = await draftPayouts(app, new Date('2027-04-01T06:00:00Z'));
      expect((await seen(april?.batchId ?? '')).payouts).toMatchObject([
        { creatorId: maya.creatorId },
      ]);
    });

    it('takes somebody out of a batch that the bank has not got yet', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await batchOf(MARCH, null);
      // It cannot have come back from a bank that never heard of it.
      expect(await fail(batchId, maya, 'returned')).toBe('not_left');
      expect(await fail(batchId, maya, 'not_sent')).toBe('marked');
      expect((await payoutOf(batchId, maya)).exportedAt).toBeNull();
      expect(await handOver(batchId)).toBe('exported');
      expect(await statuses(batchId)).toEqual(['exported', 'exported', 'failed']);
      expect((await payoutOf(batchId, erik)).status).toBe('exported');

      const alone = await ready();
      const april = await batchOf(new Date('2027-04-01T06:00:00Z'), null);
      for (const { creatorId } of (await seen(april)).payouts) {
        await fail(april, { creatorId } as Streamer, 'not_sent');
      }
      expect((await seen(april)).status).toBe('closed');
      expect((await money(alone)).clearedCents).toBe(3000n);
    });

    it('can come back days after it was marked as paid, and after the batch was closed', async () => {
      const maya = await ready();
      const batchId = await batchOf(MARCH);
      const { id } = await payoutOf(batchId, maya);
      await pay(batchId);
      expect(await paidPayout(app, id)).not.toBeNull();
      now = days(9);
      expect(await fail(batchId, maya, 'returned', { feeCents: 700n })).toBe('marked');
      expect(await statuses(batchId)).toEqual(['closed', 'failed']);
      expect(await money(maya)).toMatchObject({ paidCents: 0n, clearedCents: 3000n });
      expect(await paidPayout(app, id)).toBeNull();
      // Their first payout has not arrived, so the next one is the first again.
      const [creator] = await db.sql`
        SELECT first_payout_at AS at FROM creators WHERE id = ${maya.creatorId}
      `;
      expect(creator?.at).toBeNull();
      expect(await audits(`payout:${id}`)).toMatchObject([{ before: { status: 'paid' } }]);
      expect(await notices(maya)).toHaveLength(1);
      // Once only: the same transfer does not come back twice.
      expect(await fail(batchId, maya, 'returned', { feeCents: 700n })).toBe('changed');
      expect(await notices(maya)).toHaveLength(1);
    });

    it('is not for a draft, nor for a payout that is not there', async () => {
      const maya = await ready();
      const made = await draftPayouts(app, MARCH);
      expect(await fail(made?.batchId ?? '', maya, 'not_sent')).toBe('changed');
      expect(
        await markPayoutFailed(app, context(), {
          ...{ payoutId: randomUUID(), failure: 'not_sent', newDetails: false, feeCents: 0n },
          ...{ reason: 'x', notice, seen: { status: 'exported', leftAt: null } },
        }),
      ).toBe('changed');
      expect(await notices(maya)).toHaveLength(0);
    });

    // Otherwise the bank pays it by the file, and the next batch pays the same lines again.
    it('takes nobody out whose transfer has left since the founder looked', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await batchOf(MARCH, null);
      const out = (seenThen: Parameters<typeof markPayoutFailed>[2]['seen'], payoutId: string) =>
        markPayoutFailed(app, context(), {
          ...{ payoutId, failure: 'not_sent', newDetails: false, feeCents: 0n, notice },
          ...{ reason: 'One of the sales looks wrong.', seen: seenThen },
        });
      const { id } = await payoutOf(batchId, maya);
      // One founder's page is of the approval, the other's of the file that waits.
      const pages = [{ status: 'included', leftAt: null } as const];
      await handOver(batchId);
      pages.push({ status: 'exported', leftAt: null } as never);
      await takeFile(batchId);
      for (const page of pages) expect(await out(page, id)).toBe('changed');
      expect(await notices(maya)).toHaveLength(0);
      expect((await money(maya)).inPayoutCents).toBe(3000n);

      // Nor when they know of one download, and there has been another since.
      const { leftAt: first } = await payoutOf(batchId, maya);
      const { fileTakenAt } = await seen(batchId);
      now = days(1);
      const asked = { batchId, founderId, seen: { fileTakenAt }, requestId: 'r', now };
      expect(await exportAgain(app, queue, asked)).toBe('queued');
      await handOver(batchId);
      await takeFile(batchId);
      expect(await out({ status: 'exported', leftAt: first }, id)).toBe('changed');
      const { leftAt } = await payoutOf(batchId, maya);
      expect(leftAt).toEqual(now);
      expect(await out({ status: 'exported', leftAt }, id)).toBe('marked');
      expect((await payoutOf(batchId, erik)).status).toBe('exported');
    });

    it('shows a founder what of a later payout went to the bank before', async () => {
      const [maya, erik, sam] = [await ready(), await ready(2000n), await ready()];
      const march = await batchOf(MARCH);
      // Erik was marked as paid by mistake, Maya's was never made. Sam's came back, as they do.
      await pay(march, erik);
      await fail(march, erik, 'not_sent');
      await fail(march, maya, 'not_sent');
      await fail(march, sam, 'returned');
      await seedPayee(db.sql, keys, sam.creatorId);
      await book.sale(erik, 14, { cents: 700n });
      await book.sale(sam, 14, { cents: 1000n });
      now = new Date('2027-04-01T06:00:00Z');
      const april = await draftPayouts(app, now);
      const batchId = april?.batchId ?? '';
      const before = async (by: Streamer) => {
        const { sentBeforeCents, sentBackCents } = await payoutOf(batchId, by);
        return [sentBeforeCents, sentBackCents];
      };
      expect(await before(maya)).toEqual([3000n, 0n]);
      expect(await before(erik)).toEqual([6000n, 0n]);
      expect((await payoutOf(batchId, erik)).amountCents).toBe(6700n);
      // It is said of his as well, but not as something that is wrong.
      expect(await before(sam)).toEqual([0n, 3000n]);
    });

    it('tells them what their money waits for as things stand, and not as somebody typed it', async () => {
      const [maya, erik, sam, noa] = [await ready(), await ready(), await ready(), await ready()];
      const lea = await ready();
      const batchId = await batchOf(MARCH);
      // Maya has given other details since the batch went out, and the old account sends it back.
      await seedPayee(db.sql, keys, maya.creatorId, { name: 'Maya at another bank' });
      await fail(batchId, maya, 'returned');
      expect(await told(maya)).toMatchObject({ details: 'newer', held: null });
      const [old, other] = await db.sql<{ asks: boolean }[]>`
        SELECT needs_update_at IS NOT NULL AS asks FROM payout_profiles
        WHERE creator_id = ${maya.creatorId} ORDER BY version
      `;
      expect([old?.asks, other?.asks]).toEqual([true, false]);

      // Erik's are refused by the bank already, though this founder does not say so.
      await db.sql`
        UPDATE payout_profiles SET needs_update_at = ${now} WHERE creator_id = ${erik.creatorId}
      `;
      await fail(batchId, erik, 'not_sent', { newDetails: false });
      expect(await told(erik)).toMatchObject({ details: 'needed' });

      // Lea has moved to where we may not send money: no day, and nothing to enter.
      await seedPayee(db.sql, keys, lea.creatorId, { country: 'RU' });
      await fail(batchId, lea, 'not_sent');
      expect(await told(lea)).toMatchObject({ details: 'blocked' });

      // Nobody is promised a day while their payouts are on hold (Creator Terms 27.4).
      const change = { reason: 'fraud_review', actor: 'system:test', now } as const;
      await app.begin((tx) => placeHold(tx, { creatorId: sam.creatorId }, change));
      await fail(batchId, sam, 'not_sent');
      expect(await told(sam)).toMatchObject({ details: null, held: 'all' });
      const [sale] = noa.sales;
      await app.begin((tx) => placeHold(tx, { orderId: sale?.orderId ?? '' }, change));
      await fail(batchId, noa, 'not_sent');
      expect(await told(noa)).toMatchObject({ details: null, held: 'some' });
    });

    it('says whether sales in it went back meanwhile, and of whom they invited nothing', async () => {
      const [maya, bo] = [await ready(), await ready()];
      const recruit = await book.streamer(bo);
      const theirs = await book.sale(recruit, 40);
      await book.checked(recruit, 'passed');
      const batchId = await batchOf(MARCH);
      await book.refund(maya.sales[0] ?? { orderId: '' });
      await book.refund(theirs);
      await fail(batchId, maya, 'not_sent');
      expect(await money(maya)).toMatchObject({ clearedCents: 0n, reservedCents: 2000n });
      expect(await told(maya)).toMatchObject({ less: true });
      // Only one of those they invited has sales, so this would tell of that streamer's (36.18).
      await fail(batchId, bo, 'not_sent');
      expect(await told(bo)).toMatchObject({ less: false });
    });

    it('nor calls it less when a refund that it took off did not go through after all', async () => {
      const maya = await ready(2000n);
      await pay(await batchOf(MARCH));
      const [sold] = maya.sales;
      if (!sold) throw new Error('nothing sold');
      const taken = await book.refund(sold);
      for (let i = 0; i < 4; i += 1) await book.sale(maya, 14, { cents: 2000n });
      const april = await batchOf(new Date('2027-04-01T06:00:00Z'));
      expect((await payoutOf(april, maya)).amountCents).toBe(6000n);
      await book.refundFailed(sold, taken);
      await fail(april, maya, 'not_sent');
      expect((await money(maya)).clearedCents).toBe(8000n);
      expect(await told(maya)).toMatchObject({ less: false });
    });

    it('reaches somebody whose account is closed while we have their address', async () => {
      const maya = await ready();
      const batchId = await batchOf(MARCH);
      await closeAccount(app, { userId: maya.userId, scope: 'account', now: days(1) });
      now = days(3);
      expect(await pay(batchId)).toBe('marked');
      expect(await emails(maya)).toHaveLength(1);
      await db.sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE users SET email = NULL, email_normalized = NULL WHERE id = ${maya.userId}`;
        await tx`DELETE FROM messages WHERE creator_id = ${maya.creatorId}`;
      });
      now = days(9);
      expect(await fail(batchId, maya)).toBe('marked');
      expect(await emails(maya)).toHaveLength(0);
      expect(await notices(maya)).toHaveLength(1);
      expect(await told(maya)).toMatchObject({ details: 'needed', closed: true });
    });
  });

  // Else the next batch pays it once more, and nobody can say that it did arrive.
  describe('failed by mistake: it did arrive', () => {
    const APRIL = new Date('2027-04-01T06:00:00Z');
    const bankFees = async () => {
      const [row] = await db.sql<{ cents: string; lines: number }[]>`
        SELECT coalesce(sum(amount_cents), 0)::text AS cents, count(*)::int AS lines
        FROM ledger_entries WHERE line = 'bank_return_fee'
      `;
      return [BigInt(row?.cents ?? '0'), row?.lines ?? 0] as const;
    };
    const asksForDetails = async (by: Streamer) =>
      (
        await db.sql<{ asks: boolean }[]>`
          SELECT needs_update_at IS NOT NULL AS asks FROM payout_profiles
          WHERE creator_id = ${by.creatorId} ORDER BY version
        `
      ).map(({ asks }) => asks);

    it('is paid with what it paid, all that went with the mark goes, and they hear so', async () => {
      const maya = await ready();
      const march = await batchOf(MARCH);
      const [cents, lines] = await bankFees();
      now = days(3);
      await fail(march, maya, 'returned', { feeCents: 500n });
      expect(await asksForDetails(maya)).toEqual([true]);
      now = days(4);
      expect(await arrive(march, maya)).toBe('marked');

      const payout = await payoutOf(march, maya);
      expect(payout).toMatchObject({
        ...{ status: 'paid', leftAt: MARCH, paidAt: now, bankReference: 'BANK-0302' },
        ...{ failedAt: null, failure: null, failureReason: null },
      });
      expect(await statuses(march)).toEqual(['closed', 'paid']);
      expect(await money(maya)).toMatchObject({ paidCents: 3000n, clearedCents: 0n });
      expect(await asksForDetails(maya)).toEqual([false]);
      // The fee is taken back by a line of its own (17.2), since the ledger forgets nothing.
      expect(await bankFees()).toEqual([cents, lines + 2]);
      expect((await notices(maya)).map(({ subject }) => subject)).toEqual([
        ...['2027-03-01 returned', 'Arrived'],
      ]);
      expect(await told(maya)).toEqual({
        ...{ period: '2027-03-01', reference: 'BANK-0302', detailsWork: true },
      });
      expect(await audits(`payout:${payout.id}`)).toMatchObject([
        { action: 'payout.failed' },
        {
          ...{ actor: `founder:${founderId}`, action: 'payout.arrived' },
          before: { status: 'failed', failure: 'returned', reason: 'The account is closed.' },
          after: { status: 'paid', reference: 'BANK-0302', detailsWork: true, feeCents: '500' },
        },
      ]);
      const [reached] = await db.sql`
        SELECT first_payout_at AS at, (
          SELECT count(*)::int FROM funnel_events
          WHERE subject_id = c.id AND event = 'creator.first_payout_paid'
        ) AS stages FROM creators c WHERE id = ${maya.creatorId}
      `;
      expect(reached).toEqual({ at: now, stages: 1 });
      // The other founder's click.
      expect(await arrive(march, maya, { mark: days(3) })).toBe('changed');
      expect(await notices(maya)).toHaveLength(2);
    });

    it('once, when two founders say so at the same moment', async () => {
      const maya = await ready();
      const march = await batchOf(MARCH);
      await fail(march, maya, 'returned', { feeCents: 500n });
      const [, lines] = await bankFees();
      const both = await atOnce(
        db.sql,
        (tx) => tx`SELECT 1 FROM payout_batches WHERE id = ${march} FOR UPDATE`,
        [() => arrive(march, maya), () => arrive(march, maya)],
      );
      expect(both.sort()).toEqual(['changed', 'marked']);
      expect((await bankFees())[1]).toBe(lines + 1);
      expect(await notices(maya)).toHaveLength(2);
    });

    it('is taken out of the draft that would pay it again, which pays the rest', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const march = await batchOf(MARCH);
      await fail(march, maya, 'not_sent');
      await fail(march, erik, 'not_sent');
      await book.sale(maya, 14, { cents: 2500n });
      await book.sale(maya, 14, { cents: 2500n });
      now = APRIL;
      const batchId = (await draftPayouts(app, APRIL))?.batchId ?? '';
      expect(await payoutOf(batchId, maya)).toMatchObject({
        ...{ amountCents: 8000n, sentBeforeCents: 3000n },
      });
      const others = await payoutOf(batchId, erik);
      expect(await arrive(march, maya)).toBe('marked');
      expect(await payoutOf(batchId, maya)).toMatchObject({
        ...{ amountCents: 5000n, sentBeforeCents: 0n, first: false },
      });
      expect((await payoutOf(batchId, erik)).id).toBe(others.id);
      expect(await money(maya)).toMatchObject({ paidCents: 3000n, clearedCents: 5000n });

      // With nothing else to pay, nobody is left of him in it.
      expect(await arrive(march, erik)).toBe('marked');
      expect((await seen(batchId)).payouts).toHaveLength(1);
    });

    it('waits until they are out of a batch that is approved', async () => {
      const maya = await ready();
      const march = await batchOf(MARCH);
      await fail(march, maya, 'not_sent');
      const april = await batchOf(APRIL, null);
      expect(await arrive(march, maya)).toEqual({ again: '2027-04-01' });
      expect(await money(maya)).toMatchObject({ paidCents: 0n, inPayoutCents: 3000n });
      expect(await fail(april, maya, 'not_sent')).toBe('marked');
      expect(await arrive(march, maya)).toBe('marked');
      expect(await money(maya)).toMatchObject({ paidCents: 3000n, clearedCents: 0n });
    });

    it('is not for one that never left us, nor for another mark than the founder saw', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await batchOf(MARCH, null);
      await fail(batchId, maya, 'not_sent');
      expect(await arrive(batchId, maya)).toBe('not_left');
      await handOver(batchId);
      await takeFile(batchId);
      expect(await arrive(batchId, erik)).toBe('changed');
      await fail(batchId, erik, 'not_sent');
      expect(await arrive(batchId, erik, { mark: days(-1) })).toBe('changed');
      expect(await statuses(batchId)).toEqual(['closed', 'failed', 'failed']);
      const nobody = {
        ...{ payoutId: randomUUID(), failedAt: now, reference: 'x', reason: 'x' },
        notice: () => ({ kind: 'payout', subject: 'x', body: 'x' }) as const,
      };
      expect(await markPayoutArrived(app, context(), nobody)).toBe('changed');
    });

    it('means that the bank has the file, so another one that waits for the rest goes', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await batchOf(MARCH);
      await fail(batchId, maya, 'not_sent');
      const { fileTakenAt } = await seen(batchId);
      const asked = { batchId, founderId, seen: { fileTakenAt }, requestId: 'r', now };
      expect(await exportAgain(app, queue, asked)).toBe('queued');
      await handOver(batchId);
      expect((await seen(batchId)).fileUntil).not.toBeNull();
      expect(await arrive(batchId, maya)).toBe('marked');
      expect(await seen(batchId)).toMatchObject({ fileUntil: null, exportable: false });
      expect((await payoutOf(batchId, erik)).status).toBe('exported');
    });

    it('keeps when it was paid and under which reference, if it had been marked so before', async () => {
      const maya = await ready();
      const batchId = await batchOf(MARCH);
      now = days(2);
      await pay(batchId);
      now = days(5);
      await fail(batchId, maya, 'not_sent');
      now = days(6);
      expect(await arrive(batchId, maya)).toBe('marked');
      expect(await payoutOf(batchId, maya)).toMatchObject({
        ...{ status: 'paid', paidAt: days(2), bankReference: 'BANK-0301' },
      });
      // Nobody had asked them for anything.
      expect(await told(maya)).toMatchObject({ reference: 'BANK-0301', detailsWork: false });
    });

    it('can still come back later, and goes on record once more', async () => {
      const maya = await ready();
      const march = await batchOf(MARCH);
      await fail(march, maya, 'returned', { feeCents: 500n });
      now = days(1);
      await arrive(march, maya);
      const [cents] = await bankFees();
      now = days(6);
      expect(await fail(march, maya, 'returned', { feeCents: 700n })).toBe('marked');
      expect((await bankFees())[0]).toBe(cents - 700n);
      expect(await money(maya)).toMatchObject({ paidCents: 0n, clearedCents: 3000n });
      expect((await notices(maya)).map(({ subject }) => subject)).toEqual([
        ...['2027-03-01 returned', 'Arrived', '2027-03-01 returned'],
      ]);
      now = days(7);
      expect(await arrive(march, maya)).toBe('marked');
      expect((await bankFees())[0]).toBe(cents);
    });

    it('still asks for new details if another transfer to them came back', async () => {
      const maya = await ready(2000n);
      const march = await batchOf(MARCH);
      await pay(march);
      for (let i = 0; i < 3; i += 1) await book.sale(maya, 14, { cents: 2000n });
      const april = await batchOf(APRIL);
      await fail(march, maya, 'returned');
      now = days(1, APRIL);
      await fail(april, maya, 'returned');
      expect(await arrive(march, maya)).toBe('marked');
      expect(await asksForDetails(maya)).toEqual([true]);
      expect(await told(maya)).toMatchObject({ detailsWork: false });
      expect(await money(maya)).toMatchObject({ paidCents: 6000n, clearedCents: 6000n });
    });

    it.each([
      ['the older one', 'march', 'april', 2027],
      ['the newer one', 'april', 'march', 2028],
    ] as const)(
      'asks for none any more once two of them did arrive, and %s was found first',
      async (_, first, second, year) => {
        const on = (day: string) => new Date(`${year}-${day}T06:00:00Z`);
        const maya = await book.streamer();
        await seedPayee(db.sql, keys, maya.creatorId);
        /** Three sales that have cleared by a day, and are old enough for a first payout. */
        const sell = async (day: Date) => {
          const ago = (MARCH.getTime() - day.getTime()) / DAY;
          for (const paid of [40, 41, 42]) await book.sale(maya, ago + paid, { cents: 2000n });
        };
        await sell(on('03-01'));
        const march = await batchOf(on('03-01'));
        await pay(march);
        await sell(on('04-03'));
        const batches = { march, april: await batchOf(on('04-03')) };
        // Both went to the same details, and both are marked as sent back, the older one first.
        now = on('04-04');
        await fail(batches.march, maya, 'returned');
        now = on('04-05');
        await fail(batches.april, maya, 'returned');

        now = on('04-06');
        expect(await arrive(batches[first], maya)).toBe('marked');
        expect(await asksForDetails(maya)).toEqual([true]);
        expect(await told(maya)).toMatchObject({ detailsWork: false });
        now = on('04-07');
        expect(await arrive(batches[second], maya)).toBe('marked');
        expect(await asksForDetails(maya)).toEqual([false]);
        expect(await told(maya)).toMatchObject({ detailsWork: true });
      },
    );
  });

  // AT-14, by way of a batch as the founders make it.
  it('AT-14 a sale refunded after its payout is taken off the next one, never collected', async () => {
    const maya = await ready();
    const march = await batchOf(MARCH);
    await pay(march);
    const [sale] = maya.sales;
    if (!sale) throw new Error('no sale');
    await book.refund(sale);
    await book.sale(maya, 14, { cents: 2400n });
    now = new Date('2027-03-20T06:00:00Z');
    expect(await money(maya)).toMatchObject({ clearedCents: 1400n, paidCents: 3000n });

    // Below the minimum, so it waits; with more sales a later batch pays what is left of them.
    const april = await draftPayouts(app, new Date('2027-04-01T06:00:00Z'));
    expect(april?.payouts).toBe(0);
    await book.sale(maya, 10, { cents: 2300n });
    await book.sale(maya, 10, { cents: 2300n });
    const may = await batchOf(new Date('2027-05-03T06:00:00Z'));
    const payout = await payoutOf(may, maya);
    expect(payout.amountCents).toBe(6000n);
    await pay(may);
    expect(await paidPayout(app, payout.id)).toEqual({
      ...{ period: '2027-05-01', amountCents: 6000n, reference: 'BANK-0301', paidAt: now },
      ...{ sales: 3, commissionCents: 7000n, boostCents: 0n, referralCents: 0n },
      ...{ takenBackCents: -1000n, first: false },
    });
  });

  it('what a payout paid adds up, with boosts and what invited streamers brought', async () => {
    const maya = await ready();
    const [sale] = maya.sales;
    if (!sale) throw new Error('no sale');
    await book.boost(sale, 1, 500n);
    const recruit = await book.streamer(maya);
    await book.checked(recruit, 'passed');
    await book.sale(recruit, 40, { cents: 900n });
    const batchId = await batchOf(MARCH);
    const { id } = await payoutOf(batchId, maya);
    expect(await paidPayout(app, id)).toBeNull();
    await pay(batchId);
    const paid = await paidPayout(app, id);
    expect(paid).toMatchObject({
      ...{ sales: 3, commissionCents: 3000n, boostCents: 500n, referralCents: 5n },
      ...{ takenBackCents: 0n, amountCents: 3505n, first: true },
    });
  });

  // 7.5: whoever pays them later says so by itself, and nothing else changes.
  describe('another provider behind the same interface', () => {
    const PAYING_COMPANY = 'paying_company';
    /** One that pays by itself, and says what became of each. */
    const company = (says: () => PayoutStatus[]) => {
      const given: PayoutInstruction[] = [];
      const provider: PayoutProvider = {
        name: PAYING_COMPANY,
        submitBatch: async (transfers, batch) => {
          given.push(...transfers);
          return { batchId: batch.id, reference: `po_${batch.id}` };
        },
        getStatus: async () => says(),
        cancel: async () => undefined,
      };
      return { given, find: () => provider };
    };
    const take = (batchId: string, find: FindPayoutProvider) =>
      takeProviderStatuses(app, find, { queue, requestId: 'req_status', now }, { batchId, notice });

    it('takes over what it says, once', async () => {
      const [maya, erik, sam] = [await ready(), await ready(), await ready()];
      let says: PayoutStatus[] = [];
      const { given, find } = company(() => says);
      const batchId = await batchOf(MARCH, find);
      expect(given).toHaveLength(3);
      expect((await seen(batchId)).payouts.map(({ status }) => status)).toEqual(
        Array.from({ length: 3 }, () => 'exported'),
      );
      const [one, two, three] = [
        (await payoutOf(batchId, maya)).id,
        (await payoutOf(batchId, erik)).id,
        (await payoutOf(batchId, sam)).id,
      ];
      now = days(1);
      says = [one, two, three].map((payoutId) => ({ payoutId, state: 'pending' }));
      expect(await take(batchId, find)).toBe(false);

      says = [
        { payoutId: one, state: 'paid', reference: 'TR-1' },
        { payoutId: two, state: 'failed', reason: 'No such account.' },
        { payoutId: three, state: 'pending' },
        { payoutId: randomUUID(), state: 'paid', reference: 'of somebody else' },
      ];
      expect(await take(batchId, find)).toBe(true);
      expect(await take(batchId, find)).toBe(false);
      expect(await statuses(batchId)).toEqual(['exported', 'exported', 'failed', 'paid']);
      expect((await money(maya)).paidCents).toBe(3000n);
      expect((await money(erik)).clearedCents).toBe(3000n);
      expect((await notices(erik))[0]?.body).toContain('No such account.');
      expect(await audits(`payout_batch:${batchId}`)).toMatchObject([
        { actor: `system:${PAYING_COMPANY}`, action: 'payout_batch.statuses' },
      ]);

      says = [{ payoutId: three, state: 'paid', reference: 'TR-3' }];
      expect(await take(batchId, find)).toBe(true);
      expect((await seen(batchId)).status).toBe('closed');
      expect(await take(batchId, find)).toBe(false);
    });

    it('leaves the ledger and the balances as the bank’s way does', async () => {
      const books = async (find: FindPayoutProvider | null, period: Date) => {
        const [paidOne, failedOne] = [await ready(), await ready()];
        const batchId = await batchOf(period, find ?? byBank());
        return { batchId, paidOne, failedOne };
      };
      const picture = async ({
        batchId,
        paidOne,
        failedOne,
      }: Awaited<ReturnType<typeof books>>) => ({
        batch: await statuses(batchId),
        balances: [await money(paidOne), await money(failedOne)],
        rows: await db.sql`
          SELECT p.status, p.failure, p.failure_reason AS reason, p.amount_cents::text AS cents,
            count(*)::int AS lines, count(i.released_at)::int AS released
          FROM payouts p JOIN payout_items i ON i.payout_id = p.id WHERE p.batch_id = ${batchId}
          GROUP BY p.id ORDER BY p.status
        `,
        told: [(await emails(paidOne)).length, (await notices(failedOne)).length],
      });

      const bank = await books(null, MARCH);
      await fail(bank.batchId, bank.failedOne);
      await pay(bank.batchId, bank.paidOne);
      const byHand = await picture(bank);
      // The one that came back waits for new details, so April is the other's alone.
      let says: PayoutStatus[] = [];
      const { find } = company(() => says);
      const other = await books(find, new Date('2027-04-01T06:00:00Z'));
      says = [
        {
          payoutId: (await payoutOf(other.batchId, other.paidOne)).id,
          ...{ state: 'paid', reference: 'BANK-0301' },
        },
        {
          payoutId: (await payoutOf(other.batchId, other.failedOne)).id,
          ...{ state: 'failed', reason: 'The account is closed.' },
        },
      ];
      await take(other.batchId, find);
      expect(await picture(other)).toEqual(byHand);
    });

    it('has nothing new to say of a batch that our own bank pays', async () => {
      const maya = await ready();
      const batchId = await batchOf(MARCH);
      expect(await take(batchId, byBank())).toBe(false);
      // Nor does somebody else have a say in it.
      const { id } = await payoutOf(batchId, maya);
      const { find } = company(() => [{ payoutId: id, state: 'paid', reference: 'TR-1' }]);
      expect(await take(batchId, find)).toBe(false);
      expect(await statuses(batchId)).toEqual(['exported', 'exported']);
      expect(await take(randomUUID(), find)).toBe(false);
    });
  });
});
