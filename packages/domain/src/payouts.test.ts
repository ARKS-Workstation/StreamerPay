import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { hashAccount, KeyError, parseKeyring } from './keys';
import {
  accountEnding,
  bankAccountOf,
  bankDetailsMatch,
  bankDetailsSchema,
  batchName,
  enteredAccount,
  hashBankDetails,
  hashLikeAccounts,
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
    // Never more than half of a short one.
    const short = (accountNumber: string): BankDetails => ({ ...SWIFT, accountNumber });
    expect(
      ['1234', '12345', '1234567', '12345678'].map((one) => accountEnding(short(one))),
    ).toEqual(['34', '45', '567', '5678']);
  });

  it('shows the end of an IBAN that tells accounts apart, and never the owner’s ID number', () => {
    const ending = (iban: string) => accountEnding({ kind: 'iban', iban });
    expect(ending('HU42117730161111101800000000')).toBe('1018');
    expect(ending('HU42117730161111101800000001')).toBe('0001');
    expect(ending('MU17BOMM0101101030300200000MUR')).toBe('0200');
    expect(ending('SC18SSCB11010000000000001497USD')).toBe('1497');
    expect(ending('BR1800360305000010009795493C1')).toBe('5493');
    expect(ending('IS140159260076545510730339')).toBe('7654');
  });

  it('takes a number in the one form that transfers to its country take, as it is entered', () => {
    const at = (bic: string, accountNumber: string) =>
      enteredAccount({ kind: 'swift', bic, accountNumber });
    // Mexico: the CLABE, and not the plain number in it.
    expect(at('BNMXMXMM', '002010077777777771')).not.toBeNull();
    expect(at('BNMXMXMM', '002010077777777772')).toBeNull();
    expect(at('BNMXMXMM', '07777777777')).toBeNull();
    // New Zealand: the suffix with three digits, however it was typed.
    expect(at('ANZBNZ22', '123456018893900')).toEqual(at('ANZBNZ22', '1234560188939000'));
    expect(at('HDFCINBB', '50100012345678')).toMatchObject({ accountNumber: '50100012345678' });
    expect(enteredAccount(US)).toEqual(US);
    expect(enteredAccount(IBAN)).toEqual(IBAN);
    // Its check digits are right, and it is one digit too short.
    expect(enteredAccount({ kind: 'iban', iban: 'SE4550000000058398257466' })).not.toBeNull();
  });

  it('knows the very same details again, down to the branch of the bank', () => {
    const hashes = ring('ACCOUNT_HASH_KEYS');
    const stored = hashBankDetails(hashes, SWIFT);
    expect(bankDetailsMatch(hashes, { ...SWIFT }, stored)).toBe(true);
    // Whatever order the parts came in.
    const turned: BankDetails = { accountNumber: 'AB12345678', bic: 'DEUTDEFF500', kind: 'swift' };
    expect(bankDetailsMatch(hashes, turned, stored)).toBe(true);
    // The same account, and still something to put right.
    expect(bankDetailsMatch(hashes, { ...SWIFT, bic: 'DEUTDEFF501' }, stored)).toBe(false);
    expect(bankDetailsMatch(hashes, { ...SWIFT, bic: 'DEUTDEFF' }, stored)).toBe(false);
    expect(bankDetailsMatch(ring('ACCOUNT_HASH_KEYS'), SWIFT, stored)).toBe(false);
  });

  it('finds an account that was given in two ways, for a person to look at', () => {
    const hashes = ring('ACCOUNT_HASH_KEYS');
    const like = (details: BankDetails) => hashLikeAccounts(hashes, details).hash;
    // Without the zeros in front, and by another routing number of the bank.
    expect(like(US)).toBe(like({ ...US, accountNumber: '123456789' }));
    expect(like(US)).toBe(like({ ...US, routingNumber: '011000015' }));
    // With the number of the branch in front, or without it.
    const mumbai = { kind: 'swift', bic: 'HDFCINBB', accountNumber: '50100012345678' } as const;
    expect(like(mumbai)).toBe(like({ ...mumbai, bic: 'HDFCINBBXXX', accountNumber: '12345678' }));
    // An IBAN is written in one way, so two of them are never alike, although many can end alike.
    const ibans = [
      ...['HU42117730161111101800000000', 'HU58117170025902831600000000'],
      ...['MU17BOMM0101101030300200000MUR', 'MU49MCBL0901000001879025000MUR'],
    ].map((iban): BankDetails => ({ kind: 'iban', iban }));
    expect(new Set([IBAN, ...ibans].map(like)).size).toBe(5);
    // The same end in another country is another account.
    expect(like(mumbai)).not.toBe(like({ ...mumbai, bic: 'HDFCSGSG' }));
    expect(like(mumbai)).not.toBe(like({ ...mumbai, accountNumber: '50100012345679' }));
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
