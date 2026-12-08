import {
  CARD_FEE_ESTIMATE,
  perSaleExample,
  terms as agreedTerms,
  type CardFeeEstimate,
  type Terms,
} from '@sp/config';
import { formatDate, formatMoney } from '@sp/ui/format';

/**
 * Numbers come only from the ledger (plan 11.5, T32): a message's template names figures with
 * slots such as `{{per_sale.horror}}` or `{{pending_total}}`, and a filler puts in values computed
 * from the ledger and the terms in force. Whoever writes a template, a founder or the model, writes
 * slot names, never figures; `checkDraft` holds every draft to that before anyone can approve it.
 */

/** Where a slot's value comes from. */
export type SlotSource = 'terms' | 'ledger' | 'recipient';

interface SlotDefinition {
  source: SlotSource;
  /** True for a slot that names a game: `{{per_sale.horror}}`. */
  perGame: boolean;
  /** What it says, for whoever writes a template. */
  means: string;
}

/** Every slot a template may use. */
export const SLOTS = {
  creator_share: {
    source: 'terms',
    perGame: false,
    means: "The streamer's share of N (T16), such as 30%",
  },
  boost_share: {
    source: 'terms',
    perGame: false,
    means: 'The share during the launch boost (T18), such as 50%',
  },
  boost_sales: {
    source: 'terms',
    perGame: false,
    means: 'How many first sales get the boost (T18)',
  },
  code_discount: {
    source: 'terms',
    perGame: false,
    means: 'What a creator code takes off the price (T9), such as 10%',
  },
  first_payout_min: {
    source: 'terms',
    perGame: false,
    means: 'The first payout minimum (T25)',
  },
  payout_min: { source: 'terms', perGame: false, means: 'The minimum for later payouts (T26)' },
  price: { source: 'terms', perGame: true, means: "A game's list price (T5)" },
  price_with_code: {
    source: 'terms',
    perGame: true,
    means: 'What a buyer pays with a creator code',
  },
  per_sale: {
    source: 'terms',
    perGame: true,
    means: "The streamer's share of one coded sale, with the card fee estimated (plan 5.4)",
  },
  per_sale_boosted: {
    source: 'terms',
    perGame: true,
    means: 'The same sale during the launch boost',
  },
  pending_total: {
    source: 'ledger',
    perGame: false,
    means: "The streamer's money still inside its refund window (plan 5.6)",
  },
  sales_count: {
    source: 'ledger',
    perGame: false,
    means: "The streamer's credited sales, less those refunded in full",
  },
  form_date: {
    source: 'recipient',
    perGame: false,
    means: 'When a lead filled in the form (plan 11.2)',
  },
} as const satisfies Record<string, SlotDefinition>;

export type SlotName = keyof typeof SLOTS;

/** Values by slot key: `per_sale.horror`, `pending_total`. Each is display text. */
export type SlotValues = Readonly<Record<string, string>>;

/** A well-formed slot: `{{name}}` or `{{name.game}}`, spaces inside the braces allowed. */
const SLOT = /^\s*([a-z][a-z0-9_]*)(?:\.([a-z][a-z0-9-]*))?\s*$/;

/** Anything between double braces, well-formed or not. */
const BRACED = /\{\{([^{}]*)\}\}/g;

/** The slot keys a template may use under `terms`: every slot, and each per-game one per game. */
export function slotKeys(terms: Readonly<Terms> = agreedTerms): string[] {
  return Object.entries(SLOTS).flatMap(([name, slot]) =>
    slot.perGame ? terms.games.map((game) => `${name}.${game.slug}`) : [name],
  );
}

/** A template that cannot be filled: a malformed or unknown slot, or a slot with no value. */
export class SlotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlotError';
  }
}

/** The key of the slot inside `{{...}}`, or null if it is not well-formed. */
function slotKey(inside: string): string | null {
  const match = SLOT.exec(inside);
  if (!match) return null;
  return match[2] ? `${match[1]}.${match[2]}` : (match[1] ?? null);
}

/** The slot keys a template uses, in order of first use. */
export function slotsIn(template: string): string[] {
  const keys = new Set<string>();
  for (const match of template.matchAll(BRACED)) {
    const key = slotKey(match[1] ?? '');
    if (key) keys.add(key);
  }
  return [...keys];
}

/**
 * Fills every slot in `template` from `values`. Throws a `SlotError`, so nothing half-filled is
 * ever sent, for a malformed slot, a stray brace, or a slot with no value.
 */
export function fillSlots(template: string, values: SlotValues): string {
  if (/[{}]/.test(template.replace(BRACED, ''))) {
    throw new SlotError('the template has a stray brace');
  }
  return template.replace(BRACED, (_whole, inside: string) => {
    const key = slotKey(inside);
    if (!key) throw new SlotError(`{{${inside}}} is not a slot`);
    // Own values only: `{{constructor}}` must not reach Object.prototype.
    const value = Object.hasOwn(values, key) ? values[key] : undefined;
    if (typeof value !== 'string') throw new SlotError(`no value for {{${key}}}`);
    return value;
  });
}

/** A share in basis points as a percentage: 3000 is `30%`, 250 is `2.5%`. */
export function formatShare(bps: number): string {
  if (!Number.isInteger(bps) || bps < 0) throw new RangeError('a share is whole basis points');
  const whole = Math.trunc(bps / 100);
  const fraction = String(bps % 100)
    .padStart(2, '0')
    .replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}%` : `${whole}%`;
}

/** The values of every `terms` slot: shares, minimums, prices and per-sale examples. */
export function termSlotValues(
  terms: Readonly<Terms> = agreedTerms,
  estimate: Readonly<CardFeeEstimate> = CARD_FEE_ESTIMATE,
): SlotValues {
  const values: Record<string, string> = {
    creator_share: formatShare(terms.creator_bps),
    boost_share: formatShare(terms.boost_creator_bps),
    boost_sales: String(terms.boost_sales),
    code_discount: formatShare(terms.code_discount_bps),
    first_payout_min: formatMoney(BigInt(terms.first_payout_min_cents)),
    payout_min: formatMoney(BigInt(terms.payout_min_cents)),
  };
  for (const game of terms.games) {
    const example = perSaleExample(game.slug, terms, estimate);
    values[`price.${game.slug}`] = formatMoney(example.listPriceCents);
    values[`price_with_code.${game.slug}`] = formatMoney(example.buyerPaysCents);
    values[`per_sale.${game.slug}`] = formatMoney(example.streamerCents);
    values[`per_sale_boosted.${game.slug}`] = formatMoney(example.boostedCents);
  }
  return values;
}

/** A streamer's figures from the ledger (`creatorLedgerFigures` in @sp/db). */
export interface LedgerFigures {
  pendingCents: bigint;
  salesCount: number;
}

/** The values of the `ledger` slots. Plain text, as email text parts and chat need. */
export function ledgerSlotValues(figures: LedgerFigures): SlotValues {
  return {
    pending_total: formatMoney(figures.pendingCents, { plain: true }),
    sales_count: String(figures.salesCount),
  };
}

/** The values of the `recipient` slots that apply: a lead's form date, as a calendar date. */
export function recipientSlotValues(recipient: { formDate?: Date | null; now?: Date }): SlotValues {
  if (!recipient.formDate) return {};
  return {
    form_date: formatDate(recipient.formDate, {
      locale: 'en-US',
      // A form date is a calendar date, stored without a time: read it in UTC.
      timeZone: 'UTC',
      ...(recipient.now ? { now: recipient.now } : {}),
    }),
  };
}

// ---------------------------------------------------------------------------------------------
// The draft validator (plan 11.5, AT-48)
// ---------------------------------------------------------------------------------------------

export type DraftProblemKind =
  | 'digit'
  | 'currency_sign'
  | 'percent_sign'
  | 'number_word'
  | 'money_word'
  | 'link'
  | 'unknown_slot'
  | 'malformed_slot'
  | 'hidden_character';

export interface DraftProblem {
  kind: DraftProblemKind;
  /** The text that broke the rule, as written. */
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

// Characters that can hide or reorder text (zero-width spaces, bidi overrides), control
// characters other than line breaks and tabs, private-use and unassigned code points.
const HIDDEN = /[\p{Cf}\p{Co}\p{Cn}]|[^\P{Cc}\n\r\t]/u;
const DIGIT = /\p{N}/u;
const CURRENCY = /\p{Sc}/u;
const PERCENT = /[%٪‰‱﹪％]/u;
// Figures written out: an AI that may not write `30` may not write `thirty` either.
const NUMBER_WORDS = [
  'zero',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
  'hundred',
  'hundreds',
  'thousand',
  'thousands',
  'million',
  'millions',
  'billion',
  'billions',
  'dozen',
  'dozens',
  'half',
];
const MONEY_WORDS = [
  'percent',
  'per cent',
  'pct',
  'dollar',
  'dollars',
  'cent',
  'cents',
  'buck',
  'bucks',
  'usd',
  'eur',
  'euro',
  'euros',
  'gbp',
  'sek',
  'kr',
];
const wordsPattern = (words: readonly string[]) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${words.join('|').replace(/ /g, '\\s+')})(?![\\p{L}\\p{N}])`,
    'giu',
  );
const NUMBER_WORD = wordsPattern(NUMBER_WORDS);
const MONEY_WORD = wordsPattern(MONEY_WORDS);

// Common top-level domains, for links written as `example dot com`.
const TLDS =
  'com|net|org|gg|tv|io|co|me|app|dev|ly|xyz|link|info|biz|us|uk|se|de|eu|live|shop|store|site|online|to|cc|ai|so|sh|fm|page|club';
const OBFUSCATED_DOT = new RegExp(
  `\\s*(?:[\\[({<]\\s*(?:\\.|dot)\\s*[\\])}>]|\\s+dot\\s+(?=(?:${TLDS})(?![\\p{L}\\p{N}])))\\s*`,
  'giu',
);
// A dot with spaces around it, before a lowercase domain ending that is rarely a word at the
// start of a sentence: `example . com`.
const SPACED_DOT = /(?:\s+\.\s*|\s*\.\s+)(?=(?:com|net|org|gg|io|tv|xyz|ly)(?![\p{L}\p{N}]))/gu;
// Dots a browser also reads as dots in a host name.
const OTHER_DOTS = /[。｡︒․]/gu;
// A scheme followed by anything (`https://`, `mailto:`, `javascript:`), `//host`, `www.`, or a
// bare domain such as `example.com`.
const SCHEME_LINK = /\b[a-z][a-z0-9+.-]*:(?:\/\/)?[^\s<>"'`)\]]+/giu;
const PROTOCOL_RELATIVE = /(?<![:\w])\/\/[^\s/<>"'`)\]]+/gu;
const BARE_DOMAIN =
  /(?<![\p{L}\p{N}._-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}][\p{L}\p{N}-]*[\p{L}\p{N}](?![\p{L}\p{N}-])/gu;
// Schemes that are not links in prose: `note: ...`, `ps: ...` have no `//` and are words.
const LINK_SCHEMES =
  /^(?:https?|ftp|ftps|file|mailto|javascript|data|vbscript|tel|sms|ws|wss|blob|intent|steam|discord|irc|ircs|magnet|chrome|about|view-source):/i;

function isOurs(host: string, ours: readonly string[]): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');
  return ours.some((own) => name === own || name.endsWith(`.${own}`));
}

/** Every link in `text` that is not an https link to one of `ours`. */
function foreignLinks(text: string, ours: readonly string[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const report = (link: string) => {
    if (!seen.has(link)) {
      seen.add(link);
      found.push(link);
    }
  };

  for (const match of text.matchAll(SCHEME_LINK)) {
    const link = match[0];
    if (!LINK_SCHEMES.test(link) && !link.includes('//')) continue;
    // Mail to one of our own addresses is ours.
    const mailto = /^mailto:[^@\s]+@([^?\s]+)$/i.exec(link);
    if (mailto && isOurs(mailto[1] ?? '', ours)) continue;
    if (!/^https:\/\//i.test(link)) {
      report(link);
      continue;
    }
    let host: string;
    try {
      host = new URL(link).hostname;
    } catch {
      report(link);
      continue;
    }
    if (!isOurs(host, ours)) report(link);
  }
  // Scheme links are judged above; take them out so their hosts are not judged twice.
  const rest = text.replace(SCHEME_LINK, ' ');
  for (const match of rest.matchAll(PROTOCOL_RELATIVE)) {
    const host = match[0].slice(2);
    if (!isOurs(host, ours)) report(match[0]);
  }
  for (const match of rest.matchAll(BARE_DOMAIN)) {
    const candidate = match[0];
    let host: string;
    try {
      host = new URL(`https://${candidate}`).hostname;
    } catch {
      report(candidate);
      continue;
    }
    if (!isOurs(host, ours)) report(candidate);
  }
  return found;
}

/**
 * Checks a draft (a subject or a body, as a founder or the model wrote it) against plan 11.5:
 * - slots only where they are well-formed and known (`{{per_sale.horror}}`, not `{{per_sale}}`);
 * - outside the slots, no digit (in any script, superscripts and fractions included), no currency
 *   sign, no percent sign, and no figure written out (`thirty`, `percent`, `dollars`);
 * - no link but an https link to our own hosts, however it is written (`example dot com`,
 *   `example[.]com`, a fullwidth dot, `//example.com`, `javascript:`);
 * - no characters that hide or reorder text.
 * The text is also read in its compatibility form (NFKC), so a fullwidth `３０％` counts as `30%`.
 * An empty list means the draft passes.
 */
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

  for (const char of draft) if (HIDDEN.test(char)) report('hidden_character', char);

  const known = new Set(slotKeys(options.terms ?? agreedTerms));
  const outside = draft.replace(BRACED, (whole, inside: string) => {
    const key = slotKey(inside);
    if (!key) report('malformed_slot', whole);
    else if (!known.has(key)) report('unknown_slot', whole);
    // A slot reads as a word in its sentence, never joined to the text around it.
    return ' ◊ ';
  });
  const stray = outside.match(/\{\{?|\}\}?/g);
  for (const brace of stray ?? []) report('malformed_slot', brace);

  for (const text of [outside, outside.normalize('NFKC')]) {
    for (const char of text) {
      if (DIGIT.test(char)) report('digit', char);
      else if (CURRENCY.test(char)) report('currency_sign', char);
      else if (PERCENT.test(char)) report('percent_sign', char);
    }
    for (const match of text.matchAll(NUMBER_WORD)) report('number_word', match[0]);
    for (const match of text.matchAll(MONEY_WORD)) report('money_word', match[0]);
    // Read links with their obfuscated dots put back.
    const linkText = text
      .replace(OTHER_DOTS, '.')
      .replace(OBFUSCATED_DOT, '.')
      .replace(SPACED_DOT, '.');
    for (const link of foreignLinks(linkText, options.ourHosts)) report('link', link);
  }
  return problems;
}
