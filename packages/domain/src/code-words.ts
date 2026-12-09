/**
 * Words a creator code may not be or contain (plan 9.1 P13: "a profanity and reserved-name list
 * applies"). Kept here, in capitals, so the rule is one reviewed list. A code is checked after
 * look-alike digits are read as letters (`F4G` reads as `FAG`), so these are written plainly.
 */

/**
 * Names that would pass for us or for the platforms (a code spoken on stream must never sound
 * official): refused when the code is the word, or begins with it and adds nothing but digits or
 * underscores.
 */
export const RESERVED_CODES: readonly string[] = [
  'ADMIN',
  'ADMINISTRATOR',
  'BILLING',
  'CODE',
  'CONSOLE',
  'COUPON',
  'DISCOUNT',
  'FOUNDER',
  'FREE',
  'GOOGLE',
  'HELP',
  'MOD',
  'MODERATOR',
  'NULL',
  'OFFICIAL',
  'OWNER',
  'PAYOUT',
  'REFUND',
  'ROOT',
  'SALE',
  'SECURITY',
  'STAFF',
  'STEAM',
  'SUPPORT',
  'SYSTEM',
  'TEST',
  'TWITCH',
  'UNDEFINED',
  'YOUTUBE',
];

/** Our own name: refused anywhere in a code, in any spelling of it. */
export const RESERVED_ANYWHERE: readonly string[] = ['STREAMERPAY', 'STREAMER_PAY'];

/**
 * Profanity and slurs that are refused anywhere in a code: long enough that they do not hide
 * inside ordinary words.
 */
export const PROFANE_ANYWHERE: readonly string[] = [
  'ASSHOLE',
  'BITCH',
  'BOLLOCK',
  'BUKKAKE',
  'CHINK',
  'CUNT',
  'DILDO',
  'FAGGOT',
  'FUCK',
  'HITLER',
  'JIZZ',
  'KIKE',
  'MOTHERFUCK',
  'NAZI',
  'NIGGA',
  'NIGGER',
  'PEDO',
  'PENIS',
  'PORN',
  'PUSSY',
  'RETARD',
  'SHIT',
  'SLUT',
  'TRANNY',
  'TWAT',
  'VAGINA',
  'WANK',
  'WHORE',
];

/**
 * Short words that are refused only as a whole part of a code (between underscores or digits,
 * or the whole code), because they hide inside ordinary words: CLASSIC, PEACOCK, GRAPE, ANALYST.
 */
export const PROFANE_WORDS: readonly string[] = [
  'ANAL',
  'ANUS',
  'ARSE',
  'ASS',
  'BOOB',
  'BOOBS',
  'COCK',
  'CUM',
  'DICK',
  'FAG',
  'KYS',
  'NUDE',
  'NUDES',
  'RAPE',
  'SEX',
  'SPIC',
  'TITS',
  'XXX',
];
