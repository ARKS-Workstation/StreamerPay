/**
 * Whether a payee may be paid under sanctions law (plan 7.4; Creator Terms 16.5). A match by software
 * alone never keeps somebody's money: many people share a name, so a founder looks at each one.
 */

export type Screening =
  | { result: 'clear' }
  /** Somebody on a list has this name, or one very like it. */
  | { result: 'match'; listed: string }
  /** There is nothing to check it against, so a founder has to. */
  | { result: 'by_hand' };

/** A way of checking payees. The bank may ask for another than a list of names (O8). */
export interface PayeeScreener {
  check(payee: { name: string; country: string }): Promise<Screening>;
}

/** The words of a name, without accents, case, order or punctuation. */
const wordsOf = (name: string): Set<string> =>
  new Set(
    name
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean),
  );

const holds = (all: ReadonlySet<string>, some: ReadonlySet<string>): boolean =>
  [...some].every((word) => all.has(word));

/**
 * Checks a name against a list of them. Two names match when every word of the shorter one is in the
 * other: "John Doe" and "DOE, John Michael" do. One word alone matches only a name of that one word.
 */
export function listScreener(names: readonly string[]): PayeeScreener {
  const listed = names
    .map((name) => ({ name, words: wordsOf(name) }))
    .filter(({ words }) => words.size > 0);
  return {
    check: async ({ name }) => {
      if (listed.length === 0) return { result: 'by_hand' };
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
