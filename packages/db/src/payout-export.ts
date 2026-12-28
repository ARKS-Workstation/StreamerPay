import { NO_PAYOUT_COUNTRIES } from '@sp/config';
import {
  accountCountry,
  BANK_FILE_FORMATS,
  bankFileMatches,
  type BankFileStore,
  batchName,
  hashBankFile,
  type Keyring,
  ManualBankFile,
  open,
  openBankDetails,
  type PayoutInstruction,
  type PayoutProvider,
  type PayoutStatus,
  seal,
} from '@sp/domain';
import type postgres from 'postgres';

import { withAudit, writeAudit } from './audit';
import type { TransactionalQueue } from './messages';
import {
  askForExport,
  detailsFailed,
  fileToMake,
  fileToTake,
  lockBatch,
  paysTakenBack,
  sameMoment,
  standingHolds,
  type PayoutBatchStatus,
} from './payout-batches';

/**
 * Handing an approved batch over to whoever pays it (plan 7.2 step 3, 7.5): our own bank for now, by a
 * file that a founder takes there. `exportPayoutBatch` is the only code that opens bank details.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** `ManualBankFile`: our own bank, which gets a batch when a founder takes its file there. */
const BANK_FILE = 'bank_file';

/** How long a bank file waits for the founder who asked for it. */
const FILE_MS = 60 * 60 * 1000;

const sealedAs = (batchId: string) => `bank_file:${batchId}`;

/** Why a batch was not handed over, in words for the founders: it takes one of them to go on. */
export class PayoutExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayoutExportError';
  }
}

/** Nobody waits for the batch any more: another run of the job was faster. */
class NobodyWaits extends Error {}

/** The keys that seal a bank file while it waits, and that it is known by afterwards. */
export interface BankFileKeys {
  sealing: Keyring;
  accounts: Keyring;
}

const referenceOf = ({ hash, keyVersion }: { hash: string; keyVersion: number }) =>
  `${keyVersion}:${hash}`;

/** What a batch knows its file by: the name it has already if this is the same file, or a new one. */
function fileReference(accounts: Keyring, content: string, before: string | null): string {
  const [version, hash = ''] = before?.split(':') ?? [];
  return before !== null &&
    bankFileMatches(accounts, content, { hash, keyVersion: Number(version) })
    ? before
    : referenceOf(hashBankFile(accounts, content));
}

/**
 * Where a bank file waits: sealed, until a founder downloads it (`takeBankFile`), and an hour at most.
 * After that only its keyed hash is left, on the batch. How its transfers went, the founders say.
 *
 * A file is kept only while somebody waits for it (`export_asked_at`). A job that runs again after it
 * was done makes none: a second file that nobody asked for could be taken to the bank as well.
 */
export const bankFileStore = (
  sql: postgres.Sql,
  { sealing, accounts }: BankFileKeys,
  clock: () => Date = () => new Date(),
): BankFileStore => ({
  async keep(batchId, { content, format, transfers }) {
    const { ciphertext, keyVersion } = seal(sealing, content, sealedAs(batchId));
    const madeAt = clock();
    const until = new Date(madeAt.getTime() + FILE_MS);
    return sql.begin(async (tx) => {
      const batch = await lockBatch(tx, batchId);
      if (!batch?.exportAskedAt) throw new NobodyWaits('nobody waits for this file');
      const [had] = await tx<{ reference: string | null }[]>`
        SELECT provider_reference AS reference FROM payout_batches WHERE id = ${batchId}
      `;
      const reference = fileReference(accounts, content, had?.reference ?? null);
      await tx`
        INSERT INTO payout_files (batch_id, format, reference, transfers, file_encrypted, key_version,
          made_at, expires_at)
        VALUES (${batchId}, ${format}, ${reference}, ${transfers}, ${ciphertext}, ${keyVersion},
          ${madeAt}, ${until})
        ON CONFLICT (batch_id) DO UPDATE SET format = EXCLUDED.format, reference = EXCLUDED.reference,
          transfers = EXCLUDED.transfers, file_encrypted = EXCLUDED.file_encrypted,
          key_version = EXCLUDED.key_version, made_at = EXCLUDED.made_at, expires_at = EXCLUDED.expires_at
      `;
      return reference;
    });
  },
  async drop(batchId) {
    await sql`DELETE FROM payout_files WHERE batch_id = ${batchId}`;
  },
  async statuses(batchId) {
    const rows = await sql<
      { payoutId: string; status: string; reference: string; reason: string }[]
    >`
      SELECT id AS "payoutId", status, coalesce(bank_reference, '') AS reference,
        coalesce(failure_reason, '') AS reason
      FROM payouts WHERE batch_id = ${batchId} ORDER BY id
    `;
    return rows.map(({ payoutId, status, reference, reason }): PayoutStatus => {
      if (status === 'paid') return { payoutId, state: 'paid', reference };
      if (status === 'failed') return { payoutId, state: 'failed', reason };
      return { payoutId, state: 'pending' };
    });
  },
});

/** Finds who pays a batch, given the format of its bank file if it had one already. */
export type FindPayoutProvider = (fileFormat: string | null) => PayoutProvider;

/** Our own bank, for every batch. A file that is made again is written as it was the first time. */
export const byBankFile =
  (store: BankFileStore): FindPayoutProvider =>
  (fileFormat) => {
    if (fileFormat === null) return new ManualBankFile(store);
    const format = BANK_FILE_FORMATS.get(fileFormat);
    if (!format) throw new PayoutExportError(`Nobody can write ${fileFormat} files any more.`);
    return new ManualBankFile(store, format);
  };

interface SealedInstruction extends Omit<PayoutInstruction, 'amountCents' | 'bank'> {
  cents: string;
  handle: string;
  creatorId: string;
  version: number;
  ciphertext: Buffer;
  keyVersion: number;
}

/** The transfers of a batch, always in the same order, with the bank details opened. */
async function instructions(
  sql: postgres.Sql,
  sealing: Keyring,
  batchId: string,
  status: 'included' | 'exported',
): Promise<PayoutInstruction[]> {
  const rows = await sql<SealedInstruction[]>`
    SELECT p.id AS "payoutId", p.amount_cents::text AS cents, d.payout_name AS "payeeName", d.country,
      c.handle, d.creator_id AS "creatorId", d.version, d.bank_details_encrypted AS ciphertext,
      d.key_version AS "keyVersion"
    FROM payouts p JOIN payout_profiles d ON d.id = p.payout_profile_id
    JOIN creators c ON c.id = p.creator_id
    WHERE p.batch_id = ${batchId} AND p.status = ${status}
    ORDER BY p.id
  `;
  const [unread, livesThere, banksThere]: [string[], string[], string[]] = [[], [], []];
  const transfers = rows.flatMap(({ cents, handle, ciphertext, keyVersion, ...row }) => {
    const { payoutId, payeeName, country, creatorId, version } = row;
    try {
      const bank = openBankDetails(sealing, { ciphertext, keyVersion }, { creatorId, version });
      // The list can have grown since they were saved, and only here is it known where an account is.
      if (NO_PAYOUT_COUNTRIES.has(country)) livesThere.push(handle);
      else if (NO_PAYOUT_COUNTRIES.has(accountCountry(bank))) banksThere.push(handle);
      return [{ payoutId, amountCents: BigInt(cents), payeeName, country, bank }];
    } catch {
      // What was wrong could quote what was in there.
      unread.push(handle);
      return [];
    }
  });
  if (unread.length > 0) {
    throw new PayoutExportError(`The bank details of ${named(unread)} can’t be opened.`);
  }
  if (livesThere.length > 0) {
    throw new PayoutExportError(
      `We may not send money to the country of ${named(livesThere)}. Take them out of the batch.`,
    );
  }
  if (banksThere.length > 0) {
    throw new PayoutExportError(
      `We may not send money to the bank of ${named(banksThere)}, because of its country. Take them out of the batch, and have them give another account.`,
    );
  }
  return transfers;
}

const named = (handles: readonly string[]): string =>
  `${handles.slice(0, 5).join(', ')}${handles.length > 5 ? ` and ${handles.length - 5} more` : ''}`;

/** Whose payouts in a batch are on hold by now, in whole or for one of their sales. */
async function onHold(sql: Sql, batchId: string): Promise<string[]> {
  const rows = await sql<{ handle: string }[]>`
    SELECT c.handle FROM payouts p JOIN creators c ON c.id = p.creator_id
    WHERE p.batch_id = ${batchId} AND p.status IN ('included', 'exported')
      AND EXISTS (${standingHolds(sql)})
    ORDER BY c.handle
  `;
  return rows.map(({ handle }) => handle);
}

/** Who in a batch would be paid to details that did not work since it was approved (`detailsFailed`). */
async function withFailedDetails(sql: Sql, batchId: string): Promise<string[]> {
  const rows = await sql<{ handle: string }[]>`
    SELECT c.handle FROM payouts p JOIN creators c ON c.id = p.creator_id
    WHERE p.batch_id = ${batchId} AND ${detailsFailed(sql)} ORDER BY c.handle
  `;
  return rows.map(({ handle }) => handle);
}

/**
 * Whom a batch would pay for sales that a founder took back since it was approved (`paysTakenBack`), and
 * whether their transfer has left in a file before. Null for nobody.
 */
async function withTakenBack(
  sql: Sql,
  batchId: string,
): Promise<{ takenBack: string[]; left: boolean } | null> {
  const rows = await sql<{ handle: string; left: boolean }[]>`
    SELECT c.handle, p.left_at IS NOT NULL AS left FROM payouts p JOIN creators c ON c.id = p.creator_id
    WHERE p.batch_id = ${batchId} AND ${paysTakenBack(sql)} ORDER BY c.handle
  `;
  if (rows.length === 0) return null;
  return { takenBack: rows.map(({ handle }) => handle), left: rows.some(({ left }) => left) };
}

export interface PayoutExportDeps {
  sql: postgres.Sql;
  sealing: Keyring;
  provider: FindPayoutProvider;
  clock: () => Date;
}

/**
 * Hands an approved batch over, and with that its payouts are on their way: they stay 'In payout' until
 * the bank paid them or not. For a batch that was handed over before, it makes the bank file again,
 * with whoever is still to be paid, as long as the bank has made none of the transfers (`fileToMake`).
 * It does either only while a founder waits for it (`export_asked_at`), and leaves any other batch alone.
 *
 * Nobody goes to the bank whose money is on hold by now (Creator Terms 15.9, 27.9): the batch says who, and
 * a founder takes them out of it or ends the hold. Nor does anybody some of whose sales a founder has taken
 * back since (27.13), or whose bank details did not work since, as when their payout of the month before
 * came back (7.3).
 *
 * It opens bank details, hands them to the provider and keeps nothing of them. When it fails, the
 * batch says why (`export_error`): for good with a `PayoutExportError`, or until the next try.
 */
export async function exportPayoutBatch(
  { sql, sealing, provider: find, clock }: PayoutExportDeps,
  batchId: string,
): Promise<'exported' | 'again' | 'nothing to do'> {
  const [batch] = await sql<
    {
      period: string;
      status: PayoutBatchStatus;
      provider: string | null;
      fileFormat: string | null;
    }[]
  >`
    SELECT b.period::text, b.status, b.provider, b.file_format AS "fileFormat"
    FROM payout_batches b
    WHERE b.id = ${batchId} AND b.export_asked_at IS NOT NULL AND ${fileToMake(sql)}
  `;
  if (!batch) return 'nothing to do';
  const again = batch.status === 'exported';
  try {
    const provider = find(batch.fileFormat);
    if (again && provider.name !== batch.provider) {
      throw new PayoutExportError(
        `This batch went out by ${batch.provider}, not ${provider.name}.`,
      );
    }
    // First, since there is one way out of it: whoever has a hold as well is out of the batch with it.
    const found = await withTakenBack(sql, batchId);
    if (found) {
      throw new PayoutExportError(
        `A founder took back sales of ${named(found.takenBack)} that this batch still pays. ${
          found.left
            ? 'Mark their transfer as failed, since it was not sent: a later batch pays what is left.'
            : 'Take them out of the batch: a later one pays what is left.'
        }`,
      );
    }
    const held = await onHold(sql, batchId);
    if (held.length > 0) {
      throw new PayoutExportError(
        `The money of ${named(held)} is on hold by now. Take them out of the batch, or end the hold and try again.`,
      );
    }
    const failed = await withFailedDetails(sql, batchId);
    if (failed.length > 0) {
      throw new PayoutExportError(
        `The bank details of ${named(failed)} didn’t work before. Take them out of the batch: a later one pays them, once they have saved others.`,
      );
    }
    const transfers = await instructions(sql, sealing, batchId, again ? 'exported' : 'included');
    if (transfers.length === 0) return 'nothing to do';
    const { reference } = await provider.submitBatch(transfers, {
      id: batchId,
      period: batch.period,
    });
    const handed = { batchId, transfers, provider: provider.name, reference };
    if (!(await handedOver(sql, handed, clock()))) return 'nothing to do';
    return again ? 'again' : 'exported';
  } catch (error) {
    if (error instanceof NobodyWaits) return 'nothing to do';
    const why =
      error instanceof PayoutExportError ? error.message : 'Something went wrong on our side.';
    await sql`
      UPDATE payout_batches SET export_error = ${why}
      WHERE id = ${batchId} AND status IN ('approved', 'exported')
    `.catch(() => undefined);
    throw error;
  }
}

/** Puts down that a provider has the batch. False when another run of the job has done so already. */
async function handedOver(
  sql: postgres.Sql,
  given: {
    batchId: string;
    transfers: readonly PayoutInstruction[];
    provider: string;
    reference: string;
  },
  now: Date,
): Promise<boolean> {
  const { batchId, transfers, provider, reference } = given;
  // Our own bank gets nothing yet: that is when a founder takes the file along (`takeBankFile`).
  const leftAt = provider === BANK_FILE ? null : now;
  return sql.begin(async (tx) => {
    const batch = await lockBatch(tx, batchId);
    if (!batch?.exportAskedAt) return false;
    const first = batch.status === 'approved';
    const open = first
      ? await tx<{ id: string }[]>`
          UPDATE payouts SET status = 'exported', exported_at = ${now}, left_at = ${leftAt}
          WHERE batch_id = ${batchId} AND status = 'included' RETURNING id
        `
      : await tx<{ id: string }[]>`
          SELECT id FROM payouts WHERE batch_id = ${batchId} AND status = 'exported'
        `;
    // A founder can take somebody out of it until this moment (`markPayoutFailed`).
    const sent = new Set(transfers.map(({ payoutId }) => payoutId));
    if (open.length !== sent.size || open.some(({ id }) => !sent.has(id))) {
      throw new Error('the batch changed while it was handed over');
    }
    if (first) {
      await tx`
        UPDATE payout_batches SET status = 'exported', exported_at = ${now}, provider = ${provider},
          provider_reference = ${reference}, export_asked_at = NULL, export_error = NULL,
          file_format = (SELECT format FROM payout_files WHERE batch_id = ${batchId})
        WHERE id = ${batchId}
      `;
    } else {
      await tx`
        UPDATE payout_batches
        SET provider_reference = ${reference}, export_asked_at = NULL, export_error = NULL
        WHERE id = ${batchId}
      `;
    }
    const total = transfers.reduce((sum, { amountCents }) => sum + amountCents, 0n);
    await writeAudit(
      tx,
      {
        actor: 'system:payout-export',
        action: 'payout_batch.export',
        entity: `payout_batch:${batchId}`,
        before: null,
        after: { provider, reference, payouts: transfers.length, cents: total.toString() },
      },
      now,
    );
    return true;
  });
}

/**
 * Has a batch handed over once more: one that could not be, or one whose file a founder needs again
 * because it is lost, or because somebody was taken out of the batch since (`fileToMake`). `seen` is when
 * the batch's file was last taken along, as far as the founder knows: another one who did so meanwhile
 * may have been to the bank with it, and then a second file pays everybody twice.
 */
export function exportAgain(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  input: {
    batchId: string;
    founderId: string;
    seen: { fileTakenAt: Date | null };
    requestId: string;
    now: Date;
  },
): Promise<'queued' | 'changed' | 'closed' | 'not_open'> {
  const { batchId, founderId, seen, requestId, now } = input;
  return withAudit(
    sql,
    {
      actor: `founder:${founderId}`,
      action: 'payout_batch.export_again',
      entity: `payout_batch:${batchId}`,
      now,
    },
    async (tx) => {
      const nothing = { before: null, after: null, unchanged: true } as const;
      const batch = await lockBatch(tx, batchId);
      if (!batch || batch.status === 'draft') return { ...nothing, result: 'changed' };
      if (batch.status === 'closed') return { ...nothing, result: 'closed' };
      const [open] = await tx`
        SELECT 1 FROM payout_batches b WHERE b.id = ${batchId} AND ${fileToMake(tx)}
      `;
      if (!open) return { ...nothing, result: 'not_open' };
      if (!sameMoment(batch.fileTakenAt, seen.fileTakenAt))
        return { ...nothing, result: 'changed' };
      await askForExport(tx, queue, { batchId, requestId, now });
      const lastTaken = batch.fileTakenAt?.toISOString() ?? null;
      return { before: null, after: { status: batch.status, lastTaken }, result: 'queued' };
    },
  );
}

/** A bank file as a founder downloads it. */
export interface TakenBankFile {
  name: string;
  contentType: string;
  content: string;
}

/**
 * Gives a founder the bank file of a batch, once: it is deleted with that, and the batch remembers who
 * has it, and each payout that its transfer has left. `none` when no file waits (`exportAgain` makes
 * another), `changed` when another founder took one along that this one does not know of (`seen`), and
 * the names of whoever is on hold by now, whose sales a founder took back since (`paysTakenBack`), or whose
 * bank details did not work since (`detailsFailed`): the bank must not pay them.
 */
export async function takeBankFile(
  sql: postgres.Sql,
  sealing: Keyring,
  input: { batchId: string; founderId: string; seen: { fileTakenAt: Date | null }; now: Date },
): Promise<
  | TakenBankFile
  | 'none'
  | 'changed'
  | { onHold: string[] }
  | { takenBack: string[]; left: boolean }
  | { failedDetails: string[] }
> {
  const { batchId, founderId, seen, now } = input;
  return sql.begin(async (tx) => {
    // So that nobody is marked paid or failed while their transfer leaves in the file.
    const batch = await lockBatch(tx, batchId);
    if (!batch) return 'none';
    if (!sameMoment(batch.fileTakenAt, seen.fileTakenAt)) return 'changed';
    const found = await withTakenBack(tx, batchId);
    if (found) return found;
    const held = await onHold(tx, batchId);
    if (held.length > 0) return { onHold: held };
    const failed = await withFailedDetails(tx, batchId);
    if (failed.length > 0) return { failedDetails: failed };
    const [file] = await tx<
      {
        ciphertext: Buffer;
        keyVersion: number;
        format: string;
        period: string;
        reference: string;
        transfers: number;
      }[]
    >`
      DELETE FROM payout_files f USING payout_batches b
      WHERE b.id = ${batchId} AND ${fileToTake(tx, now)}
      RETURNING f.file_encrypted AS ciphertext, f.key_version AS "keyVersion", f.format,
        b.period::text, f.reference, f.transfers
    `;
    if (!file) return 'none';
    const format = BANK_FILE_FORMATS.get(file.format);
    if (!format) throw new Error(`no bank file format ${file.format}`);
    const content = open(sealing, file, sealedAs(batchId)).toString('utf8');
    await tx`
      UPDATE payout_batches SET file_taken_at = ${now}, file_taken_by = ${founderId}
      WHERE id = ${batchId}
    `;
    await tx`
      UPDATE payouts SET left_at = ${now} WHERE batch_id = ${batchId} AND status = 'exported'
    `;
    await writeAudit(
      tx,
      {
        actor: `founder:${founderId}`,
        action: 'payout_batch.download',
        entity: `payout_batch:${batchId}`,
        before: null,
        after: { reference: file.reference, transfers: file.transfers },
      },
      now,
    );
    return {
      name: `streamerpay-payouts-${batchName(file.period)}.${format.extension}`,
      contentType: format.contentType,
      content,
    };
  });
}

/** Deletes the bank files that nobody came for within the hour. */
export async function dropOldBankFiles(sql: postgres.Sql, now: Date): Promise<number> {
  const { count } = await sql`DELETE FROM payout_files WHERE expires_at <= ${now}`;
  return count;
}
