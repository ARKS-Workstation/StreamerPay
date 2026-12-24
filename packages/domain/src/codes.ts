/**
 * Creator codes (plan 9.1 P13, T8): one per streamer, their channel name in capitals, letters,
 * digits and underscore, 3 to 20 characters; never expiring. When another creator holds the name
 * (another platform's channel, or an old code), the platform letter or a digit is added. The
 * platform has already accepted the channel's name, so no word list is applied (owners' decision,
 * 2026-12-09): nothing about a name stops a sign-up or changes its code. Only a name with nothing
 * that can be written in a code (a handle only in another script) gets a neutral code: the
 * platform letter and five digits.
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
  ə: 'e',
  Ə: 'E',
  ħ: 'h',
  Ħ: 'H',
  ŋ: 'ng',
  Ŋ: 'NG',
  ɛ: 'e',
  Ɛ: 'E',
  ɔ: 'o',
  Ɔ: 'O',
  ẞ: 'SS',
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
  ŧ: 't',
  Ŧ: 'T',
  ƶ: 'z',
  Ƶ: 'Z',
  ƒ: 'f',
  Ƒ: 'F',
  ɨ: 'i',
  Ɨ: 'I',
  ĸ: 'k',
  ȷ: 'j',
};

const SPELLED_OUT = new RegExp(`[${Object.keys(TRANSLITERATION).join('')}]`, 'g');

/**
 * Latin letters without their accents, and those that have no plain form (ø, æ, ł and the like)
 * spelled out. Decomposed first, so a letter with an accent on a spelled-out one (Ǿ, ǽ) and Catalan
 * ŀ (l·) are read like the rest. Every other script stays as it is.
 */
export const plainLetters = (text: string): string =>
  text
    .normalize('NFKD')
    .replace(SPELLED_OUT, (letter) => TRANSLITERATION[letter] ?? letter)
    // Catalan l·l is one letter pair, not two words.
    .replace(/·/g, '')
    .replace(/[\u0300-\u036f]/g, '');

/**
 * A channel name as a code: in plain letters, capitals, anything but letters and digits made an
 * underscore (a YouTube handle's dots and dashes), underscores not doubled or at the ends, cut to
 * 20. Empty when nothing of the name is left. Too short a name is kept as it is: `codeBase`
 * lengthens it.
 */
export function codeFromName(name: string): string {
  return plainLetters(name.replace(/^@/, ''))
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, CODE_MAX)
    .replace(/_+$/g, '');
}

/**
 * A name's own code: its letters in capitals, lengthened to 3 with the platform letter, or null
 * when nothing of it can be written in a code.
 */
export function codeBase(name: string, platform: CodePlatform): string | null {
  let code = codeFromName(name);
  if (code === '') return null;
  while (code.length < CODE_MIN) code += PLATFORM_LETTER[platform];
  return code;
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
 * the name and a digit, 2 to 999; the name, the letter and a digit. Then, or from the start for a
 * name with nothing that can be written in a code, a neutral code: the platform letter and
 * `neutral` (five digits the caller picks), and its variants. Every code passes `CODE_PATTERN`,
 * none is offered twice, and there are always more than a thousand.
 */
export function* codeCandidates(
  name: string,
  platform: CodePlatform,
  neutral: string,
): Generator<string> {
  const letter = PLATFORM_LETTER[platform];
  const own = codeBase(name, platform);
  const bases = [own, `${letter}${neutral}`].filter((base) => base !== null);
  const seen = new Set<string>();
  for (const base of bases) {
    for (const code of variants(base, letter)) {
      if (seen.has(code) || !CODE_PATTERN.test(code)) continue;
      seen.add(code);
      yield code;
    }
  }
}

/** Five random digits for a neutral code. */
export function neutralDigits(random: () => number = Math.random): string {
  return String(Math.floor(random() * 100_000)).padStart(5, '0');
}
