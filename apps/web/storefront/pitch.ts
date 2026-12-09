import { fillSlots, termSlotValues } from '@sp/emails';

/**
 * The money pitch (design 9.4, T20): "30% of each sale after sales tax and card fees", never "of
 * the price", with the horror game's per-sale example. Every figure is a slot filled from the
 * agreed terms (plan 11.5), so the page cannot drift from config. The game is named by its kind,
 * as E1 does, until its final name is set (O1, M1a.40).
 */
export const MONEY_PITCH =
  'Get {{creator_share}} of each sale after sales tax and card fees. On our horror game that’s about {{per_sale.horror}} a copy. Free to join.';

/** The pitch with its figures filled in. */
export function moneyPitch(): string {
  return fillSlots(MONEY_PITCH, termSlotValues());
}
