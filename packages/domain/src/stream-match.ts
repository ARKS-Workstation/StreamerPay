/**
 * Whether a stream is about one of our games (plan 10.1): its category is one of ours, its title has
 * the streamer's code or the name of a game, or they play one on their creator copy while it is on
 * (10.3). Nothing may be stored of any other stream (10.6), so what may just as well mean something
 * else does not count:
 *
 * - A code is the streamer's own channel name in capitals (P13), which a title may hold for its
 *   own sake. It counts where it is written as a code, next to the word for one: "code MAYA",
 *   "código de creador: MAYA", "MAYA kodu", or `code=MAYA` in a link.
 * - A game goes by the names the founders gave to look for (`games.stream_names`), not by its
 *   display title, which may still be a working one as common as "Horror game".
 */

export interface StreamGame {
  slug: string;
  /** Its category on Twitch; null until there is one. */
  twitchCategoryId: string | null;
  streamNames: readonly string[];
}

export type StreamSignal = 'category' | 'code' | 'name' | 'played';

/** One reason to count a stream as ours, and the game it points at; a code points at none. */
export interface StreamReason {
  by: StreamSignal;
  game: string | null;
}

export interface StreamMatch {
  /**
   * The slug of the game: by the category, else the one that was played longest, else the one the
   * title names first.
   */
  game: string | null;
  reasons: StreamReason[];
}

/** Compatibility forms and accents set aside, single spaces. */
const flat = (text: string): string =>
  text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(/\s+/g, ' ');

/** Text as it is compared: flat, and its case set aside as well. */
const fold = (text: string): string => flat(text).toLowerCase();

/** The word for "code", or the end of a compound with it ("promocode", "Rabattcode"). */
const CODE_WORDS = [
  ...['code', 'kod', 'kode', 'koden', 'koodi', 'codice', 'código', 'код', 'κωδικός', 'κωδικό'],
  ...['コード', '코드', '代码', '代碼', '折扣码', '優惠碼', '优惠码', 'كود', 'कोड', 'โค้ด'],
];

/** The same where the code comes first. English "MAYA code…" may as well be another game's name. */
const CODE_WORDS_AFTER = ['kodu', 'kodum', 'koden', 'koodi', 'コード', '코드'];

/** What kind of code it is, where a language says so after the word: "code promo", "kod rabatowy". */
const CODE_KINDS = [
  ...['promo', 'promotion', 'promotionnel', 'créateur', 'créatrice', 'partenaire', 'réduction'],
  ...['creator', 'streamer'],
  ...['promocional', 'creador', 'creadora', 'criador', 'criadora', 'descuento', 'desconto'],
  ...['creatore', 'creatrice', 'sconto', 'promozionale', 'twórcy', 'rabatowy', 'promocyjny'],
];

const any = (words: readonly string[]): string => `(?:${words.map(fold).join('|')})`;

/** A colon, or something that points at what comes next, in any colour of skin. */
const SIGN = String.raw`(?:[:=>→➡➜➤►▶👉👇]|[-=]>)[\u{fe0e}\u{fe0f}\u{1f3fb}-\u{1f3ff}]*`;
const QUOTES = String.raw`["'“”„«»‘’「『【(\[{#*]*`;

/** Between the word and the code: a space, a colon, an arrow. Not a "|", which starts afresh. */
const GAP = `(?: ?(?:${SIGN})? ?|-)${QUOTES}`;
/** The same after what kind of code it is, where a dash is as good as a colon. */
const KIND = `(?: d[eio])? ${any(CODE_KINDS)} ?(?:${SIGN}|[-–—])? ?${QUOTES}`;
/**
 * A dash with room around it, or an emoji. That may start afresh as well, as in "Learning to code -
 * Maya", so it takes a code in capitals, as we write ours: "code - MAYA".
 */
const LOOSE = String.raw` ?(?:[-–—]|(?:\p{Extended_Pictographic}[\u{fe0e}\u{fe0f}\u{200d}\u{1f3fb}-\u{1f3ff}]*){1,3}) ?`;

/** Whether a text gives one of these codes (`creator_codes.code`) as a code. */
export function givesCode(text: string, codes: readonly string[]): boolean {
  const written = fold(text);
  const asWritten = flat(text);
  return codes.some((code) => {
    const itself = `(?<![a-z0-9_])${code.toLowerCase()}(?![a-z0-9_])`;
    const before = `${any(CODE_WORDS)}(?:${GAP}|${KIND})${itself}`;
    const after = String.raw`${itself}["'”’»」』】)\]}*]*[ -]?${any(CODE_WORDS_AFTER)}`;
    if (new RegExp(`${before}|${after}`, 'u').test(written)) return true;
    const loose = new RegExp(`${any(CODE_WORDS)}${LOOSE}${QUOTES}(?<code>${itself})`, 'giu');
    return [...asWritten.matchAll(loose)].some(({ groups }) => groups?.code === code.toUpperCase());
  });
}

/** Letters and digits only: punctuation and emoji are where one word ends and the next begins. */
const words = (text: string): string =>
  fold(text)
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();

/** Whether a name has anything to look for in a title: two letters or digits, at the least. */
export const isStreamName = (name: string): boolean =>
  /[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(words(name));

/** Where a text names something; -1 when it does not. Both as `words` gives them. */
function indexOfName(text: string, name: string): number {
  if (name === '') return -1;
  // "szr" is not in "szrx". A script that puts no spaces between words has no such edges.
  const edge = (char: string | undefined, look: string) =>
    /[a-z0-9]/.test(char ?? '') ? `(?${look}[a-z0-9])` : '';
  return text.search(new RegExp(`${edge(name.at(0), '<!')}${name}${edge(name.at(-1), '!')}`, 'u'));
}

/** The games a text names, the first one first. */
export function gamesNamed(
  text: string,
  games: readonly Pick<StreamGame, 'slug' | 'streamNames'>[],
): string[] {
  const from = words(text);
  return games
    .map(({ slug, streamNames }) => {
      const found = streamNames.map((name) => indexOfName(from, words(name))).filter((i) => i >= 0);
      return { slug, at: found.length > 0 ? Math.min(...found) : -1 };
    })
    .filter(({ at }) => at >= 0)
    .sort((a, b) => a.at - b.at)
    .map(({ slug }) => slug);
}

/**
 * Why a stream counts as ours, given its streamer's codes, our games and those of them that were
 * `played` for long enough while it was on, the longest first; null when it does not.
 */
export function matchStream(
  stream: { title: string; categoryId: string | null },
  known: { codes: readonly string[]; games: readonly StreamGame[]; played?: readonly string[] },
): StreamMatch | null {
  const reasons: StreamReason[] = [];
  const category = stream.categoryId || null;
  const listed = known.games.find(({ twitchCategoryId: id }) => id !== null && id === category);
  if (listed) reasons.push({ by: 'category', game: listed.slug });
  const played = known.played ?? [];
  reasons.push(...played.map((game): StreamReason => ({ by: 'played', game })));
  if (givesCode(stream.title, known.codes)) reasons.push({ by: 'code', game: null });
  const named = gamesNamed(stream.title, known.games);
  reasons.push(...named.map((game): StreamReason => ({ by: 'name', game })));
  const game = listed?.slug ?? played[0] ?? named[0] ?? null;
  return reasons.length > 0 ? { game, reasons } : null;
}
