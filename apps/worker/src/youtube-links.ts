import {
  dueLinkChecks,
  listGameDetection,
  recordLinkLook,
  recordVideo,
  videoGone,
  type DueLinkCheck,
} from '@sp/db';
import {
  givesCode,
  isLinkOf,
  linksIn,
  mayBeShort,
  readStreamerLink,
  type LinkedStreamer,
  type LinkLook,
  type StreamerLink,
} from '@sp/domain';
import {
  isOurSite,
  YouTubeApiError,
  type LinkCheck,
  type LinkChecker,
  type ShortsPage,
  type YouTubeApi,
  type YouTubeVideo,
} from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';
import { inLanes } from './lanes';
import { offerLinkFix, type LinkFixDeps } from './link-fix';

/**
 * Looks at the descriptions of our videos for a link that sells for their streamer (plan 10.2,
 * 10.4): under a new or an edited video within minutes, and again as `afterLook` in @sp/domain
 * says. Links are followed as strangers' (`linkChecker`), and of a Short, whose links cannot be
 * pressed, only the text is read (10.5). The descriptions are fetched for this and not kept: fifty
 * of them cost one unit of the quota. What is written down is what each look found, and a link that
 * is still missing after half an hour has an email offered to its streamer (10.4).
 */

/** Videos in one run: what one call gives. */
const LOT = 50;

/** Links followed under one video, and at once. */
const MAX_LINKS = 50;
const AT_ONCE = 5;

/**
 * It may take YouTube a while to show a new video. One that it does not show is gone after more
 * looks in a row than this that found no link.
 */
const NOT_SHOWN_LOOKS = 3;

export interface LinkCheckDeps extends LinkFixDeps {
  sql: postgres.Sql;
  youTube: Pick<YouTubeApi, 'videos'>;
  opensAsShort: ShortsPage;
  follow: LinkChecker;
  /** `ourHosts` in @sp/config, the same as `follow` goes by. */
  ourHosts: readonly string[];
  clock?: () => Date;
  /** A run starts on no other video after this long. */
  budgetMs?: number;
}

/** What the looks of a run found; no video is named, for the log. */
export interface LinkChecks {
  working: number;
  missing: number;
  shorts: number;
  /** A link gave no answer, or YouTube did not say enough: they are looked at again soon. */
  undecided: number;
  /** Not shown by YouTube, or no longer ours. */
  gone: number;
}

/**
 * Looks at the descriptions that are due, and null when none is. What it does not reach stays due.
 */
export async function checkVideoLinks(
  deps: LinkCheckDeps,
  requestId: string,
  signal?: AbortSignal,
): Promise<LinkChecks | null> {
  const { sql, youTube, clock = () => new Date(), budgetMs = 90_000 } = deps;
  const at = clock();
  const due = await dueLinkChecks(sql, { now: at, limit: LOT });
  if (due.length === 0) return null;
  const games = (await listGameDetection(sql)).map(({ slug }) => slug);
  const ids = due.map(({ videoId }) => videoId);
  const shown = new Map((await youTube.videos(ids, { signal })).map((one) => [one.id, one]));
  const checks: LinkChecks = { working: 0, missing: 0, shorts: 0, undecided: 0, gone: 0 };
  let broken: unknown;

  const check = async ({ videoId, channelId, streamer }: DueLinkCheck): Promise<void> => {
    const video = shown.get(videoId);
    if (video && (await recordVideo(sql, video, at)) !== 'ours') {
      checks.gone += 1;
      return;
    }
    const sells = (link: StreamerLink | null) => link !== null && isLinkOf(link, streamer, games);
    const look: LinkLook = video
      ? await lookAt(video, { ...deps, at, streamer, sells, signal })
      : { found: 'nothing' };
    const after = await recordLinkLook(sql, { videoId, look, at }, offerLinkFix(deps, requestId));
    // Edited in the meantime: the next run looks at it as it is now.
    if (!after) checks.undecided += 1;
    else if (!video && after.looks > NOT_SHOWN_LOOKS) {
      await videoGone(sql, { channelId, videoId, at });
      checks.gone += 1;
    } else if (after.isShort) checks.shorts += 1;
    else if (after.status === 'missing') checks.missing += 1;
    else if (look.found === 'link') checks.working += 1;
    else checks.undecided += 1;
  };

  await inLanes(due, {
    work: check,
    failed: async ({ videoId }, error) => {
      if (signal?.aborted) return;
      broken ??= error;
      // Not at once again: whatever is wrong with it would be wrong at every run.
      await recordLinkLook(sql, { videoId, look: { found: 'nothing' }, at });
    },
    budgetMs,
    signal,
  });
  if (broken) throw broken;
  return checks;
}

interface Looking extends Pick<LinkCheckDeps, 'opensAsShort' | 'follow' | 'ourHosts'> {
  at: Date;
  streamer: LinkedStreamer;
  /** Whether a link to our site sells for the streamer. */
  sells: (link: StreamerLink | null) => boolean;
  signal?: AbortSignal | undefined;
}

async function lookAt(video: YouTubeVideo, looking: Looking): Promise<LinkLook> {
  const { title, description } = video;
  const short = await isShort(video, looking);
  if (short === null) return { found: 'nothing' };
  if (short) {
    const { codes } = looking.streamer;
    return {
      found: 'short',
      codeInText: givesCode(title, codes) || givesCode(description, codes),
    };
  }
  return { found: await findLink(linksIn(description), looking) };
}

/**
 * Whether a video is a Short (P19): three minutes or less, and its page as one opens. Where that
 * page does not say, YouTube's own rule does: every upright or square video of that length is one.
 * Null while neither is known.
 */
async function isShort(
  video: YouTubeVideo,
  { at, opensAsShort, signal }: Looking,
): Promise<boolean | null> {
  const may = mayBeShort(video, at);
  // A wide one is none, however long it turns out to be.
  if (may === null) return video.tall === false ? false : null;
  return may && ((await opensAsShort(video.id, { signal })) ?? video.tall);
}

/** Whether one of these links sells for the streamer; those to other sites are followed for it. */
async function findLink(
  links: readonly string[],
  { follow, ourHosts, sells, signal }: Looking,
): Promise<'link' | 'none' | 'silence'> {
  const elsewhere: string[] = [];
  for (const link of links) {
    const url = URL.canParse(link) ? new URL(link) : null;
    if (!url || !isOurSite(url, ourHosts)) elsewhere.push(link);
    else if (sells(readStreamerLink(url))) return 'link';
  }

  const left = elsewhere.slice(0, MAX_LINKS);
  const enough = new AbortController();
  const stop = signal ? AbortSignal.any([signal, enough.signal]) : enough.signal;
  let found = false;
  let silent = false;
  const lane = async (): Promise<void> => {
    while (!stop.aborted) {
      const link = left.shift();
      if (link === undefined) return;
      let end: LinkCheck;
      try {
        end = await follow(link, { signal: stop });
      } catch (error) {
        if (enough.signal.aborted) return;
        enough.abort();
        throw error;
      }
      if (end.outcome === 'ours' && sells(end.link)) {
        found = true;
        enough.abort();
      } else if (end.outcome === 'unreachable') silent = true;
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, lane));
  signal?.throwIfAborted();
  return found ? 'link' : silent ? 'silence' : 'none';
}

export const linkCheckJob = (deps: LinkCheckDeps) =>
  defineJob<Record<string, never>>({
    name: 'youtube-link-check',
    cron: '*/2 * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 300,
    handler: async (_payload, { requestId, log, signal }) => {
      try {
        const checks = await checkVideoLinks(deps, requestId, signal);
        if (checks) log.info(checks, 'looked at the links under videos');
      } catch (error) {
        if (!(error instanceof YouTubeApiError)) throw error;
        // They stay due, and the next run is two minutes away.
        log.warn({ err: error }, 'YouTube did not give the descriptions to look at');
      }
    },
  });
