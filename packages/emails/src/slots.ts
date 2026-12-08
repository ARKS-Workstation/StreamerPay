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
  referral_share: {
    source: 'terms',
    perGame: false,
    means:
      "A referrer's share of each recruit's sale after sales tax and card fees (T17), such as 5%",
  },
  first_payout_min: {
    source: 'terms',
    perGame: false,
    means: 'The first payout minimum (T25)',
  },
  first_payout_min_age_days: {
    source: 'terms',
    perGame: false,
    means: 'How old a sale must be to count toward the first payout, in days (T25)',
  },
  first_payout_min_buyers: {
    source: 'terms',
    perGame: false,
    means: 'How many different buyers the first payout needs (T25)',
  },
  refund_window_days: {
    source: 'terms',
    perGame: false,
    means: 'The refund window in days (T22), when every game has the same one',
  },
  refund_max_play: {
    source: 'terms',
    perGame: false,
    means: 'The playtime that ends refunds (T22), such as 2 hours, when every game has the same',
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

/** A per-game term that every game shares, or null when they differ. */
function sharedByEveryGame<K extends 'refund_window_days' | 'refund_max_play_minutes'>(
  terms: Readonly<Terms>,
  key: K,
): number | null {
  const values = new Set(terms.games.map((game) => game[key]));
  return values.size === 1 ? ([...values][0] ?? null) : null;
}

/** Slots that exist only while every game shares the term behind them. */
const SHARED: Partial<Record<SlotName, 'refund_window_days' | 'refund_max_play_minutes'>> = {
  refund_window_days: 'refund_window_days',
  refund_max_play: 'refund_max_play_minutes',
};

/**
 * The slot keys a template may use under `terms`: every slot, each per-game one per game, and the
 * shared refund terms only while every game has the same value.
 */
export function slotKeys(terms: Readonly<Terms> = agreedTerms): string[] {
  return (Object.entries(SLOTS) as [SlotName, SlotDefinition][]).flatMap(([name, slot]) => {
    if (slot.perGame) return terms.games.map((game) => `${name}.${game.slug}`);
    const shared = SHARED[name];
    return shared && sharedByEveryGame(terms, shared) === null ? [] : [name];
  });
}

/** A template that cannot be filled: a malformed or unknown slot, or a slot with no value. */
export class SlotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlotError';
  }
}

/** The key of the slot inside `{{...}}`, or null if it is not well-formed. */
export function slotKey(inside: string): string | null {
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

// What may stand right before a slot: the start, a space or line break, an opening bracket or
// quote, an ellipsis, an em dash right after a word ("stream—{{x}}", not ": —{{x}}", which reads
// as a minus) or an emoji (not a multiplication or minus sign). And right after it: the end or a space, optionally
// after a unit (`{{x}}-day`, `{{x}}-sale`, `{{x}}-day-old`), a possessive and closing punctuation
// (`{{x}}.`, `{{x}}),`), or an em dash that does not lead to another slot. Anything else would
// join the slot's value to other text and make a figure that no ledger value or term holds:
// `{{a}}{{b}}` fills as `55`, `{{a}}k` as `5k`, `{{a}}.{{b}}` as `5.5`, `-{{a}}` as a debt.
const BEFORE_SLOT =
  /(?:^|[\s([\u{201C}\u{2018}"'\u{00AB}\u{2026}]|\p{L}\u{2014}|(?![\u{2716}\u{2715}\u{274C}\u{274E}\u{2795}-\u{2797}])\p{Extended_Pictographic}\u{FE0F}?)$/u;
const AFTER_SLOT =
  /^(?:-(?:day|hour|minute|week|month|year|sale|buyer|game|stream|step)s?(?:-old)?)?(?:['\u{2019}]s)?(?:\u{2014}(?!\{\{)|[.,!?;:)\]\u{201D}\u{2019}"'\u{00BB}\u{2026}]*(?:$|\s|\u{2014}(?!\{\{)))/u;

/**
 * Every slot in `template` that touches text it would join with: another slot, a letter, a digit,
 * a sign. Each is returned with the characters around it, as written.
 */
export function joinedSlots(template: string): string[] {
  const joined: string[] = [];
  for (const match of template.matchAll(BRACED)) {
    const start = match.index;
    const end = start + match[0].length;
    if (!BEFORE_SLOT.test(template.slice(0, start)) || !AFTER_SLOT.test(template.slice(end))) {
      joined.push(template.slice(Math.max(0, start - 2), Math.min(template.length, end + 2)));
    }
  }
  return joined;
}

/**
 * Fills every slot in `template` from `values`. Throws a `SlotError`, so nothing half-filled or
 * made up is ever sent, for a malformed slot, a stray brace, a slot with no value, or a slot
 * joined to the text around it (`joinedSlots`).
 */
export function fillSlots(template: string, values: SlotValues): string {
  if (/[{}]/.test(template.replace(BRACED, ''))) {
    throw new SlotError('the template has a stray brace');
  }
  const [joined] = joinedSlots(template);
  if (joined !== undefined)
    throw new SlotError(`a slot is joined to the text around it: ${joined}`);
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

/** Playtime in words: `2 hours`, `1 hour`, `90 minutes`. */
export function formatPlaytime(minutes: number): string {
  if (!Number.isInteger(minutes) || minutes <= 0) throw new RangeError('whole minutes, above 0');
  if (minutes % 60 !== 0) return `${minutes} minutes`;
  const hours = minutes / 60;
  return hours === 1 ? '1 hour' : `${hours} hours`;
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
    referral_share: formatShare(terms.referral_bps),
    first_payout_min: formatMoney(BigInt(terms.first_payout_min_cents)),
    first_payout_min_age_days: String(terms.first_payout_min_age_days),
    first_payout_min_buyers: String(terms.first_payout_min_buyers),
    payout_min: formatMoney(BigInt(terms.payout_min_cents)),
  };
  const windowDays = sharedByEveryGame(terms, 'refund_window_days');
  if (windowDays !== null) values.refund_window_days = String(windowDays);
  const maxPlay = sharedByEveryGame(terms, 'refund_max_play_minutes');
  if (maxPlay !== null) values.refund_max_play = formatPlaytime(maxPlay);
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
