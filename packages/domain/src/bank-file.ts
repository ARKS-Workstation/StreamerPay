import {
  batchName,
  type BankDetails,
  type PayoutBatchRef,
  type PayoutInstruction,
  type PayoutProvider,
  type PayoutStatus,
  type ProviderBatchRef,
} from './payouts';

/**
 * Paying by a file (plan 7.2, 7.5): the worker writes one for the batch, a founder takes it to the
 * bank, and says afterwards what the bank paid.
 */

export interface BankFileFormat {
  /**
   * Its name and version, kept with each batch it wrote. Once a batch was written in it, a format
   * never changes: a new one gets a new name, so that the same file can be made again.
   */
  readonly name: string;
  readonly extension: string;
  readonly contentType: string;
  /** The same payouts of the same batch always give the same file, whenever it is written. */
  write(payouts: readonly PayoutInstruction[], batch: PayoutBatchRef): string;
}

export interface BankFile {
  content: string;
  format: string;
  /** How many transfers are in it. */
  transfers: number;
}

/** "USD 1234.50". */
const usd = (cents: bigint): string => {
  if (cents <= 0n) throw new RangeError('a payout is more than nothing');
  return `USD ${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
};

const accountText = (bank: BankDetails): string => {
  switch (bank.kind) {
    case 'iban':
      return `IBAN ${bank.iban}`;
    case 'us':
      return `ABA ${bank.routingNumber}, account ${bank.accountNumber}`;
    case 'swift':
      return `SWIFT ${bank.bic}, account ${bank.accountNumber}`;
  }
};

/**
 * One value for a spreadsheet. A payee types their own name. A sheet can split at semicolons and tabs as
 * well as at commas, whatever is in quotes for it, so a name could put an account and an amount of its
 * own under the headings: none of those is part of a name, nor is a line break. And a sheet runs what
 * begins like a formula, so such a value begins with an apostrophe instead.
 */
const cell = (value: string): string => {
  const line = value.replace(/[;\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  const safe = /^[=+\-@]/.test(line) ? `'${line}` : line;
  return /[",]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

/**
 * A plain list of transfers for a founder to enter at the bank, until we know the format in which
 * our bank takes them (O8). Every value is text to a spreadsheet, whatever its country: one that
 * read an account number as a number would drop its zeros and round it, and 12.05 is a date to some.
 */
export const csvFormat: BankFileFormat = {
  name: 'csv-1',
  extension: 'csv',
  contentType: 'text/csv; charset=utf-8',
  write: (payouts, batch) =>
    // The mark tells a spreadsheet that names are in UTF-8.
    `\uFEFF${[
      ['Payout', 'Payee', 'Country', 'Account', 'Amount', 'Reference'],
      ...payouts.map((payout) => [
        payout.payoutId,
        payout.payeeName,
        payout.country,
        accountText(payout.bank),
        usd(payout.amountCents),
        `StreamerPay ${batchName(batch.period)}`,
      ]),
    ]
      .map((row) => `${row.map(cell).join(',')}\r\n`)
      .join('')}`,
};

/** Every format that a batch may have been written in, by its name. */
export const BANK_FILE_FORMATS: ReadonlyMap<string, BankFileFormat> = new Map([
  [csvFormat.name, csvFormat],
]);

/** Where a file waits for a founder, and what the founders have said of its transfers. */
export interface BankFileStore {
  /** Keeps a file for whoever takes it to the bank, and says what the batch knows it by. */
  keep(batchId: string, file: BankFile): Promise<string>;
  drop(batchId: string): Promise<void>;
  statuses(batchId: string): Promise<PayoutStatus[]>;
}

/** Our own bank, by hand: a founder brings it the file and marks each transfer (plan 7.5, v1). */
export class ManualBankFile implements PayoutProvider {
  readonly name = 'bank_file';

  constructor(
    private readonly store: BankFileStore,
    private readonly format: BankFileFormat = csvFormat,
  ) {}

  async submitBatch(
    payouts: readonly PayoutInstruction[],
    batch: PayoutBatchRef,
  ): Promise<ProviderBatchRef> {
    const content = this.format.write(payouts, batch);
    const file = { content, format: this.format.name, transfers: payouts.length };
    return { batchId: batch.id, reference: await this.store.keep(batch.id, file) };
  }

  getStatus({ batchId }: ProviderBatchRef): Promise<PayoutStatus[]> {
    return this.store.statuses(batchId);
  }

  cancel({ batchId }: ProviderBatchRef): Promise<void> {
    return this.store.drop(batchId);
  }
}
