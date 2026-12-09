import { PROFANE_ANYWHERE, PROFANE_WORDS, RESERVED_ANYWHERE, RESERVED_CODES } from './code-words';

/**
 * Creator codes (plan 9.1 P13, T8): one per streamer, their channel name in capitals, letters,
 * digits and underscore, 3 to 20 characters; never expiring. When the name is taken (another
 * platform's channel holds it, or an old code does), a platform letter and then a digit are
 * added. A profane or reserved name gets a neutral code instead, which a founder can change
 * before it earns anything (the reassignment function, 4.2).
 */

/** The database's CHECK on `creator_codes.code` (migration 0001), word for word. */
export const CODE_PATTERN = /^[A-Z0-9_]{3,20}$/;

export const CODE_MIN = 3;
export const CODE_MAX = 20;

/** The platforms a channel is on (`channels.platform`). */
export type CodePlatform = 'twitch' | 'youtube';

/** The letter added for a channel's platform when its name is taken. */
export const PLATFORM_LETTER: Record<CodePlatform, string> = { twitch: 'T', youtube: 'Y' };

/**
 * A channel name as a code: accents dropped, capitals, anything but letters and digits made an
 * underscore (a YouTube handle's dots and dashes), underscores not doubled or at the ends, cut
 * to 20. Empty when nothing of the name is left. Too short a name is kept as it is: `codeBase`
 * lengthens it.
 */
export function codeFromName(name: string): string {
  return name
    .replace(/^@/, '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, CODE_MAX)
    .replace(/_+$/g, '');
}

/** Digits that stand in for letters, so `SH1T` reads as `SHIT`. */
const LOOKALIKE: Record<string, string> = {
  '0': 'O',
  '1': 'I',
  '3': 'E',
  '4': 'A',
  '5': 'S',
  '7': 'T',
  '8': 'B',
};

const readAsLetters = (code: string) => code.replace(/[0134578]/g, (d) => LOOKALIKE[d] ?? d);

/** A reserved word, then nothing but digits or underscores: ADMIN, ADMIN_1, SUPPORT247. */
const RESERVED = new RegExp(`^(${RESERVED_CODES.join('|')})[0-9_]*$`);
const RESERVED_ANY = RESERVED_ANYWHERE.map((word) => word.replace(/_/g, ''));

/** Why a code may not be issued, or null when it may. */
export function codeRefusal(code: string): 'reserved' | 'profane' | null {
  const plain = code.toUpperCase();
  const unbroken = plain.replace(/_/g, '');
  if (RESERVED_ANY.some((word) => unbroken.includes(word)) || RESERVED.test(plain)) {
    return 'reserved';
  }
  for (const spelling of [plain, readAsLetters(plain)]) {
    const joined = spelling.replace(/_/g, '');
    if (PROFANE_ANYWHERE.some((word) => joined.includes(word))) return 'profane';
    const parts = spelling.split(/[_0-9]+/).filter(Boolean);
    if (parts.some((part) => PROFANE_WORDS.includes(part))) return 'profane';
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

/**
 * The codes to try for a channel, in order, until one is free: the name, the name with the
 * platform letter, then with the letter and 2, 3, … 999. A name that gives no usable code starts
 * from a neutral one instead: the platform letter and `neutral` (five random digits, chosen by
 * the caller), then the same suffixes. Every code passes `CODE_PATTERN` and `codeRefusal`.
 */
export function* codeCandidates(
  name: string,
  platform: CodePlatform,
  neutral: string,
): Generator<string> {
  const letter = PLATFORM_LETTER[platform];
  const base = codeBase(name, platform) ?? `${letter}${neutral}`;
  const seen = new Set<string>();
  const tries = [base, withSuffix(base, letter)];
  for (let n = 2; n <= 999; n += 1) tries.push(withSuffix(base, `${letter}${n}`));
  for (const code of tries) {
    if (seen.has(code) || !CODE_PATTERN.test(code) || codeRefusal(code)) continue;
    seen.add(code);
    yield code;
  }
}

/** Five random digits for a neutral code. */
export function neutralDigits(random: () => number = Math.random): string {
  return String(Math.floor(random() * 100_000)).padStart(5, '0');
}
