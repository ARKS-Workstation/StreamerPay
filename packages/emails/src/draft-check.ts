import { terms as agreedTerms, type Terms } from '@sp/config';

import { joinedSlots, slotKey, slotKeys } from './slots';

/**
 * The draft validator (plan 11.5, T32, AT-48). A draft is a subject or a body as a founder or the
 * model wrote it, slots and all. Plan 11.5 asks for four rejections: a digit, a currency sign or a
 * percent sign outside a slot, and a link not on our domains. This goes as far as a check can
 * towards T32's "the AI never writes figures":
 * - figures in any script or style (fullwidth, superscript, Arabic-Indic, Roman numeral signs,
 *   keycap, dice and money emoji), in English words (`thirty`, `a tenth`, `tenfold`, `fiftyK`,
 *   `a few bucks`), and in a unit put after a slot (`{{boost_sales}} grand`);
 * - slots only where well-formed, known, and standing apart from the text, since a slot joined to
 *   text fills as a new figure (`{{a}}{{b}}` as `55`, `{{a}}k` as `5k`, `-{{a}}` as a debt);
 * - links: only an https link, a mail link or an address on our own hosts, written plainly, is
 *   ours; anything else shaped like a link is foreign, however it is disguised (`evil dot com`,
 *   `evil[.]com`, `//evil`, `Site:evil.com`, a foreign link glued to the path of ours);
 * - characters that hide or disguise text: invisible ones, blank-looking ones, narrow spaces
 *   that split a word, letters outside Latin and its common accents, overlay marks.
 * The text is read three ways: as written, in compatibility form (NFKC, so `３０％` is `30%`), and
 * as a skeleton with marks and invisible characters removed and lookalike letters folded (so
 * `thirtу` with a Cyrillic у is `thirty`), each with runs of whitespace closed up as an email
 * shows them.
 *
 * The word checks are English and best-effort: a count of one ("a sale", "your first sale"),
 * "a grand", misspellings and slang no list knows can still get through, and some idioms are
 * rejected ("half the battle"). Every variant is approved by a founder, who sees the filled
 * message beside this check's result (plan 11.6), before anything is sent.
 */

export type DraftProblemKind =
  | 'digit'
  | 'currency_sign'
  | 'percent_sign'
  | 'number_word'
  | 'money_word'
  | 'link'
  | 'unknown_slot'
  | 'malformed_slot'
  | 'joined_slot'
  | 'hidden_character'
  | 'lookalike';

export interface DraftProblem {
  kind: DraftProblemKind;
  /** The text that broke the rule (a hidden character as `U+200B`). */
  found: string;
}

export interface DraftCheckOptions {
  /** Hosts whose links a message may carry, their subdomains included: `ourHosts` in @sp/config. */
  ourHosts: readonly string[];
  /** The terms whose games the per-game slots may name. */
  terms?: Readonly<Terms>;
  /** Slots that this kind of message has beside those that any may use (`SLOTS`). */
  ownSlots?: readonly string[];
}

const BRACED = /\{\{([^{}]*)\}\}/g;
/** What a slot reads as once taken out of the text. */
const SLOT_MARK = '◊';
const notWord = '(?![\\p{L}\\p{N}])';

// ---------------------------------------------------------------------------------------------
// Characters
// ---------------------------------------------------------------------------------------------

// Invisible or blank: format characters (zero-width space, joiners, bidi overrides), every
// default-ignorable code point (variation selectors, the combining grapheme joiner, fillers),
// private-use and unassigned code points, line and paragraph separators, characters drawn blank
// (the braille blank, the null notehead), control characters other than line breaks and tabs,
// and every space but the ordinary one and the no-break space.
const HIDDEN =
  /[\p{Cf}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u{2800}\u{1D159}]|[^\P{Cc}\n\r\t]|[^\P{Zs} \u{00A0}]/u;
// Emoji keep their own joiners: a zero-width joiner between two pictographs, the emoji
// presentation selector after one, and the tag letters of a subdivision flag.
const EMOJI_GLUE =
  /(?<=\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])\u{FE0F}|(?<=\p{Extended_Pictographic}|\u{FE0F}|[\u{1F3FB}-\u{1F3FF}])\u{200D}(?=\p{Extended_Pictographic})|(?<=\u{1F3F4}[\u{E0020}-\u{E007E}]*)[\u{E0020}-\u{E007F}]/gu;

const DIGIT = /\p{N}/u;
// 💯 hundred points, 🔟 keycap ten, 🔢 input numbers, 🔞 no one under eighteen, 🎱 billiards, dice,
// and mahjong, domino and playing-card tiles.
const NUMBER_SYMBOL =
  /[\u{1F4AF}\u{1F51F}\u{1F522}\u{1F51E}\u{1F3B1}\u{2680}-\u{2685}\u{1F000}-\u{1F0FF}]/u;
const CURRENCY = /\p{Sc}/u;
// 💰 💱 💲 💴 💵 💶 💷 💸 💹 🤑 🪙: money emoji (not 💳, a card).
const MONEY_SYMBOL = /[\u{1F4B0}-\u{1F4B2}\u{1F4B4}-\u{1F4B9}\u{1F911}\u{1FA99}]/u;
// The percent sign and its relatives: Arabic percent, per mille and per ten thousand, small and
// fullwidth forms, and the commercial minus sign that looks like one.
const PERCENT = /[%\u{066A}\u{0609}\u{060A}\u{2030}\u{2031}\u{FE6A}\u{FF05}\u{2052}]/u;
const LETTER = /\p{L}/u;
// English copy needs Basic Latin, Latin-1 and Latin Extended-A letters, except the dotless i, the
// kra and the long s, which pass for i, k and f. Every other letter, from any script, is reported:
// Cyrillic а, Greek ο, IPA ɛ, small capitals ᴛ, Ʒ drawn like 3.
const PLAIN_LETTER =
  /[A-Za-z\u{00C0}-\u{00D6}\u{00D8}-\u{00F6}\u{00F8}-\u{0130}\u{0132}-\u{0137}\u{0139}-\u{017E}]/u;
// Accents (combining U+0300-U+036F) are fine, except the overlays U+0334-U+0338 that strike a
// letter into a sign (an S struck through for $); other marks are reported.
const MARK = /\p{M}/u;
const PLAIN_MARK = /[\u{0300}-\u{0333}\u{0339}-\u{036F}]/u;

// Letters that look like Latin letters or digits, folded for the skeleton.
// prettier-ignore
const FOLD: Readonly<Record<string, string>> = {
  а: 'a', в: 'b', е: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y',
  х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', һ: 'h', ӏ: 'l', ԛ: 'q', ԝ: 'w', ь: 'b', з: '3',
  А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', У: 'Y',
  Х: 'X', І: 'I', Ј: 'J', Ѕ: 'S', З: '3', Ь: 'b', б: '6',
  α: 'a', β: 'b', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x',
  Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P',
  Τ: 'T', Υ: 'Y', Χ: 'X',
  ı: 'i', ĸ: 'k', ſ: 's', ɛ: 'e', ɑ: 'a', ʏ: 'y', ᴜ: 'u', ʋ: 'v', ᴠ: 'v', ɩ: 'i', ɪ: 'i',
  ᴡ: 'w', ɡ: 'g', ᴀ: 'a', ʙ: 'b', ᴄ: 'c', ᴅ: 'd', ᴇ: 'e', ꜰ: 'f', ɢ: 'g', ʜ: 'h', ᴊ: 'j',
  ᴋ: 'k', ʟ: 'l', ᴍ: 'm', ɴ: 'n', ᴏ: 'o', ᴘ: 'p', ʀ: 'r', ꜱ: 's', ᴛ: 't', ᴢ: 'z',
  Ƨ: '2', ƨ: '2', ƻ: '2', Ƽ: '5', ƽ: '5', Ƅ: '6', ƅ: '6', Ʒ: '3', ʒ: '3', Ȝ: '3', ȝ: '3',
  Ꝫ: '3', ꝫ: '3', Ɜ: '3', ɜ: '3', Ȣ: '8', ȣ: '8', Ɩ: '1', ǀ: '1', Ꜭ: '4', ꜭ: '4', Ꝛ: '2',
  ꝛ: '2',
};
const FOLDABLE = new RegExp(`[${Object.keys(FOLD).join('')}]`, 'gu');

/** The text with marks and invisible characters gone, odd spaces closed and lookalikes folded. */
function skeleton(text: string): string {
  // Narrow spaces go first: NFKD would turn them into ordinary ones.
  return text
    .replace(/[^\P{Zs} \u{00A0}]/gu, '')
    .normalize('NFKD')
    .replace(/[\p{M}\p{Default_Ignorable_Code_Point}]/gu, '')
    .replace(FOLDABLE, (char) => FOLD[char] ?? char)
    .normalize('NFKC');
}

const codePoint = (char: string): string =>
  `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;

// ---------------------------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------------------------

const UNIT = 'two|three|four|five|six|seven|eight|nine';
const TEEN =
  'ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|ninteen';
const TENS = 'twent|thirt|fort|fourt|fift|sixt|sevent|eight|ninet|nint';
const ORDINAL =
  'third(?![- ]p(?:art(?:y|ies)|erson))|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|twelveth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|ninteenth|hundredth|thousandth|millionth|billionth|quarter';
const BIG = 'zero|hundred|thousand|million|billion|trillion|dozen|half|halves|teens';
// One part of a written number: twenty, thirties, fortieth, five, ten, third, hundred.
const PART = `(?:(?:${TENS})(?:y|ies|ieths?)|${TEEN}|${UNIT}|${ORDINAL}|${BIG})`;
// What a figure takes after it: tens, sevenish, tenfold, thousandsfold, fiftyK, fivex,
// thirtysomething. A plural only once, so "tenses" is a word; no "m", so "FiveM" is a name.
const SUFFIX = '(?:e?s|(?:e?s)?(?:ish|folds?|k|bn|x|somethings?)(?:e?s)?)?';
const NUMBER_WORD_BODY = [
  // twenty-five, thirtyfive, ninety-ninth, fiftyfifty
  `(?:${TENS})y-?(?:one|${UNIT}|first|second|${ORDINAL}|(?:${TENS})y)${SUFFIX}`,
  // onefifth, one-third
  `one-?(?:${ORDINAL})s?`,
  // seven-eleven, two-thirds: other parts join only with a hyphen, so "Sixten" is a name
  `${PART}(?:-(?:one|${PART}))+${SUFFIX}`,
  `${PART}${SUFFIX}`,
  'twice|thrice|tripl(?:e[sd]?|ing)|quadrupl(?:e[sd]?|ing)|(?:quin|sex|sep|oc|non|dec)tupl(?:e[sd]?|ing)',
  // double, doubles, double-digit; not "double-check", "double click" or "double tap"
  'doubl(?:es|ed|ing)|(?:double|single)[- ]digits?|double(?![- ](?:check|click|tap)(?:s|ed|ing)?(?![\\p{L}\\p{N}]))',
].join('|');
const NUMBER_WORD = new RegExp(`(?<![\\p{L}\\p{N}])(?:${NUMBER_WORD_BODY})${notWord}`, 'giu');

const DASH = '[\\s\\-\\u{2010}\\u{2011}_/]';
// Percentages and money slang state an amount on their own.
const PERCENT_WORD = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:percent(?:age${DASH}+points?)?|per${DASH}*cents?|pct|per${DASH}*mille|basis${DASH}+points?|bps|tenners?|fivers?|hund(?:y|ies|ie|o)s?|hunnids?|c[\\s\\-\\u{2010}\\u{2011}\\u{2013}\\u{2014}]?notes?|(?:two|three|six|ten|half|tup)pence|tuppence|ha'?penny|halfpenny|toonies?|loonies?)${notWord}`,
  'giu',
);
const CURRENCY_NAME = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:dollars?|cents?|bucks?|euros?|pounds?|pence|penny|pennies|quid|kronor|krona|kroner|krone|yen|yuan|francs?|rupees?|pesos?|bitcoins?|sats|dimes?|nickels?)${notWord}`,
  'giu',
);
// Currency codes count only in capitals, and the krona's "kr" only in lower case, so "the EU
// and KR servers" or "try it all" are words.
const CURRENCY_CODE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:USD|EUR|GBP|SEK|NOK|DKK|CAD|AUD|NZD|JPY|CHF|CNY|INR|BRL|PLN|MXN|BTC|ETH|kr)${notWord}`,
  'gu',
);
// Nouns a currency can describe without being an amount: "a euro account", "a USD or EUR bank
// account".
const DESCRIBES_A_NOUN =
  /^(?:\s+(?:or|and)\s+\p{L}+)?\s+(?:accounts?|wallets?|banks?|transfers?|prices?|pricing|payouts?|payments?|balances?|zones?|regions?|countr(?:y|ies)|markets?|cards?|currency|signs?|symbols?)(?![\p{L}\p{N}])/iu;
const QUANTITY_WORDS = `one|few|couple|some|several|many|handful|bunch|lots?|loads?|pair|${SLOT_MARK}|${NUMBER_WORD_BODY}`;
// A quantity, then up to three words that are not a preposition ("a few more", "one crisp,
// clean"), then the currency. "A share in US dollars" is not an amount.
const quantityBefore = (quantity: string) =>
  new RegExp(
    `(?:^|[^\\p{L}\\p{N}])(?:${quantity})(?:\\s+of)?(?:[\\s\\-\\u{2010}\\u{2011}]+|\\s*,\\s*)(?:(?!(?:in|on|at|by|for|to|from|with|per|via|into|than)\\s)[\\p{L}'\\u{2019}\\-]+,?\\s+){0,3}["'\\u{2018}\\u{201C}(]?$`,
    'iu',
  );
const QUANTITY_BEFORE = quantityBefore(`a|an|${QUANTITY_WORDS}`);
// Without "a" and "an": "a euro account" describes an account, but "{{boost_sales}} dollar
// payouts" and "a one-dollar payout" are amounts.
const COUNT_BEFORE = quantityBefore(QUANTITY_WORDS);
// Roman numerals in capitals as a quantity: "XXX dollars".
const ROMAN_BEFORE =
  /(?:^|[^\p{L}\p{N}])[IVXLCDM]{2,}\s+(?:[\p{L}'\u{2019}-]+,?\s+){0,2}["'\u{2018}\u{201C}(]?$/u;
// A unit after a slot makes it another figure: "{{boost_sales}} grand", "{{per_sale.horror}} K",
// "{{boost_sales}} times more", "{{boost_sales}} usd", "{{boost_sales}} cool grand".
const STRONG_UNIT =
  'grands?|figures?|digits?|k|ks|bills?|racks?|bands?|stacks?|bones|clams|smackers|mils?|mills?|thous?|lakhs?|crores?|large';
const SCALE_AFTER_SLOT = new RegExp(
  `${SLOT_MARK}\\s*[-\\u{2010}\\u{2011}]?\\s*(?:(?:[\\p{L}'\\u{2019}]+\\s+){1,2}(${STRONG_UNIT})|(${STRONG_UNIT}|m|mm|b|bn|mio|gs?|x|\\u{00D7}|times|folds?|pc|p\\.\\s?c\\.?|pct|pts?|points?|pp|perc|percents?|per${DASH}*cents?|usd|eur|gbp|sek|nok|dkk|cad|aud|nzd|jpy|chf|cny|inr|brl|pln|mxn|btc|eth|kr|rs|z\\u{0142}|k\\u{010D}))${notWord}`,
  'giu',
);
// A sign before a slot: "-{{per_sale.horror}}", "minus {{pending_total}}", "-“{{x}}”", "✖️{{x}}",
// "x {{boost_sales}}".
const SIGN_BEFORE_SLOT = new RegExp(
  `(?<![\\p{L}\\p{N}])([-\\u{2212}\\u{2013}\\u{2012}\\u{2010}\\u{2011}\\u{02D7}\\u{2E3A}+\\u{00B1}\\u{00D7}\\u{2715}\\u{2716}\\u{2795}\\u{2796}\\u{2797}]\\u{FE0F}?|-{2,}|minus|negative|plus)[\\s"'\\u{201C}\\u{2018}\\u{00AB}(\\[]*${SLOT_MARK}|(?:^|\\s)([xX])\\s+${SLOT_MARK}`,
  'giu',
);
// A currency before a slot: "USD {{boost_sales}}", "kr {{boost_sales}}", "Rs. {{boost_sales}}".
const CURRENCY_BEFORE_SLOT = new RegExp(
  `(?<![\\p{L}\\p{N}])(usd|eur|gbp|sek|nok|dkk|cad|aud|nzd|jpy|chf|cny|inr|brl|pln|mxn|btc|eth|kr|rs|dollars?|euros?|kronor|bucks?)\\.?\\s*${SLOT_MARK}`,
  'giu',
);
// A money slot in brackets reads as a negative amount in accounts.
const BRACKETED_MONEY =
  /\(\s*\{\{\s*(?:pending_total|per_sale|per_sale_boosted|price|price_with_code|first_payout_min|payout_min)(?:\.[a-z][a-z0-9-]*)?\s*\}\}\s*\)/gu;

// ---------------------------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------------------------

// Endings that are not English words: "example dot com" or "example . io" is a domain.
const PLAIN_TLDS =
  'com|net|org|gg|tv|io|xyz|ly|dev|biz|uk|se|de|eu|cc|ai|sh|fm|ru|ca|fr|nl|pl|jp|cn|br|au|es|ch|kr|gr|ro|cz|ua|vn|tk|ml|ga|cf|gq|icu|vip|xxx|ws|tech|photography';
// Endings that are also words ("Tap the dot, then the app"): a domain only where nothing but a
// path or the end of a phrase follows. Function words (to, so, me, us, is, at, in, it, be, live)
// never count, so the product's "LIVE dot" reads as it should.
const WORD_TLDS =
  'co|app|link|shop|store|site|online|page|club|info|top|win|bet|games|stream|fun|art|lol|wtf|money|news|blog';
// Dots as written in disguised links: the full stop, ideographic, halfwidth and vertical full
// stops, and look-alikes such as the middle dot, the bullet and the ring operator.
const STOPS = '.\\u{3002}\\u{FF61}\\u{FE12}\\u{FF0E}';
const DOT_LOOKALIKES =
  '\\u{2024}\\u{00B7}\\u{2219}\\u{22C5}\\u{30FB}\\u{2027}\\u{2E33}\\u{2E31}\\u{16EB}\\u{0701}\\u{0702}\\u{10101}\\u{2981}\\u{25E6}\\u{25CF}\\u{2218}\\u{02D9}\\u{26AB}\\u{23FA}\\u{2022}';
const phraseEnd = `(?:\\/|[.,;:!?)\\]'"\\u{201D}\\u{2019}\\u{00BB}\\u{2026}](?:\\s|$)|$)`;
const domainAfterDot = `(?:(?:${PLAIN_TLDS})${notWord}|(?:${WORD_TLDS})${phraseEnd}|[\\p{L}\\p{N}-]+\\/)`;
// example[.]com, example (dot) com, example *dot* com, example |.| com: any ending.
const WRAPPED_DOT = new RegExp(
  `\\s*[\\[({<*_'"\\u{00AB}|]+\\s*(?:[${STOPS}${DOT_LOOKALIKES}]|dot)\\s*[\\])}>*_'"\\u{00BB}|]+\\s*`,
  'giu',
);
// example dot com, example . com, example .io, example-dot-com. A spaced bullet or middle dot
// is a list or a separator ("Help · Privacy · Blog"), so only real stops count here.
const SPOKEN_DOT = new RegExp(
  `(?:\\s+dot\\s+|\\s+[${STOPS}]\\s*|(?<=[\\p{L}\\p{N}])-dot-)(?=${domainAfterDot})`,
  'giu',
);
// example·com, example。com: a dot or a look-alike between two letters.
const ODD_DOT = new RegExp(
  `(?<=[\\p{L}\\p{N}])[${STOPS.slice(1)}${DOT_LOOKALIKES}](?=[\\p{L}\\p{N}])`,
  'gu',
);
// example. com: in lower case only, since a sentence starts with a capital ("Big news. UK
// streamers…"), and not gg, tv, lol or co, which follow a full stop in gamer copy ("Nice run.
// gg", "GG. co-op"); in capitals for the endings that are no abbreviation; or whatever the ending
// when a path follows.
const AFTER_STOP = new RegExp(
  `\\.\\s+(?=(?:com|net|org|io|xyz|ly|dev|biz|uk|se|de|eu|cc|sh|fm|ru|ca|fr|nl|pl|jp|cn|ws|tech|shop|store|site|online|app|info|club)${notWord}|(?:COM|ORG|XYZ|BIZ)${notWord}|(?:Com|Org|Xyz|Biz)${notWord}|[a-z][a-z0-9-]*\\/)`,
  'gu',
);

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Our own links, written plainly, in the forms a message may carry them. */
function ourLinkPatterns(ours: readonly string[]): RegExp[] {
  const host = `(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)*(?:${ours.map(escapeRegExp).join('|')})`;
  // After a host: a path, or the end of a phrase (closing punctuation, a possessive, an emoji).
  // Never '@', '\', ',' followed by more, or another label.
  const close = `(?:['\\u{2019}]s)?[.,;:!?)\\]}>\\u{203A}'"\\u{201D}\\u{2019}\\u{201C}\\u{201E}\\u{00BB}\\u{2026}_*]*(?:\\s|$|\\p{Extended_Pictographic})`;
  const afterHost = `(?=[/?#]|${close})`;
  // A plain path: no ':' (another scheme), '@', brackets, commas or quotes.
  const path = `(?:[/?#][A-Za-z0-9\\-._~/%?=&#+]*)?`;
  const local = `[A-Za-z0-9._%+\\-]+`;
  // Nothing link-like before ours: "javascript:https://…", "sip:help@…", "evil.streamerpay.com".
  const alone = `(?<![\\p{L}\\p{N}@.\\-/\\\\:])`;
  return [
    new RegExp(`${alone}https://${host}${afterHost}${path}`, 'giu'),
    new RegExp(`${alone}mailto:${local}@${host}(?:,${local}@${host})*(?=${close})`, 'giu'),
    new RegExp(`${alone}${local}@${host}(?=${close})`, 'giu'),
    new RegExp(`${alone}${host}${afterHost}${path}`, 'giu'),
  ];
}

/**
 * The links to our own pages in a text that passed the check: where each starts, and the link
 * without the punctuation of its sentence.
 */
export function ownLinks(
  text: string,
  ourHosts: readonly string[],
): { at: number; href: string }[] {
  const [page] = ourLinkPatterns(ourHosts);
  if (!page) return [];
  return [...text.matchAll(page)].map((match) => ({
    at: match.index,
    href: match[0].replace(/[.?!…]+$/, ''),
  }));
}

// What our removed links leave behind: not a space, so "javascript:" before one still reads as a
// scheme, and a label of its own, so "https://streamerpay.com/evil dot com" still ends in a domain.
const OURS_LEFT = '\u{2B1A}';
// Anything shaped like a link: a scheme (`https:`, `javascript:`, `Site:evil.com`), a
// protocol-relative or network path (`//evil`, `\\evil`), or a dotted name (`evil.com`, `★.ws`).
const SCHEME = /(?<![\p{L}\p{N}+.-])[a-z][a-z0-9+.-]{0,30}:(?=\S)\S*/giu;
const NETWORK_PATH = /[/\\]{2}\S+/gu;
const LABEL = `[^\\s.,;:!?()\\[\\]{}<>"'\\u{201C}\\u{201D}\\u{2018}\\u{2019}\\u{00AB}\\u{00BB}/\\\\|@#$%^&*+=~\`\\u{2026}${SLOT_MARK}]`;
const DOTTED = new RegExp(`(?<!${LABEL})(?:${LABEL}+\\.)+${LABEL}{2,}`, 'gu');

/** Every link in `text` that is not plainly ours, as written. */
function foreignLinks(text: string, ours: readonly string[]): string[] {
  // Ours come out first, as written, so a disguised dot cannot join a foreign name to them.
  let rest = text;
  for (const pattern of ourLinkPatterns(ours)) rest = rest.replace(pattern, OURS_LEFT);
  rest = rest
    .replace(ODD_DOT, '.')
    .replace(WRAPPED_DOT, '.')
    .replace(SPOKEN_DOT, '.')
    .replace(AFTER_STOP, '.');
  const found: string[] = [];
  for (const match of rest.matchAll(SCHEME)) found.push(match[0]);
  for (const match of rest.matchAll(NETWORK_PATH)) found.push(match[0]);
  for (const match of rest.matchAll(DOTTED)) {
    const name = match[0].replace(/^[_-]+/, '');
    const last = name.slice(name.lastIndexOf('.') + 1);
    // A dotted name ends in a word: not "e.g", "a.m" or "1.5".
    if (LETTER.test(last)) found.push(name);
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------------------------

/** Every problem in a draft under plan 11.5; an empty list means it passes. */
export function checkDraft(draft: string, options: DraftCheckOptions): DraftProblem[] {
  const problems: DraftProblem[] = [];
  const seen = new Set<string>();
  const report = (kind: DraftProblemKind, found: string) => {
    const id = `${kind}\u0000${found}`;
    if (!seen.has(id)) {
      seen.add(id);
      problems.push({ kind, found });
    }
  };

  for (const char of draft.replace(EMOJI_GLUE, '')) {
    if (HIDDEN.test(char)) report('hidden_character', codePoint(char));
  }

  const known = new Set([...slotKeys(options.terms ?? agreedTerms), ...(options.ownSlots ?? [])]);
  for (const joined of joinedSlots(draft)) report('joined_slot', joined);
  for (const match of draft.matchAll(BRACKETED_MONEY)) report('joined_slot', match[0]);
  const outside = draft.replace(BRACED, (whole, inside: string) => {
    const key = slotKey(inside);
    if (!key) report('malformed_slot', whole);
    else if (!known.has(key)) report('unknown_slot', whole);
    // A slot reads as a word of its own; `joinedSlots` holds it to that.
    return ` ${SLOT_MARK} `;
  });
  // A slot missing a brace is reported once and read as a slot, not as words or a domain.
  const text = outside.replace(/\{\{[^{}\s]*\}?|\{?[^{}\s]*\}\}|\{|\}/g, (fragment) => {
    report('malformed_slot', fragment);
    return ` ${SLOT_MARK} `;
  });

  for (const char of text.replace(EMOJI_GLUE, '')) {
    const odd = LETTER.test(char)
      ? !PLAIN_LETTER.test(char)
      : MARK.test(char) && !PLAIN_MARK.test(char) && !HIDDEN.test(char);
    if (odd) report('lookalike', char);
  }

  const closeUp = (reading: string) => reading.replace(/\s+/g, ' ');
  for (const reading of [closeUp(text), closeUp(text.normalize('NFKC')), closeUp(skeleton(text))]) {
    for (const char of reading) {
      if (DIGIT.test(char) || NUMBER_SYMBOL.test(char)) report('digit', char);
      else if (CURRENCY.test(char) || MONEY_SYMBOL.test(char)) report('currency_sign', char);
      else if (PERCENT.test(char)) report('percent_sign', char);
    }
    for (const match of reading.matchAll(NUMBER_WORD)) report('number_word', match[0]);
    for (const match of reading.matchAll(PERCENT_WORD)) report('money_word', match[0]);
    for (const pattern of [CURRENCY_NAME, CURRENCY_CODE]) {
      for (const match of reading.matchAll(pattern)) {
        const before = reading.slice(Math.max(0, match.index - 80), match.index);
        const after = reading.slice(match.index + match[0].length);
        // "a euro account" describes the account; a count or a plural is an amount.
        const describes = DESCRIBES_A_NOUN.test(after) && !/s$/i.test(match[0]);
        const amount = describes
          ? COUNT_BEFORE.test(before)
          : QUANTITY_BEFORE.test(before) || ROMAN_BEFORE.test(before);
        if (amount) report('money_word', match[0]);
      }
    }
    for (const match of reading.matchAll(SCALE_AFTER_SLOT)) {
      report('joined_slot', `{{…}} ${match[1] ?? match[2] ?? ''}`);
    }
    for (const match of reading.matchAll(SIGN_BEFORE_SLOT)) {
      report('joined_slot', `${match[1] ?? match[2] ?? ''}{{…}}`);
    }
    for (const match of reading.matchAll(CURRENCY_BEFORE_SLOT)) {
      report('joined_slot', `${match[1] ?? ''} {{…}}`);
    }
    for (const link of foreignLinks(reading, options.ourHosts)) report('link', link);
  }
  return problems;
}
