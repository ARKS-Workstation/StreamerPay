import { formatMoney } from '@sp/ui/format';

import type { VariantText } from '../lead-drafts';
import {
  STALL_LEADS,
  type NO_SALE_SLOTS,
  type STALL_MONEY_SLOTS,
  type STALL_SLOTS,
} from '../nudge-drafts';
import { termSlotValues, type SlotValues } from '../slots';
import { paragraphsOf } from './lead-note';
import type { NudgeWords } from './nudge';

type Wording = Omit<VariantText, 'step'> & { signature: string };

/** What an email about a series that stopped says beside its wording (plan 11.4, P24). */
export interface StallFacts {
  /** What the game of the series is called, and the one that could be next. */
  game: string;
  nextGame: string;
  /** What the series has brought them, from the ledger. */
  sales: number;
  cents: bigint;
}

/** What its slots fill with. There is no sum to speak of while nothing has come of the series. */
export function stallValues({ game, nextGame, sales, cents }: StallFacts): SlotValues {
  const own: Record<(typeof STALL_SLOTS)[number], string> = { game, next_game: nextGame };
  const money: Record<(typeof STALL_MONEY_SLOTS)[number], string> = {
    series_earnings: formatMoney(cents, { plain: true }),
    series_sales: `${sales} ${sales === 1 ? 'sale' : 'sales'}`,
  };
  return { ...termSlotValues(), ...own, ...(cents > 0n ? money : {}) };
}

/** What stands under both emails: the text to paste, and the way to the rest. */
const under = (wording: Wording, text: string, origin: string) => ({
  subject: wording.subject,
  preheader: wording.preheader,
  paragraphs: paragraphsOf(wording.body),
  paste: text,
  button: { label: 'Open your dashboard', href: `${origin}/dashboard` },
  signature: wording.signature,
});

/**
 * The email about a series that stopped, as a Note: it leads with what it has brought them, or with
 * the next game when that is nothing. `text` is the next game's, with their link.
 */
export const stallWords = (
  wording: Wording,
  { text, ...facts }: StallFacts & { text: string },
  { origin }: { origin: string },
): NudgeWords => ({
  ...(facts.cents > 0n
    ? { leadsWith: 'money', leadSlot: STALL_LEADS.sold }
    : { leadsWith: 'opportunity', leadSlot: STALL_LEADS.next }),
  ...under(wording, text, origin),
  values: stallValues(facts),
});

/** On how many of somebody's last streams and videos we saw their link work. */
export interface LinkCheck {
  checked: number;
  working: number;
}

/** What the slot of the email after three streams without a sale fills with: a sentence. */
export function noSaleValues({ checked, working }: LinkCheck): SlotValues {
  const latest = `your last ${checked} streams and videos`;
  const own: Record<(typeof NO_SALE_SLOTS)[number], string> = {
    link_check:
      working === 0
        ? `We haven’t seen your link work on ${latest}.`
        : `Your link worked on ${working === checked ? 'each' : working} of ${latest}.`,
  };
  return { ...termSlotValues(), ...own };
}

/** The email after three streams without a sale, as a Note: it leads with the text to paste. */
export const noSaleWords = (
  wording: Wording,
  { text, ...check }: LinkCheck & { text: string },
  { origin }: { origin: string },
): NudgeWords => ({
  leadsWith: 'fix',
  ...under(wording, text, origin),
  values: noSaleValues(check),
});
