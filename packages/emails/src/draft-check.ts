import { terms as agreedTerms, type Terms } from '@sp/config';

import { joinedSlots, slotKey, slotKeys } from './slots';

/**
 * The draft validator (plan 11.5, T32, AT-48). A draft is a subject or a body as a founder or the
 * model wrote it, slots and all. Plan 11.5 asks for four rejections: a digit, a currency sign or a
 * percent sign outside a slot, and a link not on our domains. This goes as far as a check can
 * towards T32's "the AI never writes figures":
 * - figures in any script or style (fullwidth, superscript, Arabic-Indic, Roman numerals, keycap
 *   and money emoji), and in English words (`thirty`, `a tenth`, `tenfold`, `a few bucks`);
 * - slots only where well-formed, known, and standing apart from the text, since a slot joined
 *   to text fills as a new figure (`{{a}}{{b}}` as `55`, `{{a}}k` as `5k`);
 * - links however disguised (`evil dot com`, `evil[.]com`, `//evil.com`, `Site:evil.com`, an
 *   invisible mark inside a domain, lookalike letters);
 * - characters that hide or disguise text: zero-width and other invisible characters, narrow
 *   spaces that split a word, letters from other scripts that look like Latin ones.
 * The text is read three ways: as written, in compatibility form (NFKC, so `３０％` is `30%`), and
 * as a skeleton with marks and invisible characters removed and lookalike letters folded (so
 * `thirtу` with a Cyrillic у is `thirty`).
 *
 * The word checks are English and best-effort: a count of one ("a sale", "your first sale") or a
 * figure in slang no list knows can still get through. Every variant is approved by a founder,
 * who sees the filled message beside this check's result (plan 11.6), before anything is sent.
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
  /** Hosts whose links a message may carry; their subdomains are ours too (`ourHostsFor`). */
  ourHosts: readonly string[];
  /** The terms whose games the per-game slots may name. */
  terms?: Readonly<Terms>;
}

/** The hosts of our own links: PUBLIC_ORIGIN's host, without a leading `www.`. */
export function ourHostsFor(origin: string): string[] {
  const host = new URL(origin).hostname.toLowerCase().replace(/^www\./, '');
  return [host];
}

const BRACED = /\{\{([^{}]*)\}\}/g;

// ---------------------------------------------------------------------------------------------
// Characters
// ---------------------------------------------------------------------------------------------

// Invisible or disguising: format characters (zero-width space, joiners, bidi overrides), every
// default-ignorable code point (variation selectors, the combining grapheme joiner, Mongolian and
// Khmer fillers), private-use and unassigned code points, control characters other than line
// breaks and tabs, and every space but the ordinary one and the no-break space (a hair or thin
// space can split a word and still look whole).
const HIDDEN =
  /[\p{Cf}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]|[^\P{Cc}\n\r\t]|[^\P{Zs} \u00A0]/u;
// Emoji keep their own joiners: a zero-width joiner between two pictographs and the emoji
// presentation selector after one.
const EMOJI_GLUE =
  /(?<=\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])\u{FE0F}|(?<=\p{Extended_Pictographic}|\u{FE0F}|[\u{1F3FB}-\u{1F3FF}])\u{200D}(?=\p{Extended_Pictographic})/gu;

const DIGIT = /\p{N}/u;
// 💯 hundred points, 🔟 keycap ten, 🔢 input numbers.
const NUMBER_EMOJI = /[\u{1F4AF}\u{1F51F}\u{1F522}]/u;
const CURRENCY = /\p{Sc}/u;
// 💰 💱 💲 💴 💵 💶 💷 💸 💹 🤑 🪙: money emoji (not 💳, a card).
const MONEY_EMOJI = /[\u{1F4B0}-\u{1F4B2}\u{1F4B4}-\u{1F4B9}\u{1F911}\u{1FA99}]/u;
const PERCENT = /[%٪؉؊‰‱﹪％⁒]/u;
// Latin letters drawn like digits: tone two and five, ezh and yogh, r rotunda.
const DIGIT_LOOKALIKE = /[ƧƨƻƼƽƄƅƷʒȜȝꝚꝛ]/u;
const LETTER = /\p{L}/u;
const LATIN = /\p{Script=Latin}/u;

// Letters from other scripts that look like Latin letters or digits, folded for the skeleton.
const FOLD: Readonly<Record<string, string>> = {
  а: 'a',
  в: 'b',
  е: 'e',
  к: 'k',
  м: 'm',
  н: 'h',
  о: 'o',
  р: 'p',
  с: 'c',
  т: 't',
  у: 'y',
  х: 'x',
  і: 'i',
  ј: 'j',
  ѕ: 's',
  ԁ: 'd',
  һ: 'h',
  ӏ: 'l',
  ԛ: 'q',
  ԝ: 'w',
  ь: 'b',
  з: '3',
  А: 'A',
  В: 'B',
  Е: 'E',
  К: 'K',
  М: 'M',
  Н: 'H',
  О: 'O',
  Р: 'P',
  С: 'C',
  Т: 'T',
  У: 'Y',
  Х: 'X',
  І: 'I',
  Ј: 'J',
  Ѕ: 'S',
  З: '3',
  Ь: 'b',
  б: '6',
  α: 'a',
  β: 'b',
  ε: 'e',
  ι: 'i',
  κ: 'k',
  ν: 'v',
  ο: 'o',
  ρ: 'p',
  τ: 't',
  υ: 'u',
  χ: 'x',
  Α: 'A',
  Β: 'B',
  Ε: 'E',
  Ζ: 'Z',
  Η: 'H',
  Ι: 'I',
  Κ: 'K',
  Μ: 'M',
  Ν: 'N',
  Ο: 'O',
  Ρ: 'P',
  Τ: 'T',
  Υ: 'Y',
  Χ: 'X',
  Ƨ: '2',
  ƨ: '2',
  ƻ: '2',
  Ƽ: '5',
  ƽ: '5',
  Ƅ: '6',
  ƅ: '6',
  Ʒ: '3',
  ʒ: '3',
  Ȝ: '3',
  ȝ: '3',
  Ꝛ: '2',
  ꝛ: '2',
};
const FOLDABLE = new RegExp(`[${Object.keys(FOLD).join('')}]`, 'gu');

/** The text with marks and invisible characters gone, odd spaces closed and lookalikes folded. */
function skeleton(text: string): string {
  // Narrow spaces go first: NFKD would turn them into ordinary ones.
  return text
    .replace(/[^\P{Zs} \u00A0]/gu, '')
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

const UNITS = 'two|three|four|five|six|seven|eight|nine';
const TEENS = 'ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen';
const TENS = 'twent|thirt|fort|fift|sixt|sevent|eight|ninet';
const ORDINALS =
  'third(?![-\\s]*part(?:y|ies))|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|hundredth|thousandth|millionth|quarter';
const NUMBER_WORD_BODY = [
  // twenty, thirties, fortieth, thirtyish, fiftyfold, twenty-five, thirtyfive, ninety-ninth
  `(?:${TENS})(?:y(?:-?(?:one|${UNITS}|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)(?:s)?)?(?:ish|fold)?|ies|ieths?)`,
  // two, tens, fivefold, sevenish, dozens, hundreds
  `(?:${UNITS}|${TEENS}|zero|hundred|thousand|million|billion|trillion|dozen)(?:e?s|ish|fold)?`,
  // a third, fifths, a quarter (not "third-party")
  `(?:${ORDINALS})s?`,
  'half|halves|twice|thrice|triple[sd]?|quadruple[sd]?',
].join('|');
const NUMBER_WORD = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${NUMBER_WORD_BODY})(?![\\p{L}\\p{N}])`,
  'giu',
);

// Percentages and money slang state an amount on their own.
const PERCENT_WORD =
  /(?<![\p{L}\p{N}])(?:percent(?:age\s+points?)?|per\s*cents?|pct|per\s*mille|basis\s+points?|tenners?|fivers?|hund(?:y|ies)|c-notes?|k-?notes?)(?![\p{L}\p{N}])/giu;
// A currency name states an amount only with a quantity before it: "a few bucks", "one pound",
// "◊ dollars" (a slot), but not "prices are in US dollars" or "every cent".
const CURRENCY_NAME =
  /(?<![\p{L}\p{N}])(?:dollars?|cents?|bucks?|euros?|pounds?|pence|penny|pennies|quid|kronor|krona|kroner|krone|yen|yuan|francs?|rupees?|pesos?|bitcoins?|sats|dimes?|nickels?)(?![\p{L}\p{N}])/giu;
// Currency codes count only in capitals, and the krona's "kr" only in lower case, so "the EU and
// KR servers" or "try it all" are words.
const CURRENCY_CODE =
  /(?<![\p{L}\p{N}])(?:USD|EUR|GBP|SEK|NOK|DKK|CAD|AUD|NZD|JPY|CHF|CNY|INR|BRL|PLN|MXN|BTC|ETH|kr)(?![\p{L}\p{N}])/gu;
const QUANTITY_BEFORE = new RegExp(
  `(?:^|[^\\p{L}\\p{N}])(?:a|an|one|few|couple(?:\\s+of)?|some|several|many|◊|${NUMBER_WORD_BODY})\\s+(?:[\\p{L}-]+\\s+)?$`,
  'iu',
);

// ---------------------------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------------------------

// Endings that are not English words, so "example dot com" or "example . io" reads as a domain.
const PLAIN_TLDS =
  'com|net|org|gg|tv|io|xyz|ly|dev|biz|uk|se|de|eu|cc|ai|sh|fm|ru|ca|fr|nl|pl|jp|cn|br|au|es|ch|kr|gr|ro|cz|ua|vn|tk|ml|ga|cf|gq|icu|vip|xxx';
// Endings that are also words ("the red dot to show you're live"): a domain only when nothing
// but a path or the end of a sentence follows.
const WORD_TLDS =
  'to|so|me|co|us|app|link|live|shop|store|site|online|page|club|info|top|win|bet|games|stream|it|in|is|be|at|fun|art|lol|wtf';
const notWord = '(?![\\p{L}\\p{N}])';
const wordTldEnd = `(?:\\/|[.!?](?:\\s|$)|$)`;
const OBFUSCATED_DOT = new RegExp(
  [
    // example[.]com, example(dot)com, example {dot} com: any ending.
    `\\s*[\\[({<]\\s*(?:\\.|dot)\\s*[\\])}>]\\s*`,
    // example dot com, example DOT co/
    `\\s+dot\\s+(?=(?:${PLAIN_TLDS})${notWord}|(?:${WORD_TLDS})${wordTldEnd})`,
    // example . com, example .io
    `\\s+\\.\\s*(?=(?:${PLAIN_TLDS})${notWord})`,
  ].join('|'),
  'giu',
);
// example. com: in lower case only, since "Sale cleared. Net of fees" is a sentence; and not gg
// or tv, which follow a full stop in gamer copy ("Nice run. gg"), unless a path follows.
const AFTER_STOP = new RegExp(`\\.\\s+(?=(?:com|net|org|io|xyz)${notWord}|(?:gg|tv)\\/)`, 'gu');
// Dots a browser also reads as dots in a host name.
const OTHER_DOTS = /[。｡︒․]/gu;

const SCHEME_LINK = /\b[a-z][a-z0-9+.-]*:(?:\/\/)?[^\s<>"'`)\]]+/giu;
const LINK_SCHEMES =
  /^(?:https?|ftps?|file|mailto|javascript|data|vbscript|tel|sms|wss?|blob|intent|steam|discord|ircs?|magnet|chrome|about|view-source|sip|search-ms|ms-[a-z-]+|skype|callto|facetime|market|itms|zoommtg|slack|spotify|bitcoin|ethereum):/i;
const PROTOCOL_RELATIVE = /(?<![:\w])[/\\]{2}[^\s/\\<>"'`)\]]+/gu;
const LABEL_CHAR = '[\\p{L}\\p{M}\\p{N}_\\p{Extended_Pictographic}]';
const BARE_DOMAIN = new RegExp(
  `(?<![\\p{L}\\p{M}\\p{N}])(?:[\\p{L}\\p{N}_\\p{Extended_Pictographic}](?:(?:${LABEL_CHAR}|-)*${LABEL_CHAR})?\\.)+\\p{L}[\\p{L}\\p{M}\\p{N}-]*[\\p{L}\\p{M}\\p{N}](?![\\p{L}\\p{M}\\p{N}])`,
  'gu',
);

function isOurs(host: string, ours: readonly string[]): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');
  return ours.some((own) => name === own || name.endsWith(`.${own}`));
}

/** True for a mailto link whose every recipient is at one of our hosts, with nothing else. */
function isOurMailto(link: string, ours: readonly string[]): boolean {
  const rest = link.replace(/^mailto:/i, '');
  if (/[?#&/\\]/.test(rest)) return false;
  return rest.split(/[,;]/).every((address) => {
    const match = /^[^@\s,;]+@([a-z0-9.-]+)$/i.exec(address);
    return match !== null && isOurs(match[1] ?? '', ours);
  });
}

/** True for an https link to one of our hosts, with no credentials or backslash before its path. */
function isOurHttps(link: string, ours: readonly string[]): boolean {
  if (!/^https:\/\//i.test(link)) return false;
  const authority = link.slice('https://'.length).split(/[/?#]/, 1)[0] ?? '';
  if (/[@\\]/.test(authority)) return false;
  try {
    return isOurs(new URL(link).hostname, ours);
  } catch {
    return false;
  }
}

/** Every link in `text` that is not ours, as written. */
function foreignLinks(text: string, ours: readonly string[]): string[] {
  const found: string[] = [];
  let rest = '';
  let last = 0;
  for (const match of text.matchAll(SCHEME_LINK)) {
    const link = match[0];
    // "Note:", "Ps:" and "Website:evil.com" are not schemes; what follows the colon is still read.
    if (!LINK_SCHEMES.test(link) && !link.includes('//')) continue;
    rest += `${text.slice(last, match.index)} `;
    last = match.index + link.length;
    const ok = /^mailto:/i.test(link) ? isOurMailto(link, ours) : isOurHttps(link, ours);
    if (!ok) found.push(link);
  }
  rest += text.slice(last);
  for (const match of rest.matchAll(PROTOCOL_RELATIVE)) {
    const host = match[0].slice(2);
    if (!isOurs(host, ours)) found.push(match[0]);
  }
  for (const match of rest.matchAll(BARE_DOMAIN)) {
    const candidate = match[0].replace(/^[_-]+/, '');
    let host: string;
    try {
      host = new URL(`https://${candidate}`).hostname;
    } catch {
      found.push(candidate);
      continue;
    }
    if (!isOurs(host, ours)) found.push(candidate);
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

  const known = new Set(slotKeys(options.terms ?? agreedTerms));
  for (const joined of joinedSlots(draft)) report('joined_slot', joined);
  const outside = draft.replace(BRACED, (whole, inside: string) => {
    const key = slotKey(inside);
    if (!key) report('malformed_slot', whole);
    else if (!known.has(key)) report('unknown_slot', whole);
    // A slot reads as a word of its own; `joinedSlots` holds it to that.
    return ' ◊ ';
  });
  // A slot missing a brace is reported once and read as a slot, not as words or a domain.
  const text = outside.replace(/\{\{[^{}\s]*\}?|\{?[^{}\s]*\}\}|\{|\}/g, (fragment) => {
    report('malformed_slot', fragment);
    return ' ◊ ';
  });

  for (const char of text) {
    if ((LETTER.test(char) && !LATIN.test(char)) || DIGIT_LOOKALIKE.test(char)) {
      report('lookalike', char);
    }
  }

  for (const reading of [text, text.normalize('NFKC'), skeleton(text)]) {
    for (const char of reading) {
      if (DIGIT.test(char) || NUMBER_EMOJI.test(char)) report('digit', char);
      else if (CURRENCY.test(char) || MONEY_EMOJI.test(char)) report('currency_sign', char);
      else if (PERCENT.test(char)) report('percent_sign', char);
    }
    for (const match of reading.matchAll(NUMBER_WORD)) report('number_word', match[0]);
    for (const match of reading.matchAll(PERCENT_WORD)) report('money_word', match[0]);
    for (const pattern of [CURRENCY_NAME, CURRENCY_CODE]) {
      for (const match of reading.matchAll(pattern)) {
        if (QUANTITY_BEFORE.test(reading.slice(Math.max(0, match.index - 40), match.index))) {
          report('money_word', match[0]);
        }
      }
    }
    const linkText = reading
      .replace(OTHER_DOTS, '.')
      .replace(OBFUSCATED_DOT, '.')
      .replace(AFTER_STOP, '.');
    for (const link of foreignLinks(linkText, options.ourHosts)) report('link', link);
  }
  return problems;
}
