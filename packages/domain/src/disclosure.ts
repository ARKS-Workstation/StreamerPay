import { formatShare, type Terms } from '@sp/config';

/**
 * How a streamer says what they earn (plan 9.9, 12.8; Creator Terms 19 and 36.32). The text kit,
 * the guidelines at `/disclosure` and the chat replies take their words from here, so a streamer
 * finds the same line everywhere; a test holds the terms to them as well.
 */

/** The disclosure line that is true for this creator and game (Creator Terms 19.2). */
export const disclosureLine = (freeCopy: boolean): string =>
  freeCopy
    ? 'I earn a commission when you buy with my code, and I got this game for free.'
    : 'I earn a commission when you buy with my code.';

/** Where a sentence does not fit: right behind the code in a title or a chat message. */
export const SHORT_DISCLOSURE = '(I earn a commission)';

/** The word before the code on the in-game badge (design 8.4). */
export const BADGE_LABEL = 'Code';

/** The tag on the in-game badge (plan 9.6, P15; Creator Terms 21.2, Game Licence 10.3). */
export const BADGE_DISCLOSURE = 'AFFILIATE';

/** Shares of a sale as they are written: "30%". */
export interface WrittenShares {
  commission: string;
  referral: string;
}

/** The shares that these lines name, from the terms in force. */
export const writtenShares = (
  terms: Pick<Terms, 'creator_bps' | 'referral_bps'>,
): WrittenShares => ({
  commission: formatShare(terms.creator_bps),
  referral: formatShare(terms.referral_bps),
});

/** What goes with an invite link that others can read (Creator Terms 36.32). */
export const inviteDisclosure = ({ commission, referral }: WrittenShares): string =>
  `If you join with my link and people buy with your code, StreamerPay pays me ${referral} of each sale after sales tax and card fees. ` +
  `That does not reduce what you get, which is ${commission} of each sale after sales tax and card fees.`;

/**
 * What our own replies in a chat end with, where the streamer's bot speaks and not the streamer
 * (design 8.5, Creator Terms 21.5): behind their code, and behind their invite link.
 */
export const chatDisclosure = (name: string): string => `(${name} earns a commission)`;
export const chatInviteDisclosure = (name: string): string =>
  `(${name} earns a referral share, paid by us)`;

/** A line to paste for each thing there is to say, and for each place to write it. */
export type DisclosureLines = Record<
  'commission' | 'free' | 'invite' | 'title' | 'panel' | 'chat' | 'description',
  string
>;

/**
 * The guidelines' lines, with the code and the link to the creator's own page. Each has the
 * disclosure in the same place as the code (Creator Terms 19.3). A panel stays up for years, so
 * none names a game, a price or a discount.
 */
export function disclosureLines({
  code,
  link,
  shares,
}: {
  code: string;
  /** `https://streamerpay.example/c/maya` */
  link: string;
  shares: WrittenShares;
}): DisclosureLines {
  const commission = disclosureLine(false);
  return {
    commission,
    free: disclosureLine(true),
    invite: inviteDisclosure(shares),
    title: `code ${code} ${SHORT_DISCLOSURE}`,
    panel: `Use code ${code} for these games. ${commission}\n${link}`,
    // Read from a chat, a link is clearer without its scheme (design 8.5).
    chat: `Use code ${code} for these games: ${link.replace(/^https?:\/\//, '')} ${SHORT_DISCLOSURE}`,
    description: `Use code ${code} for this game. ${commission}\n${link}`,
  };
}
