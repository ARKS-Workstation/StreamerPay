import {
  HATE_NUMBERS,
  OUR_NAME,
  PROFANE_ANYWHERE,
  PROFANE_EDGES,
  PROFANE_START,
  PROFANE_WORDS,
  RESERVED_WORDS,
  STAFF_WORDS,
} from './code-words';

/**
 * Creator codes (plan 9.1 P13, T8): one per streamer, their channel name in capitals, letters,
 * digits and underscore, 3 to 20 characters; never expiring. When the name is taken (another
 * platform's channel holds it, or an old code does), a digit or the platform letter is added. A
 * profane or reserved name gets a neutral code instead (the platform letter and five digits).
 */

/** The database's CHECK on `creator_codes.code` (migration 0001), word for word. */
export const CODE_PATTERN = /^[A-Z0-9_]{3,20}$/;

export const CODE_MIN = 3;
export const CODE_MAX = 20;

/** The platforms a channel is on (`channels.platform`). */
export type CodePlatform = 'twitch' | 'youtube';

/** The letter added for a channel's platform when its name is taken. */
export const PLATFORM_LETTER: Record<CodePlatform, string> = { twitch: 'T', youtube: 'Y' };

/** Latin letters with no decomposition, written as their usual Latin spelling. */
const TRANSLITERATION: Record<string, string> = {
  ø: 'o',
  Ø: 'O',
  æ: 'ae',
  Æ: 'AE',
  ł: 'l',
  Ł: 'L',
  đ: 'd',
  Đ: 'D',
  ð: 'd',
  Ð: 'D',
  þ: 'th',
  Þ: 'TH',
  œ: 'oe',
  Œ: 'OE',
  ß: 'ss',
  ı: 'i',
};

/**
 * A channel name as a code: accents dropped (ø, æ, ł and the like spelled out), capitals, anything but letters and digits made an
 * underscore (a YouTube handle's dots and dashes), underscores not doubled or at the ends, cut
 * to 20. Empty when nothing of the name is left. Too short a name is kept as it is: `codeBase`
 * lengthens it.
 */
export function codeFromName(name: string): string {
  return name
    .replace(/^@/, '')
    .replace(/[øØæÆłŁđĐðÐþÞœŒßı]/g, (letter) => TRANSLITERATION[letter] ?? letter)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, CODE_MAX)
    .replace(/_+$/g, '');
}

/** Digits that stand in for letters: `SH1T`, `N166ER`, `ADM1N`. `1` reads as I and as L. */
const LOOKALIKE: Record<string, readonly string[]> = {
  '0': ['O'],
  '1': ['I', 'L'],
  '3': ['E'],
  '4': ['A'],
  '5': ['S'],
  '6': ['G'],
  '7': ['T'],
  '8': ['B'],
  '9': ['G'],
};

/**
 * A part's spellings for the profanity lists: as written, and with the digits that sit between
 * letters read as letters (`SH1T` is SHIT, `JOSH17` stays JOSH17: a number after a name is a
 * number). `1` gives one spelling as I and one as L.
 */
function spellings(part: string): string[] {
  const read = (one: 'I' | 'L') =>
    part.replace(/(?<=[A-Z])[0-9]+(?=[A-Z])/g, (digits) =>
      [...digits].map((d) => (d === '1' ? one : (LOOKALIKE[d]?.[0] ?? d))).join(''),
    );
  return [...new Set([part, read('I'), read('L')])];
}

/** A word's own letters, every digit read as a letter: for our name and the staff words. */
const allLetters = (text: string) => text.replace(/[0-9]/g, (d) => LOOKALIKE[d]?.[0] ?? d);

/** Letters written twice or more as once: FUUCK is FUCK. */
const once = (text: string) => text.replace(/([A-Z])\1+/g, '$1');

/** Whole phrases from the anywhere list, also read across underscores: KILL_YOURSELF. */
const PHRASES = PROFANE_ANYWHERE.filter((word) => word.length >= 8);

function partIsProfane(part: string): boolean {
  for (const spelling of spellings(part)) {
    const letters = spelling.replace(/[0-9]+$/, '');
    if (PROFANE_ANYWHERE.some((word) => spelling.includes(word) || once(spelling).includes(word))) {
      return true;
    }
    if (PROFANE_EDGES.some((word) => letters.startsWith(word) || letters.endsWith(word)))
      return true;
    if (PROFANE_START.some((word) => spelling.startsWith(word))) return true;
    if (PROFANE_WORDS.some((word) => [word, `${word}S`, `${word}ES`].includes(letters))) {
      return true;
    }
  }
  return false;
}

/**
 * Why a code may not be issued, or null when it may (P13's lists):
 * - reserved: our name anywhere, in any spelling (STR3AMERPAY, STREAMERS_PAY); a reserved word
 *   as the code or a whole part of it, with digits after it or read from digits (ADMIN_TEAM,
 *   SUPPORT247, ADM1N, AD_MIN); a staff word at the start or end (TWITCHSUPPORT, SUPPORTTEAM).
 * - profane: each part between underscores is read as written and with in-word digits as
 *   letters; a long word anywhere in it, an edge word at its start or end, a short word as the
 *   whole part (with a plural S); phrases and letters spelled apart (D_I_C_K) across underscores;
 *   hate numbers.
 */
export function codeRefusal(code: string): 'reserved' | 'profane' | null {
  const plain = code.toUpperCase();
  const parts = plain.split('_').filter(Boolean);
  const joined = parts.join('');
  const lettersOf = (text: string) => allLetters(text.replace(/[0-9]+$/, ''));

  if (OUR_NAME.some((word) => allLetters(joined).includes(word))) return 'reserved';
  if ([joined, ...parts].some((part) => RESERVED_WORDS.includes(lettersOf(part)))) {
    return 'reserved';
  }
  const staffJoined = lettersOf(joined);
  if (STAFF_WORDS.some((word) => staffJoined.startsWith(word) || staffJoined.endsWith(word))) {
    return 'reserved';
  }

  if ([plain, ...parts].some((part) => HATE_NUMBERS.includes(part))) return 'profane';
  if (joined.includes('1488')) return 'profane';
  if (parts.some(partIsProfane)) return 'profane';
  if (PHRASES.some((phrase) => spellings(joined).some((s) => s.includes(phrase)))) return 'profane';
  // Letters spelled apart: D_I_C_K, F_U_C_K.
  if (parts.length > 1 && parts.every((part) => part.length <= 2) && partIsProfane(joined)) {
    return 'profane';
  }
  return null;
}

/**
 * The code a channel's name asks for: the name as a code, lengthened with the platform letter
 * when it is shorter than 3 (`AB` on Twitch is `ABT`); null when the name gives no usable code
 * (nothing left of it, or a profane or reserved one).
 */
export function codeBase(name: string, platform: CodePlatform): string | null {
  let code = codeFromName(name);
  if (code === '') return null;
  while (code.length < CODE_MIN) code += PLATFORM_LETTER[platform];
  return codeRefusal(code) ? null : code;
}

/** `base` with `suffix` added, cutting `base` (never `suffix`) to keep within 20. */
function withSuffix(base: string, suffix: string): string {
  return `${base.slice(0, CODE_MAX - suffix.length).replace(/_+$/, '')}${suffix}`;
}

/** The variants of a base, in order: itself, the platform letter, a digit, then both. */
function* variants(base: string, letter: string): Generator<string> {
  yield base;
  yield withSuffix(base, letter);
  for (let n = 2; n <= 999; n += 1) yield withSuffix(base, String(n));
  for (let n = 2; n <= 99; n += 1) yield withSuffix(base, `${letter}${n}`);
}

/**
 * The codes to try for a channel, in order, until one is free (P13: "a platform letter or digit
 * is added"): the name; the name and the platform letter (MAYAT for Twitch, MAYAY for YouTube);
 * the name and a digit, 2 to 999; the name, the letter and a digit. A variant the lists refuse is
 * skipped (YOSHI on Twitch goes to YOSHI2, since YOSHIT reads otherwise). Then, or from the start for a name that gives
 * no usable code, a neutral code: the platform letter and `neutral` (five digits the caller
 * picks), and its variants. Every code passes `CODE_PATTERN` and `codeRefusal`, none is offered
 * twice, and there are always more than a thousand.
 */
export function* codeCandidates(
  name: string,
  platform: CodePlatform,
  neutral: string,
): Generator<string> {
  const letter = PLATFORM_LETTER[platform];
  const own = codeBase(name, platform);
  const bases = own ? [own, `${letter}${neutral}`] : [`${letter}${neutral}`];
  const seen = new Set<string>();
  for (const base of bases) {
    for (const code of variants(base, letter)) {
      if (seen.has(code) || !CODE_PATTERN.test(code) || codeRefusal(code)) continue;
      seen.add(code);
      yield code;
    }
  }
}

/** Five random digits for a neutral code. */
export function neutralDigits(random: () => number = Math.random): string {
  return String(Math.floor(random() * 100_000)).padStart(5, '0');
}
