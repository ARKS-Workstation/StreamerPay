import { z } from 'zod';

import { canonicalIban, KeyError, open, seal, type BankAccount, type Keyring } from './keys';

/**
 * Paying streamers (plan 7): where their money goes, and what a way of paying them has to do. The
 * ledger knows of payouts, never of the way they are paid.
 */

const compact = (value: string) => value.replace(/[\s.-]/g, '').toUpperCase();

/** The check digit of a US routing number: 3, 7, 1 times its digits come to a multiple of 10. */
const isRoutingNumber = (value: string): boolean =>
  /^\d{9}$/.test(value) &&
  value !== '000000000' &&
  [...value].reduce((sum, digit, i) => sum + Number(digit) * Number('371'.charAt(i % 3)), 0) %
    10 ===
    0;

const iban = z.string().transform((value, context) => {
  try {
    return canonicalIban(value);
  } catch (error) {
    if (!(error instanceof KeyError)) throw error;
    context.addIssue({ code: 'custom', message: 'not an IBAN' });
    return z.NEVER;
  }
});
const text = (pattern: RegExp, message: string) =>
  z.string().transform(compact).pipe(z.string().regex(pattern, message));

/**
 * A payee's account, in the form their country uses (plan 7.4, design 7.3): an IBAN, a US routing
 * and account number, or else a SWIFT code and an account number. It takes what somebody typed, with
 * its spaces, and gives back the one form that is stored.
 */
export const bankDetailsSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('iban'), iban }),
  z.strictObject({
    kind: z.literal('us'),
    routingNumber: z.string().transform(compact).refine(isRoutingNumber, 'not a US routing number'),
    accountNumber: text(/^\d{4,17}$/, 'not a US account number'),
  }),
  z.strictObject({
    kind: z.literal('swift'),
    // ISO 9362: the bank, its country, its place, and perhaps a branch.
    bic: text(/^[A-Z0-9]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/, 'not a SWIFT code'),
    accountNumber: text(/^[A-Z0-9]{4,34}$/, 'not an account number'),
  }),
]);

export type BankDetails = z.output<typeof bankDetailsSchema>;

const numberOf = (details: BankDetails): string =>
  details.kind === 'iban' ? details.iban : details.accountNumber;

/** An IBAN in its one form, or null for anything else. */
const asIban = (value: string): string | null => {
  try {
    return canonicalIban(value);
  } catch (error) {
    if (error instanceof KeyError) return null;
    throw error;
  }
};

/**
 * What the keyed hash of an account is made from (`hashAccount`), so one account has one hash. An IBAN
 * that somebody gave as the account number behind a SWIFT code is that IBAN.
 */
export function bankAccountOf(details: BankDetails): BankAccount {
  const iban = asIban(numberOf(details));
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

/** The end of the account number: all that anybody is shown of it (design 7.3, `•••• 4821`). */
export const accountEnding = (details: BankDetails): string => numberOf(details).slice(-4);

/** Whose details they are, and which version (`payout_profiles`): sealed ones open nowhere else. */
export interface PayoutProfileRef {
  creatorId: string;
  version: number;
}

const sealedAs = ({ creatorId, version }: PayoutProfileRef) =>
  `bank_details:${creatorId}:${version}`;

/** Bank details as `payout_profiles` keeps them. */
export const sealBankDetails = (keyring: Keyring, details: BankDetails, of: PayoutProfileRef) =>
  seal(keyring, JSON.stringify(details), sealedAs(of));

/** Opens them again. Only the job that sends a batch to the bank does (plan 7.2 step 3). */
export const openBankDetails = (
  keyring: Keyring,
  sealed: { ciphertext: Buffer; keyVersion: number },
  of: PayoutProfileRef,
): BankDetails =>
  bankDetailsSchema.parse(JSON.parse(open(keyring, sealed, sealedAs(of)).toString('utf8')));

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
    words.split(/[\s,;()]+/).some((word) => asIban(word) !== null)
  );
};

/** "2027-02": how a batch is called, on our pages and on a payee's bank statement. */
export const batchName = (period: string): string => period.slice(0, 7);
