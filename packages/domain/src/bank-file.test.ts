import { describe, expect, it } from 'vitest';

import {
  BANK_FILE_FORMATS,
  csvFormat,
  ManualBankFile,
  type BankFile,
  type BankFileFormat,
  type BankFileStore,
} from './bank-file';
import { parseCsv } from './csv';
import type { PayoutInstruction, PayoutStatus } from './payouts';

const batch = { id: '01890a5d-0000-7000-8000-000000000001', period: '2027-02-01' };
const anna: PayoutInstruction = {
  payoutId: '01890a5d-0000-7000-8000-00000000000a',
  amountCents: 2_500n,
  payeeName: 'Anna Lindqvist',
  country: 'SE',
  bank: { kind: 'iban', iban: 'SE4550000000058398257466' },
};
const bo: PayoutInstruction = {
  payoutId: '01890a5d-0000-7000-8000-00000000000b',
  amountCents: 1_234_567_805n,
  payeeName: 'O’Brien, "Bo" Jr.',
  country: 'US',
  bank: { kind: 'us', routingNumber: '021000021', accountNumber: '000123456789' },
};
const zoe: PayoutInstruction = {
  payoutId: '01890a5d-0000-7000-8000-00000000000c',
  amountCents: 5_009n,
  payeeName: '=HYPERLINK("https://example.com","Zoë")',
  country: 'AE',
  bank: { kind: 'swift', bic: 'EBILAEAD', accountNumber: '1012345678901' },
};
const payouts = [anna, bo, zoe];

/** A store that remembers what it was asked to do. */
class MemoryStore implements BankFileStore {
  readonly files = new Map<string, BankFile>();
  marks: PayoutStatus[] = [];
  keep = async (batchId: string, file: BankFile) => {
    this.files.set(batchId, file);
    return `kept ${file.content.length}`;
  };
  drop = async (batchId: string) => void this.files.delete(batchId);
  statuses = async () => this.marks;
}

describe('the bank file (plan 7.2 step 3, 7.5)', () => {
  it('writes each transfer in a line a founder can work from', () => {
    // These bytes are what a batch's stored hash is of. A change to them is a new format, with a
    // name of its own: `BANK_FILE_FORMATS` keeps the old one.
    expect(csvFormat.name).toBe('csv-1');
    expect(csvFormat.write(payouts, batch)).toBe(
      [
        '\uFEFFPayout,Payee,Country,Account,Amount,Reference',
        '01890a5d-0000-7000-8000-00000000000a,Anna Lindqvist,SE,IBAN SE4550000000058398257466,USD 25.00,StreamerPay 2027-02',
        '01890a5d-0000-7000-8000-00000000000b,"O’Brien, ""Bo"" Jr.",US,"ABA 021000021, account 000123456789",USD 12345678.05,StreamerPay 2027-02',
        '01890a5d-0000-7000-8000-00000000000c,"\'=HYPERLINK(""https://example.com"",""Zoë"")",AE,"SWIFT EBILAEAD, account 1012345678901",USD 50.09,StreamerPay 2027-02',
        '',
      ].join('\r\n'),
    );
    expect(BANK_FILE_FORMATS.get('csv-1')).toBe(csvFormat);
  });

  it('gives a spreadsheet nothing to run, to round or to take for a date', () => {
    const names = ['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', '\r=1', 'Åsa\r\n=1', ' =1', ';=1'];
    const rows = parseCsv(
      csvFormat.write(
        names.map((payeeName, i) => ({ ...bo, payoutId: `payout ${i}`, payeeName })),
        batch,
      ),
    ).slice(1);
    expect(rows).toHaveLength(names.length);
    for (const { fields } of rows) {
      expect(fields).toHaveLength(6);
      for (const field of fields) {
        expect(field).not.toMatch(/^\s*[=+\-@]/);
        expect(Number.isNaN(Number(field)) || field === '', field).toBe(true);
      }
    }
  });

  it('gives a name no way into the columns beside it, wherever a sheet splits', () => {
    const forged = 'Bo Berg;SE;IBAN SE3550000000054910000003;USD 9999.00;StreamerPay 2027-02';
    for (const payeeName of [
      ...[
        forged,
        forged.replaceAll(';', '\t'),
        'Bo\nx,Eve,SE',
        'Bo\u2028Eve',
        'Bo;=LEN(A2)*1000;x',
      ],
    ]) {
      const file = csvFormat.write([{ ...anna, payeeName }], batch);
      expect(file.match(/;|\t|\u2028/g), payeeName).toBeNull();
      expect(file.split(/\r\n|\r|\n/)).toHaveLength(3);
      const [, row] = parseCsv(file);
      expect(row?.fields[3]).toBe('IBAN SE4550000000058398257466');
      expect(row?.fields[4]).toBe('USD 25.00');
      expect(row?.fields[1]).toMatch(/^Bo /);
    }
  });

  it('refuses a payout of nothing, or of less', () => {
    for (const amountCents of [0n, -1n]) {
      expect(() => csvFormat.write([{ ...anna, amountCents }], batch)).toThrow(RangeError);
    }
  });

  it('hands a founder the file, and knows it by what its store calls it', async () => {
    const store = new MemoryStore();
    const bank = new ManualBankFile(store);
    const ref = await bank.submitBatch(payouts, batch);

    const content = csvFormat.write(payouts, batch);
    expect(store.files.get(batch.id)).toEqual({
      ...{ content, format: 'csv-1', transfers: payouts.length },
    });
    expect(ref).toEqual({ batchId: batch.id, reference: `kept ${content.length}` });

    // The same batch handed over again is the same file, not another one.
    expect(await bank.submitBatch(payouts, batch)).toEqual(ref);
    expect(store.files.size).toBe(1);

    store.marks = [
      { payoutId: anna.payoutId, state: 'paid', reference: 'B-1' },
      { payoutId: bo.payoutId, state: 'pending' },
    ];
    expect(await bank.getStatus(ref)).toEqual(store.marks);

    await bank.cancel(ref);
    expect(store.files.size).toBe(0);
  });

  it('writes whichever format our bank asks for', async () => {
    const lines: BankFileFormat = {
      name: 'lines-1',
      extension: 'txt',
      contentType: 'text/plain',
      write: (rows) => rows.map((row) => `${row.payoutId} ${row.amountCents}`).join('\n'),
    };
    const store = new MemoryStore();
    await new ManualBankFile(store, lines).submitBatch(payouts, batch);
    expect(store.files.get(batch.id)).toMatchObject({
      format: 'lines-1',
      content: expect.stringMatching(/^01890a5d-0000-7000-8000-00000000000a 2500\n/) as string,
    });
  });
});
