import { loadEnvironment, youTubeEnvironmentSchema } from '@sp/config';
import {
  dropChannelCheck,
  openChannelCheck,
  proveCheckedChannel,
  startChannelCheck,
  youTubeMeter,
  type ChannelCheck,
  type CheckedChannel,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { channelAvatarUrl, descriptionHasCode, readChannelLink } from '@sp/domain';
import {
  YouTubeApiError,
  youTubeApi,
  type YouTubeApi,
  type YouTubeChannel,
} from '@sp/integrations';
import type postgres from 'postgres';

import { avatarResponse } from './avatar';
import { requestClientIp } from './client-ip';
import { currentCreator, type CurrentCreator } from './creator';
import { webRateLimiter, webSessionStore, webSql } from './db';
import { webEnvironment } from './env';
import { errorResponse, readJsonBody } from './http';
import { CHANNEL_CHECK_PATH } from './join';
import { requestLogger, webLogger } from './log';

/**
 * The YouTube channel check (plan 9.1, T35, design 7.3) at `/join/channel`: a creator who signed
 * in with Google pastes their channel's link, puts the code it gives them in the channel's
 * description, and presses Check. YouTube's public API is asked; no permission on their account is.
 */

/** An open check as the page shows it. */
export interface ChannelCheckView {
  code: string;
  displayName: string;
  /** `@maya`, or null for a channel without a handle. */
  handle: string | null;
  /** Its picture, at our own address. */
  picture: string | null;
}

/** What the page's requests answer; the page has words for each (design 7.3). */
export type ChannelAnswer =
  | { status: 'open'; check: ChannelCheckView }
  | { status: 'verified'; next: string }
  | { status: 'not_found' }
  | { status: 'taken' }
  | { status: 'no_code_yet' }
  | { status: 'gone' }
  | { status: 'unavailable' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

export const channelCheckView = (check: ChannelCheck): ChannelCheckView => ({
  code: check.code,
  displayName: check.displayName,
  handle: check.name === check.displayName ? null : `@${check.name}`,
  picture: check.avatarUrl ? `${CHANNEL_CHECK_PATH}/avatar?check=${check.id}` : null,
});

export interface ChannelCheckDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  limiter: RateLimiter;
  /** Null when no API key is set (development without the owners' project). */
  youtube: Pick<YouTubeApi, 'channel'> | null;
  /** Origins of the checks' stand-ins, whose pictures are taken too; never in production. */
  standIns: readonly string[];
  clientIp: (request: Request) => string | null;
  /** Where a creator goes once verified. */
  next: string;
  clock?: () => Date;
}

let youtube: { api: YouTubeApi | null; standIns: string[] } | undefined;

/**
 * YouTube's public API with the site's key, and the stand-in when the checks set one. Its calls
 * count toward the day's quota, and none is held back: some of it is kept for sign-ups
 * (`YOUTUBE_MONITORING_UNITS`).
 */
export function webYouTube(): { api: YouTubeApi | null; standIns: string[] } {
  if (!youtube) {
    const env = loadEnvironment(youTubeEnvironmentSchema);
    const origin = env.YOUTUBE_API_ORIGIN;
    youtube = {
      api: env.YOUTUBE_API_KEY
        ? youTubeApi({
            apiKey: env.YOUTUBE_API_KEY,
            meter: youTubeMeter(webSql(), { log: webLogger() }),
            ...(origin ? { apiOrigin: origin } : {}),
          })
        : null,
      standIns: origin ? [new URL(origin).origin] : [],
    };
  }
  return youtube;
}

const webDeps = (next: string) => (): ChannelCheckDeps => {
  const { api, standIns } = webYouTube();
  return {
    sql: webSql(),
    sessions: webSessionStore(),
    limiter: webRateLimiter(),
    youtube: api,
    standIns,
    clientIp: (request) => requestClientIp(request.headers, webEnvironment()),
    next,
  };
};

const answer = (body: ChannelAnswer, headers: Record<string, string> = {}): Response =>
  Response.json(body, {
    status: body.status === 'rate_limited' ? 429 : 200,
    headers: { 'Cache-Control': 'no-store', ...headers },
  });

/** Where a creator goes after the check: the page names it, as sign-in does. */
export function channelCheckRoutes(next: string, getDeps: () => ChannelCheckDeps = webDeps(next)) {
  const signedOut = (request: Request) =>
    errorResponse(request, 401, 'signed_out', 'Your sign-in has ended. Sign in again.');

  /** Runs `act` for the signed-in creator, within the route's limits. */
  const forCreator = async (
    request: Request,
    act: (deps: ChannelCheckDeps, creator: CurrentCreator, now: Date) => Promise<Response>,
  ): Promise<Response> => {
    const deps = getDeps();
    const creator = await currentCreator(request.headers, deps);
    if (!creator) return signedOut(request);
    return act(deps, creator, (deps.clock ?? (() => new Date()))());
  };
  const limited = async (
    request: Request,
    deps: ChannelCheckDeps,
    route: 'channel_link.find' | 'description_code.check',
    creator: CurrentCreator,
  ): Promise<Response | null> => {
    const result = await deps.limiter.check(route, {
      ip: deps.clientIp(request),
      account: creator.creatorId,
    });
    if (result.allowed) return null;
    return answer(
      { status: 'rate_limited', retryAfterSeconds: result.retryAfterSeconds },
      { 'Retry-After': String(result.retryAfterSeconds) },
    );
  };
  /** YouTube's answer, or null and a log line when it gave none. */
  const ask = async (
    request: Request,
    question: Promise<YouTubeChannel | null>,
  ): Promise<{ channel: YouTubeChannel | null } | null> => {
    try {
      return { channel: await question };
    } catch (error) {
      const detail =
        error instanceof YouTubeApiError ? { status: error.status, reason: error.reason } : {};
      requestLogger(request.headers).warn(
        { err: error, event: 'channel_check.youtube', ...detail },
        'youtube did not answer the channel check',
      );
      return null;
    }
  };
  const checked = (channel: YouTubeChannel, standIns: readonly string[]): CheckedChannel => ({
    platformChannelId: channel.id,
    name: channel.handle ?? channel.title,
    displayName: channel.title,
    avatarUrl: channelAvatarUrl(channel.avatarUrl, standIns),
  });

  return {
    /** POST `{ link }`: finds the channel and opens a check of it. */
    find: (request: Request) =>
      forCreator(request, async (deps, creator, now) => {
        const body = await readJsonBody(request, 4096);
        if (!body.ok) return body.response;
        const link = (body.value as { link?: unknown } | null)?.link;
        // A link that names no channel costs nothing, so it counts toward no limit.
        const ref = typeof link === 'string' ? readChannelLink(link) : null;
        if (!ref) return answer({ status: 'not_found' });
        const over = await limited(request, deps, 'channel_link.find', creator);
        if (over) return over;
        if (!deps.youtube) return answer({ status: 'unavailable' });
        const found = await ask(request, deps.youtube.channel(ref));
        if (!found) return answer({ status: 'unavailable' });
        if (!found.channel) return answer({ status: 'not_found' });
        const started = await startChannelCheck(deps.sql, {
          creatorId: creator.creatorId,
          channel: checked(found.channel, deps.standIns),
          now,
        });
        if (started.status === 'taken') return answer({ status: 'taken' });
        if (started.status === 'yours') return answer({ status: 'verified', next: deps.next });
        return answer({ status: 'open', check: channelCheckView(started.check) });
      }),

    /**
     * POST `{ code }`: looks for the open check's code in the channel's description, and proves
     * the channel with it. `code` is the one on the page: when the check was started again
     * somewhere else, the answer is the check as it is now, and it is no try of the limit's.
     */
    check: (request: Request) =>
      forCreator(request, async (deps, creator, now) => {
        const body = await readJsonBody(request, 1024);
        if (!body.ok) return body.response;
        const open = await openChannelCheck(deps.sql, creator.creatorId, now);
        if (!open) return answer({ status: 'gone' });
        const shown = (body.value as { code?: unknown } | null)?.code;
        if (typeof shown === 'string' && shown !== open.code) {
          return answer({ status: 'open', check: channelCheckView(open) });
        }
        const over = await limited(request, deps, 'description_code.check', creator);
        if (over) return over;
        if (!deps.youtube) return answer({ status: 'unavailable' });
        const found = await ask(
          request,
          deps.youtube.channel({ by: 'id', id: open.platformChannelId }),
        );
        if (!found) return answer({ status: 'unavailable' });
        const { channel } = found;
        if (!channel) return answer({ status: 'gone' });
        if (!descriptionHasCode(channel.description, open.code)) {
          return answer({ status: 'no_code_yet' });
        }
        const proved = await proveCheckedChannel(deps.sql, {
          creatorId: creator.creatorId,
          checkId: open.id,
          seen: checked(channel, deps.standIns),
          now,
        });
        requestLogger(request.headers).info(
          { event: 'channel_check', outcome: proved.status },
          'channel check',
        );
        if (proved.status === 'verified') return answer({ status: 'verified', next: deps.next });
        return answer({ status: proved.status });
      }),

    /** POST: "Not your channel?" forgets the open check. */
    reset: (request: Request) =>
      forCreator(request, async (deps, creator) => {
        await dropChannelCheck(deps.sql, creator.creatorId);
        return answer({ status: 'gone' });
      }),

    /** GET: the picture of the channel being checked, for its own creator only. */
    avatar: (request: Request) =>
      forCreator(request, async (deps, creator, now) => {
        const open = await openChannelCheck(deps.sql, creator.creatorId, now);
        return avatarResponse(open?.avatarUrl ?? null, 'private, max-age=300');
      }),
  };
}
