/**
 * Words a creator code may not be, contain or sound like (plan 9.1 P13: "a profanity and
 * reserved-name list applies"), in capitals. `codeRefusal` (codes.ts) says how each list is
 * matched; the lists are written plainly, and look-alike spellings are read for them.
 */

/** Our own name, in its spoken forms: refused anywhere in a code, in any spelling. */
export const OUR_NAME: readonly string[] = ['STREAMERPAY', 'STREAMERSPAY', 'STREAMPAY'];

/**
 * Words that would pass for us or the platforms when they are the code, or a whole part of it
 * (between underscores): ADMIN, ADMIN_TEAM, THE_MOD, TWITCH. As part of a longer word they are a
 * name like any other: ADMINPLAYS, HELPFUL, TWITCHY.
 */
export const RESERVED_WORDS: readonly string[] = [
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
  'MODS',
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
  'TEAM',
  'TEST',
  'TWITCH',
  'UNDEFINED',
  'YOUTUBE',
];

/**
 * Words that make any code sound like staff when it begins or ends with them, joined or not:
 * TWITCHSUPPORT, SUPPORTTEAM, YOUTUBEOFFICIAL, OFFICIALSTAFF.
 */
export const STAFF_WORDS: readonly string[] = [
  'ADMIN',
  'ADMINISTRATOR',
  'MODERATOR',
  'MODERATORS',
  'OFFICIAL',
  'STAFF',
  'SUPPORT',
];

/**
 * Refused anywhere inside a part of a code: words that do not hide inside ordinary names, and
 * whole phrases (also read across underscores: KILL_YOURSELF).
 */
export const PROFANE_ANYWHERE: readonly string[] = [
  'ANALSEX',
  'ASSHOLE',
  'BEANER',
  'BITCH',
  'BLOWJOB',
  'BOLLOCK',
  'BUKKAKE',
  'COCKSUCK',
  'CUMSHOT',
  'CUNT',
  'DICKHEAD',
  'DILDO',
  'DUMBASS',
  'FAGGOT',
  'FUCK',
  'FVCK',
  'HEILHITLER',
  'HITLER',
  'JIZZ',
  'KILLYOURSELF',
  'MOTHERFUCK',
  'NIGGA',
  'NIGGER',
  'PHUCK',
  'PORN',
  'PUSSY',
  'RETARD',
  'SIEGHEIL',
  'SKANK',
  'TRANNY',
  'VAGINA',
  'WETBACK',
  'WHITEPOWER',
  'WHORE',
];

/**
 * Refused at the start or end of a part, where a word begins or ends, but not in its middle,
 * where these spellings sit inside ordinary names: SHITGAMER and BULLSHIT, not YAMASHITA;
 * TWATFACE, not NIGHTWATCH.
 */
export const PROFANE_EDGES: readonly string[] = [
  'BIGCOCK',
  'BIGDICK',
  'PENIS',
  'SHIT',
  'SLUT',
  'TWAT',
];

/** Refused at the start of a part only: TORPEDO and SWANK end with one. */
export const PROFANE_START: readonly string[] = ['PEDO', 'WANK'];

/**
 * Refused only as a whole part of a code (with a plural S), because they hide inside ordinary
 * words and names: CLASSIC, PEACOCK, GRAPE, ANALYST, SUSSEX, PAKISTAN, NAZIA, THERAPIST.
 */
export const PROFANE_WORDS: readonly string[] = [
  'ANAL',
  'ANUS',
  'ARSE',
  'ASS',
  'BOOB',
  'BOOBIE',
  'CHINK',
  'COCK',
  'COON',
  'CUM',
  'DICK',
  'DYKE',
  'FAG',
  'FAGOT',
  'GOOK',
  'KIKE',
  'KKK',
  'KYS',
  'MILF',
  'NAZI',
  'NIGA',
  'NUDE',
  'PAKI',
  'RAPE',
  'RAPED',
  'RAPIST',
  'SEX',
  'SPIC',
  'THOT',
  'TIT',
  'TITTIE',
  'TITTY',
  'XXX',
];

/** Hate numbers: refused as the code or a whole part of it. */
export const HATE_NUMBERS: readonly string[] = ['1488', '14_88', '88_14'];
