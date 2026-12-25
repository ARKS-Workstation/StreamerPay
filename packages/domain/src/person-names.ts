import { plainLetters } from './codes';

/** The words of a name as they are compared: without accents, case, order and signs. */
const wordsOf = (name: string): string[] =>
  plainLetters(name)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .sort();

/**
 * Whether two names may be one person's, such as the name on a card and the name on a bank account
 * (plan 12.3, 13): the same words, in any order, "LIND, MÄYA" and "Maya Lind". A single word is
 * nobody's whole name and matches nothing.
 */
export function samePersonName(a: string, b: string): boolean {
  const [one, other] = [wordsOf(a), wordsOf(b)];
  return one.length > 1 && one.length === other.length && one.every((word, i) => word === other[i]);
}
