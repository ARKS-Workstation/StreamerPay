import {
  creatorChannels,
  listsVideo,
  listStoreGames,
  registerVideo,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { readVideoLink, videoPictureUrl, type Logger } from '@sp/domain';
import { YouTubeApiError, type YouTubeApi, type YouTubeVideo } from '@sp/integrations';
import type postgres from 'postgres';
import { z } from 'zod';

import { avatarResponse } from './avatar';
import { webYouTube } from './channel-check';
import { requestClientIp } from './client-ip';
import { currentCreator, hasDashboard, type DashboardCreator } from './creator';
import { webRateLimiter, webSessionStore, webSql } from './db';
import { webEnvironment } from './env';
import { errorResponse, readJsonBody } from './http';
import { requestLogger } from './log';

/**
 * A creator's own videos on their dashboard: the pictures of those we list, and adding one that
 * names none of our games in its title, description or tags (plan 10.2, Creator Terms 25.2). Of a
 * video that is not added nothing is kept, and no line of the log says which one it was.
 */

/** The picture of a video the creator's dashboard lists. */
export const ownVideoPicturePath = (videoId: string): string =>
  `/dashboard/content/videos/${encodeURIComponent(videoId)}`;

/** What the form's request answers; the form has words for each. */
export type AddVideoAnswer =
  | { status: 'added' }
  | { status: 'not_found' }
  | { status: 'not_yours' }
  | { status: 'not_public' }
  | { status: 'unavailable' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

export interface OwnVideosDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  limiter: RateLimiter;
  /** Null when no API key is set (development without the owners' project). */
  youtube: Pick<YouTubeApi, 'videos'> | null;
  /** Where the checks' stand-in keeps the pictures; never in production. */
  standIn: string | undefined;
  clientIp: (request: Request) => string | null;
  clock?: () => Date;
  logger?: Logger;
}

const webDeps = (): OwnVideosDeps => {
  const { api, standIns } = webYouTube();
  return {
    sql: webSql(),
    sessions: webSessionStore(),
    limiter: webRateLimiter(),
    youtube: api,
    standIn: standIns[0],
    clientIp: (request) => requestClientIp(request.headers, webEnvironment()),
  };
};

const added = z.object({ link: z.string(), game: z.string() });

/** What `POST /dashboard/content/add` takes: a pasted link, and which game is in the video. */
export type AddedVideo = z.infer<typeof added>;

const answer = (body: AddVideoAnswer, headers: Record<string, string> = {}): Response =>
  Response.json(body, {
    status: body.status === 'rate_limited' ? 429 : 200,
    headers: { 'Cache-Control': 'no-store', ...headers },
  });

export function ownVideoRoutes(getDeps: () => OwnVideosDeps = webDeps) {
  const reader = async (
    request: Request,
    { sql, sessions }: OwnVideosDeps,
  ): Promise<DashboardCreator | null> => {
    const creator = await currentCreator(request.headers, { sql, sessions });
    return creator && hasDashboard(creator) ? creator : null;
  };

  /** What YouTube shows of the video, or null when it shows none; undefined when it cannot say. */
  const lookUp = async (
    youtube: Pick<YouTubeApi, 'videos'>,
    id: string,
    log: Logger,
  ): Promise<YouTubeVideo | null | undefined> => {
    try {
      const found = await youtube.videos([id]);
      return found.find((video) => video.id === id) ?? null;
    } catch (error) {
      const detail =
        error instanceof YouTubeApiError ? { status: error.status, reason: error.reason } : {};
      log.warn(
        { err: error, event: 'video_add.youtube', ...detail },
        'youtube did not answer for a video that a creator adds',
      );
      return undefined;
    }
  };

  return {
    /** POST `{ link, game }`: puts a video of theirs on record as being about that game. */
    add: async (request: Request): Promise<Response> => {
      const deps = getDeps();
      const { sql, limiter, youtube, clock = () => new Date() } = deps;
      const creator = await reader(request, deps);
      if (!creator) {
        return errorResponse(request, 401, 'signed_out', 'You’re signed out. Sign in again.');
      }
      const body = await readJsonBody(request, 4096);
      if (!body.ok) return body.response;
      const parsed = added.safeParse(body.value);
      const games = parsed.success ? await listStoreGames(sql) : [];
      if (!parsed.success || !games.some(({ slug }) => slug === parsed.data.game)) {
        return errorResponse(request, 400, 'invalid_request', 'The request is malformed.');
      }
      // A link that names no video costs nothing, so it counts toward no limit. Nor does any while
      // there is no channel that a video could be on.
      const videoId = readVideoLink(parsed.data.link);
      if (!videoId) return answer({ status: 'not_found' });
      const { creatorId } = creator;
      const channels = await creatorChannels(sql, creatorId);
      if (!channels.some(({ platform }) => platform === 'youtube')) {
        return answer({ status: 'not_yours' });
      }
      const limit = await limiter.check('video.register', {
        ip: deps.clientIp(request),
        account: creatorId,
      });
      if (!limit.allowed) {
        const { retryAfterSeconds } = limit;
        return answer(
          { status: 'rate_limited', retryAfterSeconds },
          { 'Retry-After': String(retryAfterSeconds) },
        );
      }
      if (!youtube) return answer({ status: 'unavailable' });
      const at = clock();
      const log = requestLogger(request.headers, deps.logger);
      const video = await lookUp(youtube, videoId, log);
      if (video === undefined) return answer({ status: 'unavailable' });
      if (!video) return answer({ status: 'not_found' });
      const theirs = channels.some(
        ({ platformChannelId }) => platformChannelId === video.channelId,
      );
      if (!theirs) return answer({ status: 'not_yours' });
      if (!video.isPublic) return answer({ status: 'not_public' });
      const { game } = parsed.data;
      const status = (await registerVideo(sql, { creatorId, video, game, at }))
        ? 'added'
        : 'not_yours';
      log.info({ event: 'video_add', outcome: status }, 'video to add');
      return answer({ status });
    },

    /** GET: the picture of a video of theirs that we list; a 404 for any other. */
    picture: async (request: Request, videoId: string): Promise<Response> => {
      const deps = getDeps();
      const creator = await reader(request, deps);
      const { creatorId } = creator ?? {};
      if (!creatorId || !(await listsVideo(deps.sql, { creatorId, videoId }))) {
        return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
      }
      return avatarResponse(videoPictureUrl(videoId, deps.standIn), 'private, max-age=3600');
    },
  };
}
