import { helpPages, helpPath, helpValues, plainLines, type HelpName, type HelpPage } from './help';
import type { Block } from './legal-document';

/**
 * The search field of the help pages (design 7.3). It looks through the sections, since each of
 * them answers one question, and runs on the server, so it works without a script. A page's words
 * are its title, the words that people look for it by (`> [SEARCH]` in its file) and its text.
 */
export interface HelpFind {
  page: HelpName;
  pageTitle: string;
  title: string;
  href: string;
  /** The sentence of it that fits best. */
  excerpt: string;
}

/** What the field takes, how many answers it gives, and how much of each it shows. */
export const HELP_SEARCH = { maxLength: 100, finds: 8, excerpt: 180 } as const;

/** Words that every question has, and that say nothing about what it asks. */
const COMMON = new Set(
  (
    'a about after all also am an and any are as at be been being but by can cant cannot could did ' +
    'do does doesnt dont for from get getting got had has have help hi hello how i id if im in into ' +
    'is isnt it its ive just like me my need no not of on one or our please so some that the their ' +
    'them then there they this to too up us want was we what whats when where which who why will ' +
    'with would you your youre'
  ).split(' '),
);

/** The words in a piece of text, without accents, apostrophes and capitals: "Can’t" is "cant". */
export const wordsOf = (text: string): string[] =>
  text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\p{M}'’]/gu, '')
    .match(/[a-z0-9]+/g) ?? [];

/**
 * Whether two words are forms of one: "crash" and "crashes", "activate" and "activation". Short
 * words have to be there whole, so "play" is not in "place".
 */
export function sameWord(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short === long) return true;
  let shared = 0;
  while (shared < short.length && short[shared] === long[shared]) shared += 1;
  if (short.length <= 3) return shared === short.length && long === `${short}s`;
  if (short.length <= 5) return shared === short.length && long.length - short.length <= 4;
  return shared >= short.length - (short.length <= 7 ? 1 : 2);
}

/** How much a word is worth where it stands. */
const WORTH = { title: 8, search: 6, page: 4, text: 2 } as const;
/** Another form of the word is worth a part of that: "chargeback" is not quite "charge". */
const OTHER_FORM = 0.7;
/** What each word is worth of a phrase that people look for a section by, like "too many devices". */
const IN_PHRASE = 6;

interface Entry {
  find: Omit<HelpFind, 'excerpt'>;
  sentences: string[];
  words: Record<keyof typeof WORTH, string[]>;
  /** The words of each phrase in its search words. */
  phrases: string[][];
}

/** A section's sentences. One that leads to a list ("if both of these are true:") goes with it. */
function sentencesOf(blocks: readonly Block[], values: ReadonlyMap<string, string>): string[] {
  const sentences: string[] = [];
  for (const block of blocks) {
    const lines = plainLines(block, values);
    const lead = sentences.at(-1);
    if (block.kind === 'list' && lead?.endsWith(':')) {
      sentences[sentences.length - 1] = [lead, ...lines].join(' ');
    } else {
      sentences.push(...lines.flatMap((line) => line.split(/(?<=[.?!])\s+/)));
    }
  }
  return sentences;
}

function entriesOf(pages: readonly HelpPage[]): Entry[] {
  const values = helpValues();
  return pages.flatMap((page) =>
    page.sections.map((section) => {
      const sentences = sentencesOf(section.blocks, values);
      return {
        find: {
          page: page.name,
          pageTitle: page.title,
          title: section.title,
          href: helpPath(page.name, section.id),
        },
        sentences,
        words: {
          title: wordsOf(section.title),
          search: wordsOf(section.search ?? ''),
          page: wordsOf(`${page.title} ${page.summary}`),
          text: sentences.flatMap(wordsOf),
        },
        phrases: (section.search ?? '').split(',').map(wordsOf),
      };
    }),
  );
}

/** What one word finds in a section: its worth where it stands best, and a little for more. */
function worthOf(word: string, { words }: Entry): number {
  const places = Object.keys(WORTH) as (keyof typeof WORTH)[];
  const found = places
    .map((place) => {
      if (words[place].includes(word)) return WORTH[place];
      return words[place].some((other) => sameWord(word, other)) ? WORTH[place] * OTHER_FORM : 0;
    })
    .filter((worth) => worth > 0);
  return found.length > 0 ? Math.max(...found) + (found.length - 1) / 2 : 0;
}

/** How many words the longest of a section's phrases has that stands in the question. */
function longestPhrase(asked: readonly string[], { phrases }: Entry): number {
  const said = phrases.filter((phrase) =>
    asked.some((_, at) =>
      phrase.every((word, next) => {
        const other = asked[at + next];
        return other !== undefined && sameWord(word, other);
      }),
    ),
  );
  return Math.max(0, ...said.filter((p) => p.length > 1).map((p) => p.length));
}

/** A word says more the fewer sections have it, down to this many: a chance find is no answer. */
const RARE = 3;

/**
 * The sections that answer `query` best, the best first. A section with all of its words comes
 * before one with some of them, and one that is far behind the best is left out.
 */
export function searchHelp(query: string, pages: readonly HelpPage[] = helpPages()): HelpFind[] {
  const asked = wordsOf(query.slice(0, HELP_SEARCH.maxLength));
  const words = [...new Set(asked)].filter((word) => !COMMON.has(word));
  if (words.length === 0) return [];
  const entries = entriesOf(pages);
  const weights = words.map((word) => {
    const having = entries.filter((entry) => worthOf(word, entry) > 0).length;
    return having === 0 ? 0 : Math.log(1 + entries.length / Math.max(having, RARE));
  });
  const scored = entries.map((entry) => {
    const worth = words.map((word, at) => worthOf(word, entry) * (weights[at] ?? 0));
    const found = worth.filter((value) => value > 0).length;
    const total = worth.reduce((sum, value) => sum + value, 0);
    const phrase = longestPhrase(asked, entry) * IN_PHRASE;
    return { entry, score: total * (found / words.length) + (found > 0 ? phrase : 0) };
  });
  const best = Math.max(...scored.map(({ score }) => score));
  if (best === 0) return [];
  return scored
    .filter(({ score }) => score >= best * 0.4)
    .sort((a, b) => b.score - a.score)
    .slice(0, HELP_SEARCH.finds)
    .map(({ entry }) => ({ ...entry.find, excerpt: excerptOf(entry, words) }));
}

/** The sentence with the most of the words in it; the first one when none has any. */
function excerptOf({ sentences }: Entry, words: readonly string[]): string {
  const hits = sentences.map((sentence) => {
    const own = wordsOf(sentence);
    return words.filter((word) => own.some((other) => sameWord(word, other))).length;
  });
  const best = sentences[Math.max(0, hits.indexOf(Math.max(...hits)))] ?? '';
  if (best.length <= HELP_SEARCH.excerpt) return best;
  return `${best.slice(0, best.lastIndexOf(' ', HELP_SEARCH.excerpt)).replace(/[\s,;:.]+$/, '')}…`;
}
