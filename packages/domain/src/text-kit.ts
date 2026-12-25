import type { Terms } from '@sp/config';

import {
  disclosureLine,
  inviteDisclosure,
  SHORT_DISCLOSURE,
  writtenShares,
  type WrittenShares,
} from './disclosure';
import { gamePath } from './game-links';

/**
 * The text kit (plan 9.9): what a streamer pastes where they show a game, with their code and link
 * already in it.
 *
 * Text that stands under a video stays there for years and nobody fills it in again, so it holds
 * nothing that a new price or discount would make untrue: "for less", never "10% off". The
 * disclosure stands wherever the code does: in the title in its short form, and in the longer texts
 * before the link, where people see it without opening more (Creator Terms 19.3).
 */
export interface TextKit {
  /** The title of a stream or a video. "code MAYA" also tells us the stream is about our game (10.1). */
  title: string;
  description: string;
  /** The comment to pin under a video. */
  comment: string;
  disclosure: string;
  /**
   * What stands under the picture of a Twitch panel, and where a click on the picture leads. A panel
   * stays up through a launch, so these words are true before and after it.
   */
  panel: string;
  panelLink: string;
}

/** The tags that tell the kit's links apart in the statistics (9.3). */
export const DESCRIPTION_TAG = 'youtube';
export const COMMENT_TAG = 'pinned';
export const PANEL_TAG = 'panel';

/** What a text to paste is written for. */
export interface TextKitFor {
  game: { slug: string; title: string };
  code: string;
  /** Our own address, `https://streamerpay.example`. */
  origin: string;
  /** Nobody can buy it yet: the link leads to the notify-me form. */
  preLaunch: boolean;
  /** A code takes something off the price. */
  cheaper: boolean;
  /** The creator plays a copy we gave them. */
  freeCopy: boolean;
}

/**
 * The code, the disclosure and the link with `tag`, which says where it was pasted: a place, or the
 * ID of one stream or video (plan 10.4).
 */
export function offerText(kit: TextKitFor, tag: string): string {
  const { game, code, preLaunch, cheaper, freeCopy } = kit;
  const offer = preLaunch
    ? `Get an email when ${game.title} is out, and use code ${code}.`
    : `Get ${game.title}${cheaper ? ' for less' : ''} with code ${code}.`;
  return `${offer} ${disclosureLine(freeCopy)}\n${taggedLink(kit, tag)}`;
}

const taggedLink = (
  { game, code, origin }: Pick<TextKitFor, 'game' | 'code' | 'origin'>,
  tag: string,
): string => `${origin}${gamePath(game.slug, { code, tag })}`;

export const textKit = (kit: TextKitFor): TextKit => ({
  title: `${kit.game.title} ep. 1 | code ${kit.code} ${SHORT_DISCLOSURE}`,
  description: offerText(kit, DESCRIPTION_TAG),
  comment: `Want to play it too? ${offerText(kit, COMMENT_TAG)}`,
  disclosure: disclosureLine(kit.freeCopy),
  panel: `Use code ${kit.code} for ${kit.game.title}. ${disclosureLine(kit.freeCopy)}\n${taggedLink(kit, PANEL_TAG)}`,
  panelLink: taggedLink(kit, PANEL_TAG),
});

/**
 * A message to send with an invite link (plan 12.7): what it is, the link, and what both of them
 * get, in the words of the terms (Creator Terms 36.32). It says nothing of how much that will be
 * (36.33).
 */
export const inviteMessage = ({ link, shares }: { link: string; shares: WrittenShares }): string =>
  'Hey, do you know StreamerPay? You play their games, and when a viewer buys one with your code you earn a commission. ' +
  `Joining is free, and this is my invite link:\n${link}\n\n${inviteDisclosure(shares)}`;

/** What a creator invites another streamer with (plan 12.7). */
export interface InviteTexts {
  link: string;
  /** To send with it, the link already in it. */
  message: string;
  /** What goes with the link wherever others can read it (Creator Terms 36.32). */
  disclosure: string;
}

/** Those texts for one invite link, with the shares of the terms in force. */
export function inviteTexts(
  link: string,
  terms: Pick<Terms, 'creator_bps' | 'referral_bps'>,
): InviteTexts {
  const shares = writtenShares(terms);
  return { link, message: inviteMessage({ link, shares }), disclosure: inviteDisclosure(shares) };
}
