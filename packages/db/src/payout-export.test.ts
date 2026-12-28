import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type BankDetails,
  type BankFileFormat,
  csvFormat,
  bankFileMatches,
  generateKeyEntry,
  ManualBankFile,
  parseKeyring,
  type PayoutInstruction,
} from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { balances } from './balances';
import { decideQueueItem, openQueueItem } from './founder-queue';
import { placeHold, releaseHold } from './holds';
import type { TransactionalQueue } from './messages';
import { foundOwnPurchase } from './own-purchases';
import { approveBatch, draftPayouts, payoutBatch } from './payout-batches';
import {
  bankFileStore,
  byBankFile,
  dropOldBankFiles,
  exportAgain,
  exportPayoutBatch,
  type FindPayoutProvider,
  PayoutExportError,
  takeBankFile,
} from './payout-export';
import { markPayoutFailed, markPayoutsPaid } from './payout-results';
import { creditSales, holdSales, takeSalesBack } from './sale-corrections';
import { books, seedPayee, type PayeeToSeed, type Sale, type Streamer } from './test-books';
import {
  recordReferralVoid,
  someoneWaits,
  tablesHolding,
  useMigratedDatabase,
} from './test-helpers';

const MARCH = new Date('2027-03-01T06:00:00Z');
const minutes = (count: number, from = MARCH) => new Date(from.getTime() + count * 60_000);
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const key = (name: string) => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, name);

const IBAN = 'SE4550000000058398257466';
const US: BankDetails = { kind: 'us', routingNumber: '021000021', accountNumber: '000123456789' };
const SWIFT: BankDetails = { kind: 'swift', bic: 'DEUTDEFF', accountNumber: 'X9988776655' };

describe('handing a payout batch over (plan 7.2 step 3)', () => {
  const db = useMigratedDatabase();
  const book = books(() => db.sql, MARCH);
  const keys = { sealing: key('SEALING_KEYS'), accounts: key('ACCOUNT_HASH_KEYS') };
  let app: postgres.Sql;
  let founderId = '';
  let now = MARCH;
  const clock = () => now;
  const jobs: string[] = [];
  const queue: TransactionalQueue = {
    send: async (name) => {
      jobs.push(name);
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
  beforeEach(async () => {
    now = MARCH;
    jobs.length = 0;
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`TRUNCATE payout_items, payouts, payout_batches, payout_files, payout_profiles CASCADE`;
      await tx`UPDATE creators SET first_payout_at = NULL`;
    });
  });

  const bank = () => byBankFile(bankFileStore(app, keys, clock));
  const handOver = (batchId: string, provider: FindPayoutProvider = bank()) =>
    exportPayoutBatch({ sql: app, sealing: keys.sealing, provider, clock }, batchId);
  /** As a founder does whose page shows when a file of the batch was last taken along. */
  const takeKnowing = (batchId: string, fileTakenAt: Date | null, at = now) =>
    takeBankFile(app, keys.sealing, { batchId, founderId, seen: { fileTakenAt }, now: at });
  /** The file, for a founder whose page is up to date; null when none waits. */
  const take = async (batchId: string, at = now) => {
    const file = await takeKnowing(batchId, (await seen(batchId)).fileTakenAt, at);
    if (file === 'none') return null;
    if (file === 'changed' || !('content' in file)) throw new Error(JSON.stringify(file));
    return file;
  };
  const again = async (batchId: string, known?: Date | null) =>
    exportAgain(app, queue, {
      ...{ batchId, founderId, requestId: 'req_again', now },
      seen: {
        fileTakenAt:
          known === undefined
            ? ((await payoutBatch(app, batchId, now))?.fileTakenAt ?? null)
            : known,
      },
    });
  const seen = async (batchId: string, at = now) => {
    const batch = await payoutBatch(app, batchId, at);
    if (!batch) throw new Error('no batch');
    return batch;
  };
  /** Somebody with three old sales and checked details. */
  const ready = async (details?: PayeeToSeed, cents = 1000n) => {
    const by = await book.streamer();
    await seedPayee(db.sql, keys, by.creatorId, details);
    await book.enoughSales(by, cents);
    return by;
  };
  const approved = async () => {
    const made = await draftPayouts(app, MARCH);
    if (!made) throw new Error('no draft');
    const { digest } = await seen(made.batchId);
    const result = await approveBatch(app, queue, {
      ...{ batchId: made.batchId, digest, founderId, requestId: 'req_payout', now },
    });
    expect(result).toBe('approved');
    return made.batchId;
  };
  const payoutOf = async (batchId: string, creatorId: string) => {
    const payout = (await seen(batchId)).payouts.find((one) => one.creatorId === creatorId);
    if (!payout) throw new Error('not in the batch');
    return payout;
  };
  const context = () => ({ queue, actor: `founder:${founderId}`, requestId: 'req_mark', now });
  const fail = async (batchId: string, creatorId: string, failure: 'returned' | 'not_sent') => {
    const { id: payoutId, status, leftAt } = await payoutOf(batchId, creatorId);
    if (status === 'failed') throw new Error('it has failed already');
    return markPayoutFailed(app, context(), {
      ...{ payoutId, failure, newDetails: false, seen: { status, leftAt } },
      ...{ reason: 'The bank said no.', feeCents: 0n },
      notice: () => ({ kind: 'payout', subject: 'Your payout', body: 'It did not arrive.' }),
    });
  };
  const audits = (batchId: string) => db.sql`
    SELECT actor, action, after FROM audit_log
    WHERE entity = ${`payout_batch:${batchId}`} AND action NOT IN ('payout_batch.draft', 'payout_batch.approve')
    ORDER BY id
  `;

  it('writes the file for the bank, and the payouts are on their way', async () => {
    const maya = await ready({ name: 'Maya Lind' });
    const sam = await ready({ bank: US, name: 'Sam "Sammy" Ray', country: 'US' }, 2000n);
    const erik = await ready({ bank: SWIFT, name: '=cmd, Erik', country: 'DE' });
    const batchId = await approved();
    now = minutes(1);
    expect(await handOver(batchId)).toBe('exported');

    const batch = await seen(batchId);
    expect(batch).toMatchObject({
      ...{ status: 'exported', exportedAt: now, provider: 'bank_file', fileFormat: 'csv-1' },
      ...{ exportError: null, exportAskedAt: null, fileUntil: minutes(61), exportable: true },
      ...{ fileTakenAt: null, fileTakenBy: null },
    });
    expect(
      batch.payouts.map(({ status, exportedAt, leftAt }) => [status, exportedAt, leftAt]),
    ).toEqual(Array.from({ length: 3 }, () => ['exported', now, null]));
    for (const { creatorId } of [maya, sam, erik]) {
      expect(await balances(app, creatorId, now)).toMatchObject({ clearedCents: 0n });
    }
    expect((await balances(app, sam.creatorId, now)).inPayoutCents).toBe(6000n);

    const file = await take(batchId, minutes(2));
    expect(file).toMatchObject({
      name: 'streamerpay-payouts-2027-03.csv',
      contentType: 'text/csv; charset=utf-8',
    });
    const rows = file?.content.trimEnd().split('\r\n') ?? [];
    expect(rows).toHaveLength(4);
    const row = async (creatorId: string) => {
      const { id } = await payoutOf(batchId, creatorId);
      return rows.find((line) => line.startsWith(id))?.slice(id.length + 1);
    };
    expect(await row(maya.creatorId)).toBe(
      `Maya Lind,SE,IBAN ${IBAN},USD 30.00,StreamerPay 2027-03`,
    );
    expect(await row(sam.creatorId)).toBe(
      '"Sam ""Sammy"" Ray",US,"ABA 021000021, account 000123456789",USD 60.00,StreamerPay 2027-03',
    );
    expect(await row(erik.creatorId)).toBe(
      `"'=cmd, Erik",DE,"SWIFT DEUTDEFF, account X9988776655",USD 30.00,StreamerPay 2027-03`,
    );
    // What is left of it: the version of a key and a hash under it, and never a hash that anybody could
    // try account numbers against.
    const [version, hash = ''] = batch.providerReference?.split(':') ?? [];
    const kept = { keyVersion: Number(version), hash };
    expect(bankFileMatches(keys.accounts, file?.content ?? '', kept)).toBe(true);
    expect(hash).not.toBe(sha256(file?.content ?? ''));
    expect(await seen(batchId)).toMatchObject({
      ...{ fileTakenAt: minutes(2), fileTakenBy: 'ada@group.test', fileUntil: null },
      payouts: [{ leftAt: minutes(2) }, { leftAt: minutes(2) }, { leftAt: minutes(2) }],
    });
    expect(await audits(batchId)).toMatchObject([
      {
        ...{ actor: 'system:payout-export', action: 'payout_batch.export' },
        after: {
          ...{ provider: 'bank_file', reference: batch.providerReference },
          ...{ payouts: 3, cents: '12000' },
        },
      },
      {
        ...{ actor: `founder:${founderId}`, action: 'payout_batch.download' },
        after: { reference: batch.providerReference, transfers: 3 },
      },
    ]);
  });

  it('keeps nothing of the bank details but the hash, before the download and after', async () => {
    await ready();
    await ready({ bank: US, name: 'Sam Ray', country: 'US' });
    const batchId = await approved();
    await handOver(batchId);
    const secrets = [IBAN, '000123456789', '021000021'];
    const bytes = secrets.map((text) => Buffer.from(text).toString('hex'));
    expect(await tablesHolding(db.sql, [...secrets, ...bytes])).toEqual([]);
    expect(await db.sql`SELECT 1 FROM payout_files`).toHaveLength(1);
    const content = (await take(batchId))?.content ?? '';
    expect(content).toContain(IBAN);
    expect(await db.sql`SELECT 1 FROM payout_files`).toHaveLength(0);
    expect(await tablesHolding(db.sql, [...secrets, ...bytes, sha256(content)])).toEqual([]);
  });

  it('gives the file once, within the hour, and only with its own keys', async () => {
    await ready();
    const batchId = await approved();
    expect(await take(batchId)).toBeNull();
    await handOver(batchId);
    const other = takeBankFile(app, key('SEALING_KEYS'), {
      ...{ batchId, founderId, seen: { fileTakenAt: null }, now },
    });
    await expect(other).rejects.toThrow();
    expect((await seen(batchId)).fileUntil).toEqual(minutes(60));

    expect(await take(batchId, minutes(60))).toBeNull();
    expect((await seen(batchId, minutes(60))).fileUntil).toBeNull();
    expect(await take(batchId, minutes(59))).not.toBeNull();
    expect(await take(batchId, minutes(59))).toBeNull();

    await again(batchId);
    await handOver(batchId);
    expect(await dropOldBankFiles(app, minutes(59))).toBe(0);
    expect(await dropOldBankFiles(app, minutes(60))).toBe(1);
    expect(await take(batchId, minutes(59))).toBeNull();
  });

  describe('making the file again', () => {
    it('gives the same file, as often as a founder asks for it', async () => {
      await ready();
      await ready({ bank: US, name: 'Sam Ray', country: 'US' });
      const batchId = await approved();
      await handOver(batchId);
      const first = await take(batchId);
      const { providerReference, exportedAt } = await seen(batchId);
      now = minutes(300);
      expect(await again(batchId)).toBe('queued');
      expect(jobs).toEqual(['payout-export', 'payout-export']);
      expect((await seen(batchId)).exportAskedAt).toEqual(now);
      expect(await handOver(batchId)).toBe('again');
      expect(await take(batchId)).toEqual(first);
      expect(await seen(batchId)).toMatchObject({ providerReference, exportedAt });
      expect((await audits(batchId)).map(({ action }) => action)).toEqual([
        ...['payout_batch.export', 'payout_batch.download', 'payout_batch.export_again'],
        ...['payout_batch.export', 'payout_batch.download'],
      ]);
    });

    // The queue runs a job again that it never heard the end of, and an earlier try can come after a later
    // one. A second file of the same transfers would pay everybody twice.
    it('never happens by itself', async () => {
      await ready();
      const batchId = await approved();
      await handOver(batchId);
      const { fileUntil } = await seen(batchId);
      now = minutes(5);
      expect(await handOver(batchId)).toBe('nothing to do');
      expect((await seen(batchId)).fileUntil).toEqual(fileUntil);
      expect(await take(batchId)).not.toBeNull();
      expect(await handOver(batchId)).toBe('nothing to do');
      expect(await seen(batchId)).toMatchObject({ fileUntil: null, exportError: null });
      expect(await take(batchId)).toBeNull();
      expect((await audits(batchId)).map(({ action }) => action)).toEqual([
        'payout_batch.export',
        'payout_batch.download',
      ]);
    });

    it('not even when two runs of the job overlap', async () => {
      await ready();
      const batchId = await approved();
      const store = bankFileStore(app, keys, clock);
      /** A run that is held up before it keeps its file, and one that is after it did. */
      const slow = (when: 'before' | 'after', meanwhile: () => Promise<unknown>) => () =>
        new ManualBankFile({
          ...store,
          keep: async (id, file) => {
            if (when === 'before') await meanwhile();
            const reference = await store.keep(id, file);
            if (when === 'after') await meanwhile();
            return reference;
          },
        });
      const faster = async () => {
        expect(await handOver(batchId)).toBe('exported');
        expect(await take(batchId)).not.toBeNull();
      };
      expect(await handOver(batchId, slow('before', faster))).toBe('nothing to do');
      expect(await seen(batchId)).toMatchObject({ fileUntil: null, exportError: null });

      now = minutes(10);
      await again(batchId);
      const fasterAgain = async () => {
        expect(await handOver(batchId)).toBe('again');
        expect(await take(batchId)).not.toBeNull();
      };
      expect(await handOver(batchId, slow('after', fasterAgain))).toBe('nothing to do');
      expect(await seen(batchId)).toMatchObject({ fileUntil: null, exportError: null });
      expect(await db.sql`SELECT 1 FROM payout_files`).toHaveLength(0);
    });

    it('is refused to a founder who does not know that another took one along', async () => {
      await ready();
      const batchId = await approved();
      await handOver(batchId);
      // Two founders look at the page. One takes the file to the bank.
      const known = (await seen(batchId)).fileTakenAt;
      expect(known).toBeNull();
      expect(await take(batchId)).not.toBeNull();
      expect(await again(batchId, known)).toBe('changed');
      expect(await seen(batchId)).toMatchObject({ exportAskedAt: null, fileUntil: null });

      // Nor do they get the next one without a word about the first.
      now = minutes(20);
      expect(await again(batchId)).toBe('queued');
      await handOver(batchId);
      expect(await takeKnowing(batchId, known)).toBe('changed');
      expect((await seen(batchId)).fileUntil).not.toBeNull();
      expect(await take(batchId)).not.toBeNull();
      expect((await seen(batchId)).fileTakenAt).toEqual(now);
    });

    it('knows its file under a key that was replaced since', async () => {
      await ready();
      const batchId = await approved();
      await handOver(batchId);
      const file = await take(batchId);
      const { providerReference } = await seen(batchId);
      const entry = (version: number) =>
        `${version}:${keys.accounts.key(version).toString('base64')}`;
      const accounts = parseKeyring(
        `${generateKeyEntry(2)},${entry(1)}`,
        ...([{ min: 32, max: 32 }, 'ACCOUNT_HASH_KEYS'] as const),
      );
      await again(batchId);
      const rotated = byBankFile(bankFileStore(app, { ...keys, accounts }, clock));
      expect(await handOver(batchId, rotated)).toBe('again');
      expect((await seen(batchId)).providerReference).toBe(providerReference);
      expect(await take(batchId)).toEqual(file);
    });

    it('happens by itself for the others when somebody is taken out before anybody has it', async () => {
      const [maya, erik] = [await ready(), await ready({ name: 'Erik Holm' })];
      const batchId = await approved();
      await handOver(batchId);
      const old = await seen(batchId);
      jobs.length = 0;
      expect(await fail(batchId, erik.creatorId, 'not_sent')).toBe('marked');
      expect(await seen(batchId)).toMatchObject({
        ...{ status: 'exported', fileUntil: null, exportable: true, exportAskedAt: now },
        providerReference: old.providerReference,
      });
      expect(jobs).toEqual(['message-send', 'payout-export']);
      expect(await take(batchId)).toBeNull();

      expect(await handOver(batchId)).toBe('again');
      const { providerReference } = await seen(batchId);
      const file = await take(batchId);
      expect(providerReference).not.toBe(old.providerReference);
      expect(file?.content).toContain('Maya Lind');
      expect(file?.content).not.toContain('Erik Holm');
      expect((await payoutOf(batchId, maya.creatorId)).status).toBe('exported');

      // Once somebody has the file it takes a founder to ask, who hears of that first.
      jobs.length = 0;
      expect(await fail(batchId, maya.creatorId, 'not_sent')).toBe('marked');
      expect(jobs).toEqual(['message-send']);
    });

    it('is over once the bank has paid or returned one of its transfers', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await approved();
      await handOver(batchId);
      await take(batchId);
      // Somebody waits for another one when the first transfer comes back.
      await again(batchId);
      expect(await fail(batchId, erik.creatorId, 'returned')).toBe('marked');
      expect(await seen(batchId)).toMatchObject({
        ...{ fileUntil: null, exportable: false, exportAskedAt: null },
      });
      expect(await take(batchId)).toBeNull();
      expect(await again(batchId)).toBe('not_open');
      expect(await handOver(batchId)).toBe('nothing to do');
      expect((await payoutOf(batchId, maya.creatorId)).status).toBe('exported');
    });

    it('never gives out a file with somebody in it who is marked, however it got there', async () => {
      const [, erik] = [await ready(), await ready()];
      const batchId = await approved();
      await handOver(batchId);
      const [kept] = await db.sql`SELECT * FROM payout_files`;
      await fail(batchId, erik.creatorId, 'not_sent');
      // As a job would that had read both of them before the founder's click, and is only done now.
      await db.sql`INSERT INTO payout_files ${db.sql(kept ?? {})}`;
      await db.sql`UPDATE payout_batches SET export_asked_at = NULL WHERE id = ${batchId}`;
      expect((await seen(batchId)).fileUntil).toBeNull();
      expect(await take(batchId)).toBeNull();
    });

    it('is not for a batch that is a draft, or done, or not there', async () => {
      const by = await ready();
      const made = await draftPayouts(app, MARCH);
      const batchId = made?.batchId ?? '';
      expect(await again(batchId)).toBe('changed');
      expect(await handOver(batchId)).toBe('nothing to do');
      const { digest } = await seen(batchId);
      await approveBatch(app, queue, { batchId, digest, founderId, requestId: 'r', now });
      await handOver(batchId);
      await fail(batchId, by.creatorId, 'not_sent');
      expect(await seen(batchId)).toMatchObject({ status: 'closed', exportAskedAt: null });
      expect(await again(batchId)).toBe('closed');
      expect(await handOver(batchId)).toBe('nothing to do');
      expect(await handOver(randomUUID())).toBe('nothing to do');
      expect(await again(randomUUID())).toBe('changed');
    });

    it('a format that writes something else by now does not replace what the bank has', async () => {
      await ready();
      const batchId = await approved();
      await handOver(batchId);
      const { providerReference } = await seen(batchId);
      const changed: BankFileFormat = {
        ...csvFormat,
        write: (...of) => `${csvFormat.write(...of)} `,
      };
      const provider = () => new ManualBankFile(bankFileStore(app, keys, clock), changed);
      await again(batchId);
      await expect(handOver(batchId, provider)).rejects.toThrow('keeps its file hash');
      expect(await seen(batchId)).toMatchObject({ providerReference, fileUntil: null });
      expect(await take(batchId)).toBeNull();
      expect((await seen(batchId)).exportError).toBe('Something went wrong on our side.');
      expect(await handOver(batchId)).toBe('again');
      expect((await seen(batchId)).exportError).toBeNull();
    });
  });

  describe('when it does not go through', () => {
    it('the batch stays approved and says why, and the next try hands it over', async () => {
      const by = await ready();
      const batchId = await approved();
      const down: FindPayoutProvider = () => ({
        name: 'paying_company',
        submitBatch: () => Promise.reject(new Error(`500 for ${IBAN}`)),
        getStatus: () => Promise.resolve([]),
        cancel: () => Promise.resolve(),
      });
      await expect(handOver(batchId, down)).rejects.toThrow('500');
      expect(await seen(batchId)).toMatchObject({
        ...{ status: 'approved', exportError: 'Something went wrong on our side.' },
        ...{ provider: null, payouts: [{ status: 'included' }] },
      });
      expect(await again(batchId)).toBe('queued');
      expect((await seen(batchId)).exportError).toBeNull();
      expect(await handOver(batchId)).toBe('exported');
      expect((await payoutOf(batchId, by.creatorId)).status).toBe('exported');
    });

    it('says whether somebody lives where we may not send money, or only banks there', async () => {
      const [lives, banks] = [
        await ready(),
        await ready({ bank: { kind: 'swift', bic: 'BFICCUHH', accountNumber: '1234567890' } }),
      ];
      const batchId = await approved();
      // The list of countries grew since the approval.
      await db.sql`UPDATE payout_profiles SET country = 'BY' WHERE creator_id = ${lives.creatorId}`;
      const name = ({ code }: { code: string }) => code.toLowerCase();
      await expect(handOver(batchId)).rejects.toThrow(PayoutExportError);
      expect((await seen(batchId)).exportError).toBe(
        `We may not send money to the country of ${name(lives)}. Take them out of the batch.`,
      );
      // Somebody who only banks there can give another account.
      expect(await fail(batchId, lives.creatorId, 'not_sent')).toBe('marked');
      await expect(handOver(batchId)).rejects.toThrow(PayoutExportError);
      expect((await seen(batchId)).exportError).toBe(
        `We may not send money to the bank of ${name(banks)}, because of its country. Take them out of the batch, and have them give another account.`,
      );
    });

    it('names whose details cannot be opened, and nothing of what is in them', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await approved();
      const other = { sql: app, sealing: key('SEALING_KEYS'), provider: bank(), clock };
      const names = [maya, erik].map(({ code }) => code.toLowerCase());
      const failed = exportPayoutBatch(other, batchId);
      await expect(failed).rejects.toThrow(PayoutExportError);
      const { exportError, status } = await seen(batchId);
      expect(status).toBe('approved');
      expect(exportError).toMatch(/^The bank details of .* can’t be opened\.$/);
      for (const name of names) expect(exportError).toContain(name);
      expect(exportError).not.toContain(IBAN);
    });

    it('a job that died after the provider had it hands over the same batch', async () => {
      await ready();
      const batchId = await approved();
      const given: { batch: string; transfers: readonly PayoutInstruction[] }[] = [];
      const provider: FindPayoutProvider = () => ({
        name: 'paying_company',
        submitBatch: async (transfers, batch) => {
          given.push({ batch: batch.id, transfers });
          if (given.length === 1) throw new Error('the connection was lost');
          return { batchId: batch.id, reference: `po_${batch.id}` };
        },
        getStatus: () => Promise.resolve([]),
        cancel: () => Promise.resolve(),
      });
      await expect(handOver(batchId, provider)).rejects.toThrow('the connection was lost');
      expect(await handOver(batchId, provider)).toBe('exported');
      expect(given).toHaveLength(2);
      expect(given[1]).toEqual(given[0]);
      expect(await seen(batchId)).toMatchObject({
        ...{ provider: 'paying_company', providerReference: `po_${batchId}`, fileFormat: null },
        // There is no file to make again, and no founder has to take one along: it has them.
        ...{ fileUntil: null, exportable: false, payouts: [{ leftAt: now }] },
      });
      expect(await handOver(batchId, provider)).toBe('nothing to do');
    });

    it('a founder who takes somebody out at that moment is not too late', async () => {
      const [maya, erik] = [await ready(), await ready({ name: 'Erik Holm' })];
      const batchId = await approved();
      const store = bankFileStore(app, keys, clock);
      let first = true;
      const provider: FindPayoutProvider = () =>
        new ManualBankFile({
          ...store,
          keep: async (id, file) => {
            const reference = await store.keep(id, file);
            if (first) expect(await fail(batchId, erik.creatorId, 'not_sent')).toBe('marked');
            first = false;
            return reference;
          },
        });
      await expect(handOver(batchId, provider)).rejects.toThrow('the batch changed');
      expect((await seen(batchId)).status).toBe('approved');
      expect(await take(batchId)).toBeNull();
      expect(await handOver(batchId, provider)).toBe('exported');
      expect((await take(batchId))?.content).not.toContain('Erik Holm');
      expect((await payoutOf(batchId, maya.creatorId)).status).toBe('exported');
      expect((await payoutOf(batchId, erik.creatorId)).exportedAt).toBeNull();
    });

    it('goes on without somebody who stands in the way, once a founder takes them out', async () => {
      const [maya, erik] = [await ready(), await ready({ name: 'Erik Holm' })];
      const batchId = await approved();
      await db.sql`UPDATE payout_profiles SET key_version = 9 WHERE creator_id = ${erik.creatorId}`;
      await expect(handOver(batchId)).rejects.toThrow(PayoutExportError);
      expect((await seen(batchId)).exportError).toContain('can’t be opened');
      jobs.length = 0;
      expect(await fail(batchId, erik.creatorId, 'not_sent')).toBe('marked');
      expect(await seen(batchId)).toMatchObject({ exportError: null, exportAskedAt: now });
      expect(jobs).toContain('payout-export');
      expect(await handOver(batchId)).toBe('exported');
      expect((await payoutOf(batchId, maya.creatorId)).status).toBe('exported');
    });
  });

  // Creator Terms 15.9, 16.5 and 27.9 (d): a payout that is on hold waits, whenever the hold came.
  describe('for somebody whose money is on hold by now', () => {
    const by = (reason: 'suspension' | 'fraud_review' | 'bank_change') => ({
      ...{ reason, actor: 'system:test', now },
    });
    const hold = (subject: Parameters<typeof placeHold>[1], reason: Parameters<typeof by>[0]) =>
      app.begin((tx) => placeHold(tx, subject, by(reason)));
    const end = (subject: Parameters<typeof placeHold>[1], reason: Parameters<typeof by>[0]) =>
      app.begin((tx) => releaseHold(tx, subject, by(reason)));

    it('makes no file, and says who it is', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await approved();
      await hold({ creatorId: maya.creatorId }, 'suspension');
      const failed = handOver(batchId);
      await expect(failed).rejects.toThrow(PayoutExportError);
      const { handle } = await payoutOf(batchId, maya.creatorId);
      expect((await seen(batchId)).exportError).toBe(
        `The money of ${handle} is on hold by now. Take them out of the batch, or end the hold and try again.`,
      );
      expect((await payoutOf(batchId, maya.creatorId)).heldFor).toBe('suspension');
      expect((await payoutOf(batchId, erik.creatorId)).heldFor).toBeNull();
      await end({ creatorId: maya.creatorId }, 'suspension');
      expect(await handOver(batchId)).toBe('exported');
    });

    it('counts a hold on one of the sales it pays, and not one on a sale that is not in it', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const [sold] = await db.sql<{ orderId: string }[]>`
        SELECT order_id AS "orderId" FROM ledger_entries WHERE account_id = ${maya.creatorId} LIMIT 1
      `;
      const later = await book.sale(maya, 1);
      const batchId = await approved();
      await hold({ orderId: later.orderId }, 'fraud_review');
      expect((await payoutOf(batchId, maya.creatorId)).heldFor).toBeNull();
      // What another streamer earns on it is held, and not what this one does.
      await hold({ orderId: sold?.orderId ?? '', creatorId: erik.creatorId }, 'fraud_review');
      expect((await payoutOf(batchId, maya.creatorId)).heldFor).toBeNull();
      await hold({ orderId: sold?.orderId ?? '' }, 'fraud_review');
      expect((await payoutOf(batchId, maya.creatorId)).heldFor).toBe('fraud_review');
      await expect(handOver(batchId)).rejects.toThrow(PayoutExportError);
    });

    // 36.20 and 36.24: once the bank has it, a share stays paid, whoever they turn out to be.
    it('counts a share in the sales of somebody who may be the same person', async () => {
      const bo = await ready();
      const maya = await book.streamer(bo);
      await book.sale(maya, 40);
      await book.checked(maya, 'passed');
      const batchId = await approved();
      expect(await payoutOf(batchId, bo.creatorId)).toMatchObject({
        ...{ amountCents: 3005n, heldFor: null },
      });
      await book.checked(maya, 'soft', { matches: ['device'], at: minutes(5) });
      expect((await payoutOf(batchId, bo.creatorId)).heldFor).toBe('referral_check');
      await expect(handOver(batchId)).rejects.toThrow(PayoutExportError);
      // A founder says that they are two people, and then finds that they are one, while the file waits.
      const actor = `founder:${founderId}`;
      await book.checked(maya, 'passed', { matches: ['device'], at: minutes(6), actor });
      expect(await handOver(batchId)).toBe('exported');
      await recordReferralVoid(db.sql, maya.creatorId);
      const { handle, heldFor } = await payoutOf(batchId, bo.creatorId);
      expect(heldFor).toBe('referral_check');
      expect(await takeKnowing(batchId, null)).toEqual({ onHold: [handle] });
      // Once it has left, the share stays paid (36.26).
      await db.sql`UPDATE payouts SET left_at = ${minutes(7)} WHERE batch_id = ${batchId}`;
      expect((await payoutOf(batchId, bo.creatorId)).heldFor).toBeNull();
    });

    it('keeps the file back when the hold comes while it waits', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await approved();
      await handOver(batchId);
      await hold({ creatorId: maya.creatorId }, 'fraud_review');
      const { handle } = await payoutOf(batchId, maya.creatorId);
      expect(await takeKnowing(batchId, null)).toEqual({ onHold: [handle] });
      expect((await seen(batchId)).fileTakenAt).toBeNull();
      expect(await fail(batchId, maya.creatorId, 'not_sent')).toBe('marked');
      expect(await handOver(batchId)).toBe('again');
      expect((await take(batchId))?.content.trimEnd().split('\r\n')).toHaveLength(2);
      expect((await payoutOf(batchId, erik.creatorId)).leftAt).toEqual(now);
    });

    // 16.5: "If there is a match, we hold the payout until it is cleared up."
    it('counts a name on a sanctions list that they gave since, until a founder has decided', async () => {
      const [maya, erik] = [await ready(), await ready()];
      const batchId = await approved();
      await handOver(batchId);
      // They change their details, and the new name is like one on a list (`confirmPayoutDetails`).
      const match = async (name: string) => {
        const newer = await seedPayee(db.sql, keys, maya.creatorId, { name, checked: false });
        return openQueueItem(app, {
          ...{ kind: 'payee_check', subject: `payout_profile:${newer}`, now },
          evidence: { listed: name },
        });
      };
      now = minutes(5);
      const { id } = await match('John Doe');
      await hold({ creatorId: maya.creatorId }, 'bank_change');
      const { handle, heldFor, openItems } = await payoutOf(batchId, maya.creatorId);
      expect([heldFor, openItems]).toEqual(['sanctions_match', 1]);
      expect(await takeKnowing(batchId, null)).toEqual({ onHold: [handle] });
      await again(batchId);
      await expect(handOver(batchId)).rejects.toThrow('is on hold by now');
      expect(await payoutOf(batchId, erik.creatorId)).toMatchObject({
        heldFor: null,
        openItems: 0,
      });

      // It is somebody else of that name: the file pays them, by the details it was approved with.
      const clear = { founderId, decision: 'clear', reason: 'Another birthday', now };
      await decideQueueItem(app, id, clear);
      expect((await payoutOf(batchId, maya.creatorId)).heldFor).toBeNull();
      expect(await handOver(batchId)).toBe('again');
      expect((await take(batchId))?.content).toContain('Maya Lind');
      // One that comes after the transfer has left holds the next payout, and not this one.
      await match('Jane Doe');
      expect(await payoutOf(batchId, maya.creatorId)).toMatchObject({
        heldFor: null,
        openItems: 1,
      });
    });

    // 16.6 and 16.7: the hold is about the new account. The batch was approved with the old one.
    it('pays by the old bank details when there are new ones since the approval', async () => {
      const maya = await ready();
      const batchId = await approved();
      await hold({ creatorId: maya.creatorId }, 'bank_change');
      expect((await payoutOf(batchId, maya.creatorId)).heldFor).toBeNull();
      expect(await handOver(batchId)).toBe('exported');
      expect((await take(batchId))?.content).toContain(IBAN);
    });
  });

  // Creator Terms 27.10 and 27.13: what was fraud is kept back. A refund alone stops nothing: a batch pays
  // what was approved, and the next one evens it out (`payout-refunds.test.ts`).
  describe('for somebody whose sales a founder has taken back since', () => {
    const says = () =>
      ({ kind: 'review', subject: 'About a sale', body: 'About a sale.' }) as const;
    const about = ({ creatorId }: Streamer, orders: { orderId: string }[]) => ({
      ...{ creatorId, founderId, reason: 'The bank says so', requestId: 'req_sales', now },
      orderIds: orders.map(({ orderId }) => orderId),
    });
    const takeBack = (
      by: Streamer,
      orders: { orderId: string }[],
      why: Parameters<typeof takeSalesBack>[2]['why'] = 'stolen_card',
    ) => takeSalesBack(app, queue, { ...about(by, orders), why, notice: says });
    /** Somebody with five old sales, so that something is left of their payout without one. */
    const seller = async (cents = 1000n) => {
      const by = await book.streamer();
      await seedPayee(db.sql, keys, by.creatorId);
      const sold = await book.enoughSales(by, cents);
      for (const day of [43, 44]) sold.push(await book.sale(by, day, { cents }));
      return { by, sold: sold as [Sale, ...Sale[]] };
    };
    const why = async (batchId: string) => (await seen(batchId)).exportError;

    it('makes no file, though the hold went with the finding, and says what to do', async () => {
      const { by: maya, sold } = await seller();
      const erik = await ready({ name: 'Erik Holm' });
      const batchId = await approved();
      const [first] = sold;
      await holdSales(app, about(maya, [first]));
      await expect(handOver(batchId)).rejects.toThrow('is on hold by now');
      now = minutes(5);
      await takeBack(maya, [first]);
      const { handle, ...payout } = await payoutOf(batchId, maya.creatorId);
      expect(payout).toMatchObject({ heldFor: null, takenBack: true, amountCents: 5000n });
      expect((await payoutOf(batchId, erik.creatorId)).takenBack).toBe(false);
      await again(batchId);
      await expect(handOver(batchId)).rejects.toThrow(PayoutExportError);
      expect(await why(batchId)).toBe(
        `A founder took back sales of ${handle} that this batch still pays. Take them out of the batch: a later one pays what is left.`,
      );

      // One press, and the others go on. What was fraud stays with us, and the rest is theirs.
      expect(await fail(batchId, maya.creatorId, 'not_sent')).toBe('marked');
      expect(await handOver(batchId)).toBe('exported');
      const file = (await take(batchId))?.content ?? '';
      expect(file).toContain('Erik Holm');
      expect(file).not.toContain('Maya Lind');
      expect(await balances(app, maya.creatorId, now)).toMatchObject({
        ...{ clearedCents: 4000n, inPayoutCents: 0n, heldCents: 0n },
      });
      now = new Date('2027-04-01T06:00:00Z');
      const april = (await draftPayouts(app, now))?.batchId ?? '';
      expect((await payoutOf(april, maya.creatorId)).amountCents).toBe(4000n);
    });

    it('gives none out that waits, and makes no other one once it has left', async () => {
      const { by: maya, sold } = await seller();
      const erik = await ready({ name: 'Erik Holm' });
      const batchId = await approved();
      await handOver(batchId);
      const [first, second] = sold;
      await takeBack(maya, [first], 'own_purchase');
      const { handle } = await payoutOf(batchId, maya.creatorId);
      expect(await takeKnowing(batchId, null)).toEqual({ takenBack: [handle], left: false });
      expect((await seen(batchId)).fileUntil).not.toBeNull();
      expect(await fail(batchId, maya.creatorId, 'not_sent')).toBe('marked');
      expect(await handOver(batchId)).toBe('again');
      expect((await take(batchId))?.content.trimEnd().split('\r\n')).toHaveLength(2);
      expect((await payoutOf(batchId, erik.creatorId)).leftAt).toEqual(now);

      // Another month, and the file is lost on its way to the bank.
      now = new Date('2027-04-01T06:00:00Z');
      const april = (await draftPayouts(app, now))?.batchId ?? '';
      const { digest } = await seen(april);
      await approveBatch(app, queue, { batchId: april, digest, founderId, requestId: 'r', now });
      await handOver(april);
      await take(april);
      if (!second) throw new Error('nothing sold');
      await takeBack(maya, [second], 'software');
      await again(april);
      await expect(handOver(april)).rejects.toThrow(PayoutExportError);
      expect(await why(april)).toBe(
        `A founder took back sales of ${handle} that this batch still pays. Mark their transfer as failed, since it was not sent: a later batch pays what is left.`,
      );
      expect(await fail(april, maya.creatorId, 'not_sent')).toBe('marked');
      expect((await seen(april)).status).toBe('closed');
      expect((await balances(app, maya.creatorId, now)).clearedCents).toBe(3000n);
    });

    it('goes on once they are credited after all, since nothing is left to stop it', async () => {
      // 30% of what one leaves here, which has no card fee.
      const { by: maya, sold } = await seller(810n);
      const batchId = await approved();
      await takeBack(maya, [sold[0]]);
      await expect(handOver(batchId)).rejects.toThrow(PayoutExportError);
      await creditSales(app, queue, { ...about(maya, [sold[0]]), notice: says });
      expect((await payoutOf(batchId, maya.creatorId)).takenBack).toBe(false);
      expect(await handOver(batchId)).toBe('exported');
      // It is paid once: what was taken back and what was given again come to nothing.
      const { inPayoutCents, clearedCents, reservedCents } = await balances(
        ...([app, maya.creatorId, now] as const),
      );
      expect([inPayoutCents, clearedCents + reservedCents]).toEqual([4050n, 0n]);
    });

    it('goes on when the payout takes them off already, and when software alone found one', async () => {
      const { by: maya, sold } = await seller();
      const march = await approved();
      await handOver(march);
      await take(march);
      const { payouts } = await seen(march);
      const open = { transfers: 1, cents: payouts[0]?.amountCents ?? 0n };
      await markPayoutsPaid(app, context(), {
        ...{ batchId: march, payoutId: null, reference: 'SP-3', seen: open },
      });
      // Paid for in March, so April takes it off.
      await takeBack(maya, [sold[0]]);
      const later: Sale[] = [];
      for (let i = 0; i < 8; i += 1) later.push(await book.sale(maya, 14, { cents: 1000n }));
      now = new Date('2027-04-01T06:00:00Z');
      const april = (await draftPayouts(app, now))?.batchId ?? '';
      const { digest } = await seen(april);
      await approveBatch(app, queue, { batchId: april, digest, founderId, requestId: 'r', now });
      expect(await payoutOf(april, maya.creatorId)).toMatchObject({
        ...{ amountCents: 7000n, takenBack: false },
      });
      // People who live together share a card (Creator Terms 8.4), so that is no finding of a person's.
      const found = app.begin((tx) => foundOwnPurchase(tx, later[0]?.orderId ?? '', ['card'], now));
      expect(await found).toBe(true);
      expect((await payoutOf(april, maya.creatorId)).takenBack).toBe(false);
      expect(await handOver(april)).toBe('exported');
      expect((await balances(app, maya.creatorId, now)).clearedCents).toBe(-1000n);
    });

    it('stops nobody else: whoever invited them is paid, and evens their share out', async () => {
      const bo = await ready({ name: 'Bo Ek' });
      const maya = await book.streamer(bo);
      await seedPayee(db.sql, keys, maya.creatorId);
      const [first] = await book.enoughSales(maya, 1000n);
      await book.checked(maya, 'passed');
      const batchId = await approved();
      if (!first) throw new Error('nothing sold');
      await takeBack(maya, [first]);
      expect(await payoutOf(batchId, bo.creatorId)).toMatchObject({
        ...{ amountCents: 3015n, takenBack: false },
      });
      await fail(batchId, maya.creatorId, 'not_sent');
      expect(await handOver(batchId)).toBe('exported');
      expect((await take(batchId))?.content).toContain('Bo Ek');
      expect((await balances(app, bo.creatorId, now)).clearedCents).toBe(-5n);
    });
  });

  // 7.3: a transfer of the month before can come back days after the next batch was approved.
  it('nobody is paid to bank details that did not work since the batch was approved', async () => {
    const [maya, erik] = [await ready(undefined, 2000n), await ready()];
    const march = await approved();
    await handOver(march);
    await take(march);
    const { payouts } = await seen(march);
    const cents = payouts.reduce((sum, { amountCents }) => sum + amountCents, 0n);
    await markPayoutsPaid(app, context(), {
      ...{ batchId: march, payoutId: null, reference: 'SP-3', seen: { transfers: 2, cents } },
    });
    for (let i = 0; i < 3; i += 1) {
      for (const by of [maya, erik]) await book.sale(by, 14, { cents: 2000n });
    }
    now = new Date('2027-04-01T06:00:00Z');
    const drafted = await draftPayouts(app, now);
    const april = drafted?.batchId ?? '';
    const { digest } = await seen(april);
    const by = { batchId: april, digest, founderId, requestId: 'r', now };
    expect(await approveBatch(app, queue, by)).toBe('approved');
    await handOver(april);

    expect(await fail(march, maya.creatorId, 'returned')).toBe('marked');
    const { handle } = await payoutOf(april, maya.creatorId);
    const flagged = async () => (await seen(april)).payouts.map((one) => one.failedDetails);
    expect((await flagged()).filter(Boolean)).toHaveLength(1);
    expect((await payoutOf(april, maya.creatorId)).failedDetails).toBe(true);
    expect(await takeKnowing(april, null)).toEqual({ failedDetails: [handle] });
    expect((await seen(april)).fileUntil).not.toBeNull();
    await again(april);
    await expect(handOver(april)).rejects.toThrow(PayoutExportError);
    expect((await seen(april)).exportError).toBe(
      `The bank details of ${handle} didn’t work before. Take them out of the batch: a later one pays them, once they have saved others.`,
    );
    // Without them, the others go.
    expect(await fail(april, maya.creatorId, 'not_sent')).toBe('marked');
    expect((await flagged()).filter(Boolean)).toEqual([]);
    expect(await handOver(april)).toBe('again');
    expect((await take(april))?.content.trimEnd().split('\r\n')).toHaveLength(2);
    expect((await payoutOf(april, erik.creatorId)).leftAt).toEqual(now);
  });

  it('a file that is being downloaded and a transfer that is being marked wait for each other', async () => {
    const [, erik] = [await ready(), await ready()];
    const batchId = await approved();
    await handOver(batchId);
    const { id } = await payoutOf(batchId, erik.creatorId);
    let taken: ReturnType<typeof takeKnowing> | undefined;
    await db.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM payout_batches WHERE id = ${batchId} FOR UPDATE`;
      taken = takeKnowing(batchId, null);
      await someoneWaits(db.sql);
      await tx`
        UPDATE payouts SET status = 'failed', failure = 'not_sent', failed_at = ${now}, failure_reason = 'x'
        WHERE id = ${id}
      `;
      await tx`UPDATE payout_items SET released_at = ${now} WHERE payout_id = ${id}`;
    });
    expect(await taken).toBe('none');
  });

  // Plan 7.1: a payout is never negative, and no debit instruction ever exists.
  it('whatever happened to the sales, no row takes money or pays anybody nothing', async () => {
    let seed = 20270301;
    const random = (below: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * below);
    };
    const streamers: Streamer[] = [];
    /** Up to five sales that have cleared by the day, of up to $25; some are refunded already. */
    const sell = async (by: Streamer, day: Date) => {
      const until = Math.round((day.getTime() - MARCH.getTime()) / 86_400_000);
      for (let n = random(6); n > 0; n -= 1) {
        const paidDaysAgo = 31 + random(30) - until;
        const sold = await book.sale(by, paidDaysAgo, { cents: BigInt(1 + random(2500)) });
        if (random(4) === 0) await book.refund(sold, paidDaysAgo - random(30));
      }
    };
    for (let i = 0; i < 12; i += 1) {
      const by = await book.streamer(i % 4 === 3 ? streamers[random(streamers.length)] : undefined);
      streamers.push(by);
      await seedPayee(db.sql, keys, by.creatorId);
      if (by.inviter) await book.checked(by, 'passed');
    }
    const given: PayoutInstruction[] = [];
    let owed = 0;
    for (const month of ['03-01', '04-01', '05-03', '06-01', '07-01', '08-02']) {
      now = new Date(`2027-${month}T06:00:00Z`);
      for (const by of streamers) await sell(by, now);
      const made = await draftPayouts(app, now);
      if (!made) throw new Error('no draft');
      const { batchId } = made;
      const { digest, payouts } = await seen(batchId);
      expect(payouts.length).toBeGreaterThan(0);
      const cents = payouts.reduce((sum, payout) => sum + payout.amountCents, 0n);
      await approveBatch(app, queue, { batchId, digest, founderId, requestId: 'r', now });
      const file = new ManualBankFile(bankFileStore(app, keys, clock));
      await handOver(batchId, () => ({
        name: 'bank_file',
        submitBatch: (transfers, batch) => {
          given.push(...transfers);
          expect(transfers.reduce((sum, one) => sum + one.amountCents, 0n)).toBe(cents);
          return file.submitBatch(transfers, batch);
        },
        getStatus: () => Promise.resolve([]),
        cancel: () => Promise.resolve(),
      }));
      const amounts = (await take(batchId))?.content.match(/USD (\S+?),/g) ?? [];
      expect(amounts).toHaveLength(payouts.length);
      for (const amount of amounts) expect(amount).toMatch(/^USD (?!0\.00)\d+\.\d\d,$/);
      const paid = await markPayoutsPaid(app, context(), {
        ...{ batchId, payoutId: null, reference: `BANK-${month}` },
        seen: { transfers: payouts.length, cents },
      });
      expect(paid).toBe('marked');

      // Then about half of what each was just paid for is refunded, so some owe us more than they have.
      const sold = await db.sql<{ orderId: string }[]>`
        SELECT e.order_id AS "orderId" FROM payout_items i
        JOIN payouts p ON p.id = i.payout_id AND p.batch_id = ${batchId}
        JOIN ledger_entries e ON e.id = i.ledger_entry_id AND e.line = 'commission'
      `;
      const today = Math.round((MARCH.getTime() - now.getTime()) / 86_400_000);
      for (const sale of sold) if (random(2) === 0) await book.refund(sale, today);
      for (const { creatorId } of streamers) {
        if ((await balances(app, creatorId, now)).clearedCents < 0n) owed += 1;
      }
    }
    // Enough of it all to mean something.
    expect(given.length).toBeGreaterThan(20);
    expect(owed).toBeGreaterThan(5);
    for (const { amountCents } of given) expect(amountCents).toBeGreaterThan(0n);
    const [least] = await db.sql<
      { cents: string }[]
    >`SELECT min(amount_cents)::text AS cents FROM payouts`;
    expect(BigInt(least?.cents ?? '0')).toBeGreaterThan(0n);
    const twice = await db.sql`
      SELECT ledger_entry_id FROM payout_items WHERE released_at IS NULL
      GROUP BY 1 HAVING count(*) > 1
    `;
    expect(twice).toHaveLength(0);
  }, 60_000);

  // Done when: the export job alone decrypts bank details.
  it('nothing else in our code opens bank details', () => {
    const root = join(import.meta.dirname, '../../..');
    const opening: string[] = [];
    const look = (folder: string) => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) {
          if (!['node_modules', '.next', '.turbo', 'dist', '.git'].includes(entry.name)) look(path);
        } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
          if (/\bopenBankDetails\b/.test(readFileSync(path, 'utf8'))) opening.push(entry.name);
        }
      }
    };
    for (const folder of ['apps', 'packages', 'tools']) look(join(root, folder));
    // Where it is written, its package's list of exports, and the job.
    expect(opening.sort()).toEqual(['index.ts', 'payout-export.ts', 'payouts.ts']);
  });
});
