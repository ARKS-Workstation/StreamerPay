import { SERIES_STALL } from '@sp/config';

/**
 * When a streamer's series of one of our games has come to a stop (plan 11.4, P24): two streams or
 * videos of it, or one in which they came to its last chapter, and then nothing about our games for
 * 14 days, or for twice as long as they usually leave between two days with something.
 */

const DAY = 86_400_000;

/** A stream or a video of a streamer's that is about our games. */
export interface TrackedContent {
  /** Our own ID of it. */
  id: string;
  /** The slug of its game; null when we only know that it is about one of ours. */
  game: string | null;
  /** When the stream began, or the video came out. */
  at: Date;
  /** Null while the stream is on. A video is over as it comes out. */
  endedAt: Date | null;
  /** They came to the last chapter of the game in it. */
  lastChapter: boolean;
}

/** A series that is over, as far as we can tell. */
export interface SeriesStall {
  game: string;
  /** The last thing that they had about our games, whichever it was about. */
  lastId: string;
  lastAt: Date;
  /** Since when we take it for over. */
  since: Date;
}

/** Days that they usually leave between two days with something: the middle of all such gaps. */
function usualGap(content: readonly TrackedContent[]): number {
  const days = [...new Set(content.map(({ at }) => Math.floor(at.getTime() / DAY)))].sort(
    (a, b) => a - b,
  );
  const gaps = days.slice(1).map((day, i) => day - (days[i] ?? day));
  gaps.sort((a, b) => a - b);
  const middle = gaps.length / 2;
  const [low = 0, high = low] = gaps.slice(Math.ceil(middle) - 1, Math.floor(middle) + 1);
  return gaps.length === 0 ? 0 : (low + high) / 2;
}

/**
 * The series of theirs that came to a stop, if one did or is about to: `since` says when. The game
 * is the one they had a series of most recently. Null while they are on, or without a series.
 */
export function seriesStall(content: readonly TrackedContent[]): SeriesStall | null {
  const times = new Map<string, number>();
  let last: { id: string; endedAt: Date } | null = null;
  let series: { game: string; at: Date } | null = null;
  for (const { id, game, at, endedAt, lastChapter } of [...content].sort((a, b) => +a.at - +b.at)) {
    if (!endedAt) return null;
    if (!last || endedAt >= last.endedAt) last = { id, endedAt };
    if (game === null) continue;
    const before = times.get(game) ?? 0;
    times.set(game, lastChapter ? Math.max(before + 1, SERIES_STALL.contents) : before + 1);
    if ((times.get(game) ?? 0) >= SERIES_STALL.contents) series = { game, at };
  }
  if (!last || !series) return null;
  const quietDays = Math.max(SERIES_STALL.quietDays, SERIES_STALL.usualGaps * usualGap(content));
  return {
    game: series.game,
    lastId: last.id,
    lastAt: last.endedAt,
    since: new Date(last.endedAt.getTime() + quietDays * DAY),
  };
}
