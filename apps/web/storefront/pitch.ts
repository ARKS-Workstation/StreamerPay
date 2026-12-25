import { fillSlots, termSlotValues } from '@sp/emails';

/**
 * The money pitch (design 9.4, T20): "30% of each sale after sales tax and card fees", never "of
 * the price", with the horror game's per-sale example. Every figure is a slot filled from the
 * agreed terms (plan 11.5), so the page cannot drift from config. The game is named by its kind,
 * as E1 does, until its final name is set (O1, M1a.40).
 */
export const MONEY_PITCH =
  'Get {{creator_share}} of each sale after sales tax and card fees. On our horror game that’s about {{per_sale.horror}} a copy. Free to join.';

/** What a streamer gets by inviting another one, in one line (T17, T51, T52). */
export const INVITE_PITCH =
  'When someone buys with their code, we pay you {{referral_share}} of that sale after sales tax and card fees. It never comes out of what they earn.';

/** What the page of a streamer who can invite others says to them (plan 9.9). */
export const INVITED_PITCH =
  'Stream our games, get {{creator_share}} of each sale after sales tax and card fees.';

/** A pitch with its figures filled in. */
const filled = (pitch: string): string => fillSlots(pitch, termSlotValues());

export const moneyPitch = (): string => filled(MONEY_PITCH);
export const invitePitch = (): string => filled(INVITE_PITCH);
export const invitedPitch = (): string => filled(INVITED_PITCH);
