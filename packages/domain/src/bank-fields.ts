/**
 * The parts of a bank account (plan 7.4, design 7.3), checked as they are typed. It imports nothing,
 * so the form in the browser and the server that saves it go by the same rules.
 */

/** What somebody typed, without its spaces, dots and hyphens, in capitals. */
export const compactField = (typed: string): string => typed.replace(/[\s.-]/g, '').toUpperCase();

/**
 * An IBAN in electronic form, or null. ISO 13616's check digits find nearly every typing mistake. The
 * paper form may begin with the word "IBAN".
 */
export function ibanOf(typed: string): string | null {
  const iban = compactField(typed).replace(/^IBAN(?=[A-Z]{2}\d{2})/, '');
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return null;
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (letter) =>
    String(letter.charCodeAt(0) - 55),
  );
  let remainder = 0;
  for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  return remainder === 1 ? iban : null;
}

/** A US routing number: 3, 7, 1 times its digits come to a multiple of 10. */
export function routingNumberOf(typed: string): string | null {
  const number = compactField(typed);
  if (!/^\d{9}$/.test(number) || number === '000000000') return null;
  const sum = [...number].reduce(
    (total, digit, i) => total + Number(digit) * Number('371'.charAt(i % 3)),
    0,
  );
  return sum % 10 === 0 ? number : null;
}

const matching =
  (pattern: RegExp) =>
  (typed: string): string | null => {
    const value = compactField(typed);
    return pattern.test(value) ? value : null;
  };

export const usAccountNumberOf = matching(/^\d{4,17}$/);
/** A SWIFT code, ISO 9362: the bank, its country, its place, and perhaps a branch. */
export const bicOf = matching(/^[A-Z0-9]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/);
/** An account number where there is no IBAN: each country has its own form. */
export const accountNumberOf = matching(/^[A-Z0-9]{4,34}$/);

/** How an account is named: by an IBAN, as in the US, or by its bank's SWIFT code and a number. */
export const BANK_KINDS = ['iban', 'us', 'swift'] as const;
export type BankKind = (typeof BANK_KINDS)[number];

/** The most that the name of an account's owner can have, as the banks' own messages take it. */
export const PAYEE_NAME_MAX = 140;

/**
 * The legal name of an account's owner, on one line; null for nothing that could be a name. A semicolon
 * is in no name, and a spreadsheet of our bank's file could split there.
 */
export function payeeNameOf(typed: string): string | null {
  const name = typed.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > PAYEE_NAME_MAX) return null;
  return /\p{L}/u.test(name) && !/[;\p{C}]/u.test(name) ? name : null;
}
