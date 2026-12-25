import { IBAN_NOT_ALWAYS } from '@sp/config';
import { z } from 'zod';

import {
  accountNumberIn,
  accountNumberOf,
  bicOf,
  ibanOf,
  isWholeIban,
  routingNumberOf,
  usAccountNumberOf,
} from './bank-fields';
import { PAYOUT_DETAILS_PATH } from './dashboard-paths';
import {
  hashAccountEnd,
  hashDetails,
  detailsMatch,
  open,
  seal,
  type BankAccount,
  type KeyedHash,
  type Keyring,
} from './keys';
import { messageLink } from './message-link';

/**
 * Paying streamers (plan 7): where their money goes, and what a way of paying them has to do. The
 * ledger knows of payouts, never of the way they are paid.
 */

/** Reads one field as it was typed, and refuses what cannot be one. */
const field = (read: (typed: string) => string | null, not: string) =>
  z.string().transform((typed, context) => {
    const value = read(typed);
    if (value !== null) return value;
    context.addIssue({ code: 'custom', message: not });
    return z.NEVER;
  });

/**
 * A payee's account, in the form their country uses (plan 7.4, design 7.3): an IBAN, a US routing
 * and account number, or else a SWIFT code and an account number. It takes what somebody typed, with
 * its spaces, and gives back the one form that is stored.
 */
export const bankDetailsSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('iban'), iban: field(ibanOf, 'not an IBAN') }),
  z.strictObject({
    kind: z.literal('us'),
    routingNumber: field(routingNumberOf, 'not a US routing number'),
    accountNumber: field(usAccountNumberOf, 'not a US account number'),
  }),
  z.strictObject({
    kind: z.literal('swift'),
    bic: field(bicOf, 'not a SWIFT code'),
    accountNumber: field(accountNumberOf, 'not an account number'),
  }),
]);

export type BankDetails = z.output<typeof bankDetailsSchema>;

/**
 * What somebody enters now, in the one form that a transfer to that country takes; null when it cannot
 * be an account there. Never asked of details that we have, which a new rule must not lock up.
 */
export function enteredAccount(details: BankDetails): BankDetails | null {
  if (details.kind === 'iban') return isWholeIban(details.iban) ? details : null;
  if (details.kind === 'us') return details;
  const accountNumber = accountNumberIn(details.bic.slice(4, 6), details.accountNumber);
  return accountNumber === null ? null : { ...details, accountNumber };
}

const numberOf = (details: BankDetails): string =>
  details.kind === 'iban' ? details.iban : details.accountNumber;

/**
 * What the keyed hash of an account is made from (`hashAccount`), so one account has one hash. An IBAN
 * that somebody gave as the account number behind a SWIFT code is that IBAN.
 */
export function bankAccountOf(details: BankDetails): BankAccount {
  const iban = ibanOf(numberOf(details));
  if (iban) return { iban };
  switch (details.kind) {
    case 'iban':
      return { iban: details.iban };
    case 'us':
      return { country: 'US', bankId: details.routingNumber, number: details.accountNumber };
    case 'swift':
      return {
        country: details.bic.slice(4, 6),
        // With or without its branch, it is the same bank.
        bankId: details.bic.slice(0, 8),
        number: details.accountNumber,
      };
  }
}

/** The country that the account is in; a US one names none. */
export const accountCountry = (details: BankDetails): string => {
  const account = bankAccountOf(details);
  return 'iban' in account ? account.iban.slice(0, 2) : account.country;
};

/** What stands behind the account number in some countries' IBANs, and tells no two accounts apart. */
const IBAN_TAILS: Readonly<Record<string, RegExp>> = {
  // Eight zeros behind an account number of 16 digits.
  HU: /0{8}$/,
  // Three digits that are always zero, and the currency; or the currency alone.
  MU: /\d{3}[A-Z]{3}$/,
  SC: /[A-Z]{3}$/,
  // What kind of account it is, and which of its owners this one is.
  BR: /[A-Z][A-Z0-9]$/,
  // The owner's national ID number, which nobody else needs to see either.
  IS: /\d{10}$/,
};

/**
 * The end of the account number: all that anybody is shown of it (design 7.3, `•••• 4821`), and never
 * more than half of a short one. In an IBAN it is the end of what tells accounts apart.
 */
export const accountEnding = (details: BankDetails): string => {
  const number = numberOf(details);
  const tail = details.kind === 'iban' ? IBAN_TAILS[number.slice(0, 2)] : undefined;
  const itself = tail ? number.replace(tail, '') : number;
  return itself.slice(-Math.min(4, Math.floor(itself.length / 2)));
};

/** Everything that somebody gave, in one text: two are the same only when every part of them is. */
const detailsText = (details: BankDetails): string =>
  JSON.stringify(Object.entries(details).sort(([a], [b]) => (a < b ? -1 : 1)));

/** By which we know later that somebody gives us exactly the details that we have. */
export const hashBankDetails = (keyring: Keyring, details: BankDetails): KeyedHash =>
  hashDetails(keyring, detailsText(details));
export const bankDetailsMatch = (
  keyring: Keyring,
  details: BankDetails,
  stored: KeyedHash,
): boolean => detailsMatch(keyring, detailsText(details), stored);

/**
 * By which one account is found that was given in two ways: with zeros in front or without, with the
 * branch number in front or not, or by another routing number of its bank. It knows the country and the
 * end of the number, which another account can have as well, so what it finds is for a person to look
 * at (plan 12.3), and it decides nothing. Digits that somebody adds at the end hide an account from it:
 * where a number has two such forms, `accountNumberIn` takes one of them alone. An IBAN is written in
 * one way, so it is like itself and no other, however many of a bank's accounts end alike; but not where
 * an account can be given without its IBAN as well.
 */
export function hashLikeAccounts(keyring: Keyring, details: BankDetails): KeyedHash {
  const account = bankAccountOf(details);
  const country = accountCountry(details);
  const number = 'iban' in account ? account.iban.slice(4) : account.number;
  return hashAccountEnd(
    keyring,
    'iban' in account && !IBAN_NOT_ALWAYS.has(country)
      ? account.iban
      : `${country}|${number.replace(/^0+/, '').slice(-6)}`,
  );
}

/** Whose details they are, and which version (`payout_profiles`): sealed ones open nowhere else. */
export interface PayoutProfileRef {
  creatorId: string;
  version: number;
}

const sealedAs = ({ creatorId, version }: PayoutProfileRef) =>
  `bank_details:${creatorId}:${version}`;
const endingSealedAs = ({ creatorId, version }: PayoutProfileRef) =>
  `account_ending:${creatorId}:${version}`;

/** Something of a payout profile as it is stored. */
interface Sealed {
  ciphertext: Buffer;
  keyVersion: number;
}

/** Bank details as `payout_profiles` keeps them. */
export const sealBankDetails = (keyring: Keyring, details: BankDetails, of: PayoutProfileRef) =>
  seal(keyring, JSON.stringify(details), sealedAs(of));

/** Opens them again. Only the job that sends a batch to the bank does (plan 7.2 step 3). */
export const openBankDetails = (
  keyring: Keyring,
  sealed: Sealed,
  of: PayoutProfileRef,
): BankDetails =>
  bankDetailsSchema.parse(JSON.parse(open(keyring, sealed, sealedAs(of)).toString('utf8')));

/**
 * The end of the account number, sealed by itself, so the dashboard can show whose account it is
 * without opening the rest.
 */
export const sealAccountEnding = (
  keyring: Keyring,
  details: BankDetails,
  of: PayoutProfileRef,
): Sealed => seal(keyring, accountEnding(details), endingSealedAs(of));

export const openAccountEnding = (keyring: Keyring, sealed: Sealed, of: PayoutProfileRef): string =>
  open(keyring, sealed, endingSealedAs(of)).toString('utf8');

/** The link in the email about new bank details (Creator Terms 16.6 (b)). */
export const payoutDetailsLink = messageLink('payout-details:v1', PAYOUT_DETAILS_PATH);

/** One transfer to make. Money only ever goes out: there is no instruction to take any (7.1). */
export interface PayoutInstruction {
  payoutId: string;
  /** US cents, above zero. */
  amountCents: bigint;
  /** The legal name of the payee, and the country of their account. */
  payeeName: string;
  country: string;
  bank: BankDetails;
}

/** The batch that instructions belong to. */
export interface PayoutBatchRef {
  id: string;
  /** The month it pays, as its first day: '2027-02-01'. */
  period: string;
}

/** A batch as the provider that took it knows it. */
export interface ProviderBatchRef {
  batchId: string;
  /** The provider's own name for it. For a bank file, a keyed hash of what is in it. */
  reference: string;
}

/** How one payout stands with its provider. */
export type PayoutStatus =
  | { payoutId: string; state: 'pending' }
  /** The money left our account; `reference` is the bank's. */
  | { payoutId: string; state: 'paid'; reference: string }
  | { payoutId: string; state: 'failed'; reason: string };

/**
 * A way of paying a batch (plan 7.5): a file for our bank now, a payout company once there are too
 * many transfers to look after by hand. Everything around it is the same for each of them.
 */
export interface PayoutProvider {
  /** Which one it is, as the batch remembers it. */
  readonly name: string;
  /**
   * Hands a batch over. A job that died in between hands the same batch over again, which must not
   * pay anybody twice.
   */
  submitBatch(
    payouts: readonly PayoutInstruction[],
    batch: PayoutBatchRef,
  ): Promise<ProviderBatchRef>;
  /** How each payout of a batch stands. */
  getStatus(ref: ProviderBatchRef): Promise<PayoutStatus[]>;
  /** Stops a batch that has not been paid. */
  cancel(ref: ProviderBatchRef): Promise<void>;
}

/** Dates as people write them, which are digits too: 2027-03-02, 02.03.2027, 3/2/27. */
const DATE = /\b(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./](?:\d{4}|\d{2}))\b/g;

/**
 * Whether a text holds what may be an account number: 8 digits or more in a row, however they are set
 * apart, or an IBAN. Banks quote the account when they send a transfer back, and what a founder writes
 * of it goes into the audit log, a notice and an email, none of which may hold one.
 */
export const mentionsAccount = (text: string): boolean => {
  const words = text.replace(DATE, ' ');
  return (
    /\d(?:[\s.-]?\d){7}/.test(words) ||
    words.split(/[\s,;()]+/).some((word) => ibanOf(word) !== null)
  );
};

/** "2027-02": how a batch is called, on our pages and on a payee's bank statement. */
export const batchName = (period: string): string => period.slice(0, 7);
