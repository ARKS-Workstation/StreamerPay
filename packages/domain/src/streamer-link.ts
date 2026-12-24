import { readCreatorCode, readTrackingTag } from './applied-code';
import { CODE_PARAM, creatorHandleOf, gameSlugOf, TAG_PARAM } from './game-links';

/**
 * A link to our site that sells for a streamer (plan T10, 9.9): a game's page with their code, or
 * their own page. This is the one place that says what such a link is. The store applies the code
 * of a link somebody opens by it, and the check of the links under a video goes by it too (10.2).
 */
export interface StreamerLink {
  /** The game whose page it opens; null for the streamer's own page. */
  gameSlug: string | null;
  /** The code it brings there, in capitals; null for the streamer's own page. */
  code: string | null;
  /** Whose own page it opens; null for a game's. */
  handle: string | null;
  /** Its `&s=` tag. */
  tag: string | null;
}

/** Reads an address on our site; null when it is no streamer's link. */
export function readStreamerLink({ pathname, searchParams }: URL): StreamerLink | null {
  // Written twice, a parameter says nothing.
  const only = (name: string) => {
    const values = searchParams.getAll(name);
    return values.length === 1 ? values[0] : null;
  };
  const gameSlug = gameSlugOf(pathname);
  const handle = creatorHandleOf(pathname);
  const code = gameSlug ? readCreatorCode(only(CODE_PARAM)) : null;
  if (!code && !handle) return null;
  return { gameSlug, code, handle, tag: readTrackingTag(only(TAG_PARAM)) };
}

/** What a streamer's links are known by. */
export interface LinkedStreamer {
  /** All of their codes, in capitals. */
  codes: readonly string[];
  handle: string;
}

/**
 * Whether a link sells for this streamer. One to a game that is not among `games`, the slugs of
 * ours, opens no page to buy it on.
 */
export function isLinkOf(
  { gameSlug, code, handle }: StreamerLink,
  streamer: LinkedStreamer,
  games: readonly string[],
): boolean {
  if (gameSlug === null || code === null) return handle === streamer.handle;
  return streamer.codes.includes(code) && games.includes(gameSlug);
}
