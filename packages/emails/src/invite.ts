import { fillSlots, termSlotValues } from './slots';

/**
 * What a streamer gets by inviting another one, in one line (T17, T51, T52): the same on their
 * dashboard and in the emails that ask for it (plan 12.7). It promises no earnings.
 */
export const INVITE_PITCH =
  'When someone buys with their code, we pay you {{referral_share}} of that sale after sales tax and card fees. It never comes out of what they earn.';

export const invitePitch = (): string => fillSlots(INVITE_PITCH, termSlotValues());
