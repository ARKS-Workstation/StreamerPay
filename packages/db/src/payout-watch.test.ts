import { randomUUID } from 'node:crypto';

import { PAYOUT_WATCH } from '@sp/config';
import { generateKeyEntry, parseKeyring } from '@sp/domain';
import type postgres from 'postgres';
import { beforeEach, describe, expect, it } from 'vitest';

import { seedStreamer } from './fixtures';
import { openQueueItem } from './founder-queue';
import { PAYOUT_ALERTS, payoutAlerts } from './payout-watch';
import { seedPayee } from './test-books';
import { useMigratedDatabase } from './test-helpers';

const DAY = 86_400_000;
/** Monday, the first working day of March. */
const MARCH = new Date('2027-03-01T06:00:00Z');
const day = (date: string, time = '09:00') => new Date(`2027-03-${date}T${time}:00Z`);

describe('what the founders have to know about payout batches', () => {
  const db = useMigratedDatabase();
  const key = (name: string) => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, name);
  const keyrings = { sealing: key('SEALING_KEYS'), accounts: key('ACCOUNT_HASH_KEYS') };

  // How a batch comes to stand like this is in `payout-batches` and `payout-export`.
  const written = (body: (tx: postgres.TransactionSql) => Promise<unknown>) =>
    db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await body(tx);
    });
  const batch = async (
    status: 'draft' | 'approved' | 'exported' | 'closed',
    {
      payouts = 1,
      paid = 0,
      cutoffAt = MARCH,
      exportedAt = null as Date | null,
      exportError = null as string | null,
    } = {},
  ) => {
    const id = randomUUID();
    await written(async (tx) => {
      const sent = status === 'exported' || status === 'closed';
      const approvedAt = status === 'draft' ? null : cutoffAt;
      await tx`
        INSERT INTO payout_batches (id, period, status, cutoff_at, approved_by, approved_at,
          provider, provider_reference, exported_at, export_error, closed_at)
        VALUES (${id}, ${`${cutoffAt.toISOString().slice(0, 7)}-01`}, ${status}, ${cutoffAt},
          ${approvedAt && randomUUID()}, ${approvedAt}, ${sent ? 'paying_company' : null},
          ${sent ? 'po_1' : null}, ${sent ? (exportedAt ?? cutoffAt) : null}, ${exportError},
          ${status === 'closed' ? cutoffAt : null})
      `;
      for (let n = 0; n < payouts; n += 1) {
        const [state, paidAt] =
          n < paid ? ['paid', cutoffAt] : [sent ? 'exported' : 'included', null];
        await tx`
          INSERT INTO payouts (batch_id, creator_id, payout_profile_id, amount_cents, status, paid_at,
            bank_reference, exported_at, left_at)
          VALUES (${id}, ${randomUUID()}, ${randomUUID()}, 3000, ${state}, ${paidAt},
            ${paidAt && 'BANK'}, ${sent ? (exportedAt ?? cutoffAt) : null},
            ${sent ? (exportedAt ?? cutoffAt) : null})
        `;
      }
    });
  };
  beforeEach(() => written((tx) => tx`TRUNCATE payout_items, payouts, payout_batches CASCADE`));
  const keys = async (now: Date) => (await payoutAlerts(db.sql, now)).map(({ key }) => key);

  it('a draft waits for approval, and one that pays nobody does not', async () => {
    await batch('draft', { payouts: 2 });
    expect(await payoutAlerts(db.sql, day('01'))).toEqual([
      {
        key: 'payout_draft:2027-03',
        title: 'Payout batch 2027-03 is ready for you to approve',
        detail: { streamers: 2, leavesOurBankBy: '2027-03-15' },
      },
    ]);
    await written((tx) => tx`TRUNCATE payout_items, payouts CASCADE`);
    expect(await keys(day('31'))).toEqual([]);
  });

  // Everybody's name has to be looked at before their first payout, so this can be all of them.
  it('a draft that leaves somebody out whose name is not checked yet, even one that pays nobody', async () => {
    const waits = async (name: string) => {
      const { creatorId } = await seedStreamer(db.sql, name);
      const profile = await seedPayee(db.sql, keyrings, creatorId, { checked: false });
      await openQueueItem(db.sql, {
        ...{ kind: 'payee_check', subject: `payout_profile:${profile}` },
        ...{ evidence: { listed: null }, now: day('01') },
      });
    };
    await waits('unchecked_one');
    expect(await keys(day('01'))).toEqual([]);
    await batch('draft', { payouts: 0 });
    expect(await payoutAlerts(db.sql, day('01'))).toEqual([
      {
        key: 'payout_payees:2027-03',
        title: 'Payout batch 2027-03: 1 streamer is not in it until you have checked their name',
        detail: { where: 'Queue', then: 'Refresh the draft once they are cleared.' },
      },
    ]);
    await waits('unchecked_two');
    expect((await payoutAlerts(db.sql, day('01')))[0]?.title).toContain(
      '2 streamers are not in it',
    );
    // Over by itself once none is left to check.
    await written((tx) => tx`DELETE FROM founder_queue_items WHERE kind = 'payee_check'`);
    expect(await keys(day('01'))).toEqual([]);
  });

  // Creator Terms 15.9: within 10 working days, and the promise that the founders hear before.
  it('it has to leave the bank within ten working days, said three of them before', async () => {
    await batch('approved', { payouts: 3 });
    expect(await keys(day('09', '23:59'))).toEqual([]);
    expect(await payoutAlerts(db.sql, day('10', '00:00'))).toEqual([
      {
        key: 'payout_late:2027-03',
        title: 'Payout batch 2027-03 has to leave our bank by 2027-03-15',
        detail: { notPaidYet: 3 },
      },
    ]);
    // A weekend is not counted: the cutoff was a Monday, and the tenth working day is one too.
    expect(PAYOUT_WATCH).toMatchObject({ leavesWithinDays: 10, remindedDaysBefore: 3 });
  });

  it('one that could not be handed over says why', async () => {
    await batch('approved', { exportError: 'The bank details of maya can’t be opened.' });
    expect(await payoutAlerts(db.sql, day('02'))).toEqual([
      {
        key: 'payout_export:2027-03',
        title: 'Payout batch 2027-03 could not be handed over',
        detail: { why: 'The bank details of maya can’t be opened.' },
      },
    ]);
  });

  it('one whose file could not be made again has gone out all the same', async () => {
    await batch('exported', { exportError: 'Something went wrong on our side.' });
    expect(await payoutAlerts(db.sql, day('02'))).toMatchObject([
      { title: 'The bank file of payout batch 2027-03 could not be made again' },
    ]);
  });

  // Creator Terms 15.2: one that is not confirmed after a week is looked into.
  it('transfers that the bank has not confirmed for a week', async () => {
    await batch('exported', { payouts: 3, paid: 1, exportedAt: day('02') });
    const week = new Date(day('02').getTime() + 7 * DAY);
    expect(await keys(new Date(week.getTime() - 1))).toEqual([]);
    expect(await payoutAlerts(db.sql, week)).toEqual([
      {
        key: 'payout_unconfirmed:2027-03',
        title: 'Payout batch 2027-03: transfers not confirmed after 7 days',
        detail: { notConfirmed: 2, sentAt: day('02').toISOString() },
      },
    ]);
  });

  // Plan 7.5: by hand works up to about 50.
  it('a batch that pays forty streamers says that a payout company is due', async () => {
    await batch('draft', { payouts: PAYOUT_WATCH.manyPayees - 1 });
    expect(await keys(day('01'))).toEqual(['payout_draft:2027-03']);
    await batch('draft', { payouts: 40, cutoffAt: new Date('2027-04-01T06:00:00Z') });
    expect((await payoutAlerts(db.sql, day('01'))).at(-1)).toEqual({
      key: 'payout_many:2027-04',
      title: 'Payout batch 2027-04 pays 40 streamers: it is time for a payout company',
      detail: { byHandWorksUpTo: 50 },
    });
  });

  it('nothing for a batch that is done; and every key is one that can be cleared', async () => {
    await batch('closed', { payouts: 60, paid: 60 });
    expect(await keys(new Date('2027-06-01T06:00:00Z'))).toEqual([]);
    await batch('exported', {
      ...{ payouts: 60, cutoffAt: new Date('2027-04-01T06:00:00Z'), exportError: 'x' },
    });
    await batch('draft', { cutoffAt: new Date('2027-05-03T06:00:00Z') });
    const all = await keys(new Date('2027-06-01T06:00:00Z'));
    expect(all).toHaveLength(6);
    // And the one about names, above.
    const prefixes = new Set([...all, 'payout_payees:x'].map((key) => `${key.split(':')[0]}:`));
    expect([...prefixes].sort()).toEqual([...PAYOUT_ALERTS].sort());
  });
});
