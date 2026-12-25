import { SHORT_MAX_SECONDS, YOUTUBE_REFRESH_DAYS } from '@sp/config';

import { broadcastState, type BroadcastFacts } from './youtube-live';

/**
 * The links under our videos (plan 10.2, 10.4, 10.5): which there are, whether a video may be a
 * Short, whose links cannot be pressed, and when a description is looked at again.
 */

// ---------------------------------------------------------------------------------------------
// The links in a description
// ---------------------------------------------------------------------------------------------

/**
 * What YouTube makes a link of: `https://` and what follows it, as far as addresses are written.
 * An address without it, `streamerpay.example/c/maya`, stays text that nobody can press.
 */
const LINK = /https?:\/\/[\w~#@!$&()*+,;=:%/?.-]+/gi;

/** Without the punctuation of the sentence it stands in, or a bracket it did not open itself. */
function withoutTail(link: string): string {
  let unopened = link.split(')').length - link.split('(').length;
  let end = link.length;
  for (; end > 0; end -= 1) {
    const last = link.charAt(end - 1);
    if (last === ')' && unopened > 0) unopened -= 1;
    else if (!'.,;:!?*'.includes(last)) break;
  }
  return link.slice(0, end);
}

/** The links of a text, each once, in the order they stand there. */
export const linksIn = (text: string): string[] => [
  ...new Set((text.match(LINK) ?? []).map(withoutTail)),
];

// ---------------------------------------------------------------------------------------------
// Shorts
// ---------------------------------------------------------------------------------------------

/**
 * Whether a video may be a Short (P19): it is short enough, and no stream or premiere that is not
 * over. Null while YouTube does not say how long it is. Its page on YouTube has the last word.
 */
export function mayBeShort(
  video: BroadcastFacts & { durationSeconds: number | null },
  at: Date,
): boolean | null {
  if (broadcastState(video, at) !== null) return false;
  if (video.durationSeconds === null) return null;
  // YouTube gives whole seconds, so one of just three minutes may read a second longer.
  return video.durationSeconds <= SHORT_MAX_SECONDS + 1;
}

// ---------------------------------------------------------------------------------------------
// One look after another
// ---------------------------------------------------------------------------------------------

/** `videos.link_status`. `fixed` is a link that works after one was missing (plan 10.4). */
export type LinkStatus = 'unknown' | 'ok' | 'missing' | 'fixed';

/** What a streamer hears of the link on a stream or a video of theirs (design 7.2 Content row). */
export type LinkHealth = 'working' | 'missing' | 'checking' | 'code_only';

/**
 * `looking` says that its description is due to be looked at again. A link that has worked works
 * until a look says otherwise; on a Short none does, so its code has to (10.5).
 */
export function linkHealth(link: {
  status: LinkStatus;
  isShort: boolean;
  looking: boolean;
}): LinkHealth {
  if (link.isShort) return 'code_only';
  if (link.status === 'ok' || link.status === 'fixed') return 'working';
  return link.status === 'missing' && !link.looking ? 'missing' : 'checking';
}

/** What we know of the links under a video. */
export interface VideoLinks {
  isShort: boolean;
  /** Always `unknown` for a Short: nothing is missing there (10.5). */
  status: LinkStatus;
  /** For a Short, whether its title or description gives the code; null for any other video. */
  codeInText: boolean | null;
  /** Looks in a row, since the last edit, that found no link that works. */
  looks: number;
}

/** What a look at a video's description found. */
export type LinkLook =
  /** A link that sells for its streamer. */
  | { found: 'link' }
  /** No such link: every one was followed to its end. */
  | { found: 'none' }
  /** No such link, but one at least gave no answer. */
  | { found: 'silence' }
  /** That it is a Short, and whether its text gives the code. */
  | { found: 'short'; codeInText: boolean }
  /** Nothing: YouTube did not show it, or did not say yet whether it is a Short. */
  | { found: 'nothing' };

const MINUTE = 60_000;
const DAY = 86_400_000;

/**
 * After a look that found no working link the next ones follow within the hour: a new description
 * may take YouTube a moment to pass on, and a link its host's a moment to answer.
 */
const SOON_MINUTES = [5, 10, 20];

/** How many looks that is. Until they are over, its streamer may be putting it right (10.4). */
export const QUICK_LOOKS = SOON_MINUTES.length;

/** Then one a day (10.4), for as long as a nudge about it would last. */
const DAILY_LOOKS = 14;

/**
 * After so many looks, a link that gives no answer is as good as none: nobody else gets to us by it
 * either. One that has worked gets two days more, so that no outage makes it look forgotten.
 */
const SILENT_LOOKS = 3;
const SILENT_LOOKS_ONCE_WORKED = 5;

/** The wait after the nth look in a row that found no working link. */
function wait(looks: number): number {
  const soon = SOON_MINUTES[looks - 1];
  if (soon !== undefined) return soon * MINUTE;
  return (looks <= QUICK_LOOKS + DAILY_LOOKS ? 1 : YOUTUBE_REFRESH_DAYS) * DAY;
}

/** Whether a link is still missing after the quick looks, so that an email about it is due (10.4). */
export const isStillMissing = ({ status, looks }: Pick<VideoLinks, 'status' | 'looks'>): boolean =>
  status === 'missing' && looks > QUICK_LOOKS;

/** What we know after a look at `at`, and when the next one is due. An edit makes one due at once. */
export function afterLook(
  before: VideoLinks,
  look: LinkLook,
  at: Date,
): VideoLinks & { dueAt: Date } {
  const after = (ms: number) => new Date(at.getTime() + ms);
  if (look.found === 'short') {
    const { codeInText } = look;
    const dueAt = after(YOUTUBE_REFRESH_DAYS * DAY);
    return { isShort: true, status: 'unknown', codeInText, looks: 0, dueAt };
  }
  const { status } = before;
  if (look.found === 'link') {
    const fixed = status === 'missing' || status === 'fixed';
    const dueAt = after(YOUTUBE_REFRESH_DAYS * DAY);
    return { isShort: false, status: fixed ? 'fixed' : 'ok', codeInText: null, looks: 0, dueAt };
  }
  const looks = before.looks + 1;
  const dueAt = after(wait(looks));
  if (look.found === 'nothing') return { ...before, looks, dueAt };
  const patience = status === 'ok' || status === 'fixed' ? SILENT_LOOKS_ONCE_WORKED : SILENT_LOOKS;
  const missing = look.found === 'none' || looks > patience;
  return { isShort: false, status: missing ? 'missing' : status, codeInText: null, looks, dueAt };
}
