import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { hashAccount, KeyError, parseKeyring } from './keys';
import {
  accountEnding,
  bankAccountOf,
  bankDetailsSchema,
  batchName,
  mentionsAccount,
  openBankDetails,
  sealBankDetails,
  type BankDetails,
} from './payouts';

const ring = (name: string) =>
  parseKeyring(`1:${randomBytes(32).toString('base64')}`, { min: 32, max: 32 }, name);
const read = (value: unknown) => bankDetailsSchema.safeParse(value);

const IBAN: BankDetails = { kind: 'iban', iban: 'DE89370400440532013000' };
const US: BankDetails = { kind: 'us', routingNumber: '021000021', accountNumber: '000123456789' };
const SWIFT: BankDetails = { kind: 'swift', bic: 'DEUTDEFF500', accountNumber: 'AB12345678' };

describe('bank details (plan 7.4)', () => {
  it('takes them as people write them and keeps one form', () => {
    expect(read({ kind: 'iban', iban: 'de89 3704 0044 0532 0130 00' }).data).toEqual(IBAN);
    expect(
      read({ kind: 'us', routingNumber: '0210-0002-1', accountNumber: '0001 2345 6789' }).data,
    ).toEqual(US);
    expect(
      read({ kind: 'swift', bic: 'deut de ff 500', accountNumber: 'ab-12.345-678' }).data,
    ).toEqual(SWIFT);
  });

  it('refuses numbers whose check digits are wrong, and what is no account at all', () => {
    for (const wrong of [
      { kind: 'iban', iban: 'DE89370400440532013001' },
      { kind: 'iban', iban: '' },
      { kind: 'us', routingNumber: '021000022', accountNumber: '123456789' },
      { kind: 'us', routingNumber: '000000000', accountNumber: '123456789' },
      { kind: 'us', routingNumber: '021000021', accountNumber: '123' },
      { kind: 'us', routingNumber: '021000021', accountNumber: '12345678901234567890' },
      { kind: 'swift', bic: 'DEUTDE', accountNumber: '12345678' },
      { kind: 'swift', bic: 'DEUTDEFF50', accountNumber: '12345678' },
      { kind: 'swift', bic: 'DEUTDEFF', accountNumber: '=1+1' },
      { kind: 'swift', bic: 'DEUTDEFF' },
      { kind: 'paypal', email: 'a@example.com' },
      { ...IBAN, note: 'and something else' },
      null,
    ]) {
      expect(read(wrong).success, JSON.stringify(wrong)).toBe(false);
    }
  });

  it('gives one account one hash, however it was written, and shows only its end', () => {
    const hashes = ring('ACCOUNT_HASH_KEYS');
    const hash = (details: BankDetails) => hashAccount(hashes, bankAccountOf(details)).hash;
    expect(hash(IBAN)).toBe(
      hash(bankDetailsSchema.parse({ kind: 'iban', iban: 'DE89 3704 0044 0532 0130 00' })),
    );
    // The branch of a bank is not part of whose account it is.
    expect(hash(SWIFT)).toBe(hash({ ...SWIFT, bic: 'DEUTDEFF' }));
    expect(new Set([IBAN, US, SWIFT].map(hash)).size).toBe(3);
    expect(hash(US)).not.toBe(hash({ ...US, routingNumber: '011000015' }));

    // An IBAN is that account too when somebody gives it with their bank's SWIFT code.
    expect(hash({ kind: 'swift', bic: 'COBADEFF', accountNumber: 'DE89370400440532013000' })).toBe(
      hash(IBAN),
    );
    expect([IBAN, US, SWIFT].map(accountEnding)).toEqual(['3000', '6789', '5678']);
  });

  it('finds an account number in what somebody writes, and leaves dates and amounts alone', () => {
    for (const text of [
      'Beneficiary account SE4550000000058398257466 closed.',
      'SE45 5000 0000 0583 9825 7466',
      'Rejected: NL91ABNA0417164300, unknown',
      'account 5839-8257466',
      'number 1234 5678 is wrong',
      'returned on 2027-03-02, acct 0001.2345.6789',
      'KZ86125KZT5004100100',
    ]) {
      expect(mentionsAccount(text), text).toBe(true);
    }
    for (const text of [
      'Returned by the bank on 2027-03-02.',
      'Returned on 02.03.2027: account closed.',
      'Sent 3/2/27, back 5/2/27',
      'Beneficiary bank refused it, reason AC04',
      'Name does not match. Fee USD 1234.50',
      'Our case 1234567',
      '',
    ]) {
      expect(mentionsAccount(text), text).toBe(false);
    }
  });

  it('seals them for one version of one streamer’s details', () => {
    const sealing = ring('SEALING_KEYS');
    const of = { creatorId: '01890a5d-ac96-774b-bcce-b302099a8057', version: 2 };
    for (const details of [IBAN, US, SWIFT]) {
      const sealed = sealBankDetails(sealing, details, of);
      const { ciphertext } = sealed;
      expect(ciphertext.toString('utf8')).not.toContain(accountEnding(details));
      expect(openBankDetails(sealing, sealed, of)).toEqual(details);
      // Moved to another row of the table, they do not open.
      for (const elsewhere of [
        { ...of, version: 3 },
        { ...of, creatorId: '01890a5d-ac96-774b-bcce-b302099a8058' },
      ]) {
        expect(() => openBankDetails(sealing, sealed, elsewhere)).toThrow(KeyError);
      }
    }
  });
});

it('calls a batch by its month', () => {
  expect(batchName('2027-02-01')).toBe('2027-02');
});
