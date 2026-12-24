import { gamesNamed, type StreamGame } from './stream-match';

/**
 * Whether a YouTube video is about one of our games (plan 10.2): its title, its description or its
 * tags name one, by the names the founders gave to look for (`games.stream_names`). Of any other
 * video nothing may be stored (10.6). The streamer's code alone does not count here: it may stand in
 * the description of every video they make.
 */

export interface VideoWords {
  title: string;
  description: string;
  tags: readonly string[];
}

export type VideoSignal = 'title' | 'description' | 'tags';

/** One place that names one of our games. */
export interface VideoReason {
  by: VideoSignal;
  game: string;
}

export interface VideoMatch {
  /** The slug of the game: the first the title names, else the description, else the tags. */
  game: string;
  reasons: VideoReason[];
}

/** Which of our games a video names, and where; null when it names none. */
export function matchVideo(
  { title, description, tags }: VideoWords,
  games: readonly Pick<StreamGame, 'slug' | 'streamNames'>[],
): VideoMatch | null {
  // Line by line and tag by tag: what ends one and begins the next is no name.
  const named = (texts: readonly string[]) => [
    ...new Set(texts.flatMap((text) => gamesNamed(text, games))),
  ];
  const reasons = (
    [
      ['title', [title]],
      ['description', description.split(/[\r\n]+/)],
      ['tags', tags],
    ] as const
  ).flatMap(([by, texts]) => named(texts).map((game): VideoReason => ({ by, game })));
  const [first] = reasons;
  return first ? { game: first.game, reasons } : null;
}
