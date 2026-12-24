import { gamePath } from './game-links';

/**
 * The text kit (plan 9.9): what a streamer pastes where they show a game, with their code and link
 * already in it.
 *
 * Text that stands under a video stays there for years and nobody fills it in again, so it holds
 * nothing that a new price or discount would make untrue: "for less", never "10% off". The
 * disclosure comes before the link, where people see it without opening more (Creator Terms 19.3).
 */
export interface TextKit {
  /** The title of a stream or a video. "code MAYA" also tells us the stream is about our game (10.1). */
  title: string;
  description: string;
  /** The comment to pin under a video. */
  comment: string;
  disclosure: string;
}

/** The tags that tell the kit's links apart in the statistics (9.3). */
export const DESCRIPTION_TAG = 'youtube';
export const COMMENT_TAG = 'pinned';

/** The disclosure line that is true for this creator and game (Creator Terms 19.2). */
export const disclosureLine = (freeCopy: boolean): string =>
  freeCopy
    ? 'I earn a commission when you buy with my code, and I got this game for free.'
    : 'I earn a commission when you buy with my code.';

export function textKit({
  game,
  code,
  origin,
  preLaunch,
  cheaper,
  freeCopy,
}: {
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
}): TextKit {
  const disclosure = disclosureLine(freeCopy);
  const offer = preLaunch
    ? `Get an email when ${game.title} is out, and use code ${code}.`
    : `Get ${game.title}${cheaper ? ' for less' : ''} with code ${code}.`;
  const link = (tag: string) => `${origin}${gamePath(game.slug, { code, tag })}`;
  return {
    title: `${game.title} ep. 1 | code ${code}`,
    description: `${offer} ${disclosure}\n${link(DESCRIPTION_TAG)}`,
    comment: `Want to play it too? ${offer} ${disclosure}\n${link(COMMENT_TAG)}`,
    disclosure,
  };
}
