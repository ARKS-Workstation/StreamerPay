/**
 * Whether a payee may be paid under sanctions law (plan 7.4; Creator Terms 16.5). A match by software
 * alone never keeps somebody's money: many people share a name, so a founder looks at each one.
 */

export type Screening =
  | { result: 'clear' }
  /** Somebody on a list has this name, or one very like it. */
  | { result: 'match'; listed: string }
  /** There is nothing that it can be checked against, so a founder has to. */
  | { result: 'by_hand' };

/** A way of checking payees. The bank may ask for another than a list of names (O8). */
export interface PayeeScreener {
  check(payee: { name: string; country: string }): Promise<Screening>;
}

/** The words of a name, without accents, case, order, punctuation or signs that nobody sees. */
const wordsOf = (name: string): Set<string> =>
  new Set(
    name
      .normalize('NFKD')
      .replace(/[\p{M}\p{C}]/gu, '')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean),
  );

/** One letter more, less or other, or two that changed places: how two ways to write a name differ. */
function almost(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 5 || long.length - short.length > 1) return false;
  let from = 0;
  while (from < short.length && short[from] === long[from]) from += 1;
  let left = short.length;
  let end = long.length;
  while (left > from && short[left - 1] === long[end - 1]) [left, end] = [left - 1, end - 1];
  if (left - from <= 1 && end - from <= 1) return true;
  return (
    left - from === 2 &&
    end - from === 2 &&
    short[from] === long[from + 1] &&
    short[from + 1] === long[from]
  );
}

const holds = (all: ReadonlySet<string>, some: ReadonlySet<string>): boolean =>
  [...some].every((word) => all.has(word) || [...all].some((other) => almost(word, other)));

/** Whether a name has letters of another alphabet than the lists are written in. */
const inOtherLetters = (name: string): boolean =>
  /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(name);

/**
 * Checks a name against a list of them. Two names match when every word of the shorter one is in the
 * other, give or take a letter: "John Doe" and "DOE, John Michael" do. One word alone matches only a
 * name of that one word. The lists are in Latin letters, so a name in others is for a founder to check.
 */
export function listScreener(names: readonly string[]): PayeeScreener {
  const listed = names
    .map((name) => ({ name, words: wordsOf(name) }))
    .filter(({ words }) => words.size > 0);
  return {
    check: async ({ name }) => {
      if (listed.length === 0 || inOtherLetters(name)) return { result: 'by_hand' };
      const words = wordsOf(name);
      const match = listed.find((entry) => {
        const [fewer, more] =
          words.size < entry.words.size ? [words, entry.words] : [entry.words, words];
        return holds(more, fewer) && (fewer.size > 1 || more.size === 1);
      });
      return match ? { result: 'match', listed: match.name } : { result: 'clear' };
    },
  };
}
