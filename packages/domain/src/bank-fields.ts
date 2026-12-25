/**
 * The parts of a bank account (plan 7.4, design 7.3), checked as they are typed. It imports nothing,
 * so the form in the browser and the server that saves it go by the same rules.
 */

/** Signs that take no room, such as those that come along with copied text: nobody sees them. */
const unseen = /\p{Cf}/gu;

const isDigit = (code: number): boolean => /\p{Nd}/u.test(String.fromCodePoint(code));

/** The digits of every script as 0 to 9: each script has its ten in a row, from zero on. */
const latinDigits = (text: string): string =>
  text.replace(/\p{Nd}/gu, (digit) => {
    const code = digit.codePointAt(0) ?? 0;
    let value = 0;
    while (value < 9 && isDigit(code - value - 1)) value += 1;
    return String(value);
  });

/**
 * What somebody typed, without its spaces, dots, colons and dashes, in capitals. Letters and digits as
 * a keyboard for Japanese or Arabic writes them are those letters and digits.
 */
export const compactField = (typed: string): string =>
  latinDigits(typed.normalize('NFKC'))
    .replace(unseen, '')
    .replace(/[\s.:\p{Pd}\u2212]/gu, '')
    .toUpperCase();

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

/** How long an IBAN is, by the country in it: each has one length, in the registry of ISO 13616. */
const IBAN_LENGTHS: Readonly<Record<number, string>> = {
  15: 'NO',
  16: 'BE',
  18: 'DK FI FK FO GL NL SD',
  19: 'MK SI',
  20: 'AT BA EE KZ LT LU MN XK',
  21: 'CH HR LI LV',
  22: 'BG BH CR DE GB GE IE ME RS VA',
  23: 'AE GI IL IQ OM SO TL',
  24: 'AD CZ ES MD PK RO SA SE SK TN VG',
  25: 'LY PT ST',
  26: 'IS TR',
  27: 'BI DJ FR GR IT MC MR SM',
  28: 'AL AZ BY CY DO GT HN HU LB NI PL SV',
  29: 'BR EG PS QA UA',
  30: 'JO KW MU YE',
  31: 'MT SC',
  32: 'LC',
  33: 'RU',
};
const ibanLength = new Map(
  Object.entries(IBAN_LENGTHS).flatMap(([length, countries]) =>
    countries.split(' ').map((country) => [country, Number(length)] as const),
  ),
);

/**
 * Whether an IBAN has as many characters as its country gives one. The check digits miss a digit that
 * was left out or doubled about once in 70 times. Asked when somebody enters one, and not of one that
 * we have already, so a list that changes never locks anybody's details up.
 */
export const isWholeIban = (iban: string): boolean => {
  const length = ibanLength.get(iban.slice(0, 2));
  return length === undefined || iban.length === length;
};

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

/** A Mexican CLABE: 18 digits, of which the last checks the others. */
const isClabe = (number: string): boolean => {
  if (!/^\d{18}$/.test(number)) return false;
  const sum = [...number.slice(0, 17)].reduce(
    (total, digit, i) => total + ((Number(digit) * Number('371'.charAt(i % 3))) % 10),
    0,
  );
  return (10 - (sum % 10)) % 10 === Number(number.at(-1));
};

/**
 * An account number in the one form that transfers to its country take, or null when it is not in it.
 * Mexico has the CLABE, beside the plain number that is in the middle of it. In New Zealand the suffix
 * is written with two digits or with three. Asked when somebody enters one, as `isWholeIban` is.
 */
export function accountNumberIn(country: string, number: string): string | null {
  if (country === 'MX') return isClabe(number) ? number : null;
  if (country === 'NZ' && /^\d{15}$/.test(number)) {
    return `${number.slice(0, 13)}0${number.slice(13)}`;
  }
  return number;
}

/** How an account is named: by an IBAN, as in the US, or by its bank's SWIFT code and a number. */
export const BANK_KINDS = ['iban', 'us', 'swift'] as const;
export type BankKind = (typeof BANK_KINDS)[number];

/** The most that the name of an account's owner can have, as the banks' own messages take it. */
export const PAYEE_NAME_MAX = 140;

/**
 * The legal name of an account's owner, on one line; null for nothing that could be a name. Signs that
 * nobody sees are left out: names in Persian or Sinhala are often typed with some, and they could hide a
 * name from the sanctions check. A semicolon is in no name, and a spreadsheet of our bank's file could
 * split there.
 */
export function payeeNameOf(typed: string): string | null {
  const name = typed.normalize('NFC').replace(unseen, '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > PAYEE_NAME_MAX) return null;
  return /\p{L}/u.test(name) && !/[;\p{C}]/u.test(name) ? name : null;
}
