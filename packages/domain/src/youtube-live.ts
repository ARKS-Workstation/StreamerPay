/**
 * Whether a YouTube video is a stream or a premiere that is on, or announced (plan 10.2). YouTube
 * tells nobody when one begins or ends, so such a video is looked at again until it is over.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** What YouTube says of a video's times. All are null for one that was only ever uploaded. */
export interface BroadcastFacts {
  /** YouTube's own mark; `none` too once a stream is over. */
  broadcast: 'none' | 'upcoming' | 'live';
  scheduledStartAt: Date | null;
  startedAt: Date | null;
  endedAt: Date | null;
}

export type BroadcastState = 'live' | 'upcoming';

/** After any notice, and around an announced time, a streamer may be live for so long (default). */
export const MAYBE_LIVE_HOURS = 3;

/** How often a video that is live, or about to be, is looked at (default). */
const CHECK_MINUTES = 5;

/**
 * Waiting rooms stand open for months, and some streams never begin. Further than this from its
 * announced time, before or after, a video is looked at once an hour.
 */
const NEAR_HOURS = 3;
const FAR_CHECK_MINUTES = 60;

/** From this long before its announced time, its streamer may be live already. */
const EARLY_MINUTES = 60;

/**
 * YouTube does not always put down when a stream ended. One that began, has no end and is no longer
 * marked as live counts as live for this long after its start: the longest one YouTube keeps.
 */
const WITHOUT_END_HOURS = 12;

/** What the video is at `at`; null when it is neither, or no longer. */
export function broadcastState(video: BroadcastFacts, at: Date): BroadcastState | null {
  if (video.endedAt) return null;
  if (video.broadcast === 'live') return 'live';
  if (video.startedAt) {
    return +at < +video.startedAt + WITHOUT_END_HOURS * HOUR ? 'live' : null;
  }
  return video.broadcast === 'upcoming' ? 'upcoming' : null;
}

/** When a video that is live or announced at `at` is to be looked at again. */
export function nextBroadcastCheck(video: BroadcastFacts, at: Date): Date {
  const { scheduledStartAt } = video;
  const near =
    broadcastState(video, at) === 'live' ||
    (scheduledStartAt !== null && Math.abs(+scheduledStartAt - +at) <= NEAR_HOURS * HOUR);
  return new Date(+at + (near ? CHECK_MINUTES : FAR_CHECK_MINUTES) * MINUTE);
}

/** Until when an announced video may have its streamer live; null while its time is not near. */
export function maybeLiveUntil(video: BroadcastFacts, at: Date): Date | null {
  const { scheduledStartAt } = video;
  if (broadcastState(video, at) !== 'upcoming' || !scheduledStartAt) return null;
  const until = new Date(+scheduledStartAt + MAYBE_LIVE_HOURS * HOUR);
  return +at >= +scheduledStartAt - EARLY_MINUTES * MINUTE && at < until ? until : null;
}
