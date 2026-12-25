import type { YouTubeChannelRef } from '@sp/domain';

import { fields, type CallOptions } from './twitch-app';

/**
 * The YouTube Data API with our own API key: public data only (plan 10.2, 10.6), never a
 * creator's token. Each call here costs one of the day's 10,000 quota units; `search.list` (100) is
 * never used. The key goes in a header, so it is in no address that could be logged.
 */
export const YOUTUBE_API_ORIGIN = 'https://www.googleapis.com';

/** What each of these calls costs. */
const UNITS_A_CALL = 1;

/** Keeps count of the quota: `youTubeMeter` in @sp/db. */
export interface YouTubeMeter {
  /** Before each call, such as `videos.list`. One it answers false to is not made. */
  spend: (call: string, units: number) => Promise<boolean>;
  /** YouTube has answered that the day's quota is used up. */
  refused: () => Promise<void>;
}

export interface YouTubeSettings {
  apiKey: string;
  /** Default `YOUTUBE_API_ORIGIN`; the UI checks point it at their stand-in. */
  apiOrigin?: string;
  meter?: YouTubeMeter;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

/** A channel's public face. */
export interface YouTubeChannel {
  /** `UC…`, which never changes. */
  id: string;
  title: string;
  /** Without its `@`; null for the few channels that have none. */
  handle: string | null;
  description: string;
  /** Its picture's address as YouTube gave it, not yet checked (`channelAvatarUrl`). */
  avatarUrl: string | null;
}

/** A channel with its age, and the playlist that holds its uploads. */
export interface YouTubeChannelUploads extends YouTubeChannel {
  /** Null when YouTube does not say. */
  createdAt: Date | null;
  /** Null when YouTube names none. */
  uploads: string | null;
  /** How many are subscribed, to three digits, as YouTube says it; null when the channel hides it. */
  subscribers: number | null;
}

/** An entry of a channel's uploads: enough to tell whether the video is worth a look. */
export interface YouTubeUpload {
  videoId: string;
  title: string;
  description: string;
  publishedAt: Date | null;
}

/** A video, as anyone sees it who has its address. */
export interface YouTubeVideo {
  id: string;
  channelId: string;
  title: string;
  description: string;
  tags: string[];
  publishedAt: Date | null;
  /** Null while there is none to tell: before an upload is processed, and until a stream is over. */
  durationSeconds: number | null;
  /**
   * Whether it is at least as high as it is wide, as every Short is; null while YouTube does not
   * know its shape.
   */
  tall: boolean | null;
  /** False when it is unlisted: only those who are given its address are meant to find it. */
  isPublic: boolean;
  /** `upcoming` and `live` for a stream or a premiere; `none` for anything else, or once it is over. */
  broadcast: 'none' | 'upcoming' | 'live';
  scheduledStartAt: Date | null;
  startedAt: Date | null;
  endedAt: Date | null;
}

/** YouTube refused or answered something other than what the API documents. */
export class YouTubeApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    /** YouTube's own reason, such as `quotaExceeded`. */
    readonly reason: string | null = null,
  ) {
    super(message);
    this.name = 'YouTubeApiError';
  }

  /** The day's quota is used up, or our share of it: calls are of no use for now. */
  get quotaUsedUp(): boolean {
    return this.reason === 'quotaExceeded' || this.reason === 'dailyLimitExceeded';
  }
}

export interface YouTubeApi {
  /** The channel a link names, or null when YouTube knows none by it. */
  channel(ref: YouTubeChannelRef): Promise<YouTubeChannel | null>;
  /**
   * `videos.list`: those of these videos that YouTube shows. One it does not give is deleted,
   * private, or not there yet. One call, and so one unit, for each 50.
   */
  videos(ids: readonly string[], options?: CallOptions): Promise<YouTubeVideo[]>;
  /** `channels.list`: those of these channels that YouTube shows. One call for each 50. */
  channels(ids: readonly string[], options?: CallOptions): Promise<YouTubeChannelUploads[]>;
  /**
   * `playlistItems.list`: the latest 50 of a channel's uploads, in one call. None when there is no
   * such playlist, as for a channel that has published nothing.
   */
  uploads(playlistId: string, options?: CallOptions): Promise<YouTubeUpload[]>;
}

/** What one `list` call takes, and gives. */
const ITEMS_A_CALL = 50;

/** `ids`, each once, in lots that one call takes. */
function* lots(ids: readonly string[]): Generator<string[]> {
  const each = [...new Set(ids)];
  for (let from = 0; from < each.length; from += ITEMS_A_CALL) {
    yield each.slice(from, from + ITEMS_A_CALL);
  }
}

interface ChannelItem {
  id?: unknown;
  snippet?: {
    title?: unknown;
    description?: unknown;
    customUrl?: unknown;
    thumbnails?: Record<string, { url?: unknown } | undefined>;
  };
}

/** The fields of a channel's snippet that say what it is called and looks like. */
const CHANNEL_FACE = 'title,customUrl,thumbnails(default/url,medium/url,high/url)';

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

function toChannel(item: ChannelItem): YouTubeChannel | null {
  const id = text(item.id);
  const title = text(item.snippet?.title);
  if (!id || !/^UC[A-Za-z0-9_-]{22}$/.test(id) || !title) return null;
  const custom = text(item.snippet?.customUrl);
  const pictures = item.snippet?.thumbnails ?? {};
  return {
    id,
    title,
    handle: custom ? custom.replace(/^@/, '') : null,
    description: text(item.snippet?.description) ?? '',
    avatarUrl:
      text(pictures.medium?.url) ?? text(pictures.default?.url) ?? text(pictures.high?.url),
  };
}

const time = (value: unknown): Date | null => {
  const at = new Date(text(value) ?? Number.NaN);
  return Number.isNaN(at.getTime()) ? null : at;
};

/** An ISO 8601 duration as YouTube writes them (`PT4M13S`, `P1DT2H`); null for `P0D` and nonsense. */
function seconds(value: unknown): number | null {
  const [, weeks, days, hours, minutes, rest] =
    /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(text(value) ?? '') ??
    [];
  const count = (part: string | undefined) => Number(part ?? 0);
  const total =
    ((count(weeks) * 7 + count(days)) * 24 + count(hours)) * 3600 +
    count(minutes) * 60 +
    count(rest);
  return total > 0 && total <= 0x7fff_ffff ? total : null;
}

/** The player YouTube would embed it with, fitted into a square: it has the shape of the video. */
const PLAYER_BOX = '720';

/** Whether that player is at least as high as it is wide. YouTube writes its numbers as text. */
function isTall(player: unknown): boolean | null {
  const { embedWidth, embedHeight } = fields(player);
  const [width, height] = [Number(embedWidth), Number(embedHeight)];
  return width > 0 && height > 0 ? height >= width : null;
}

function toVideo(item: unknown): YouTubeVideo | null {
  const { id: rawId, snippet, contentDetails, liveStreamingDetails, player, status } = fields(item);
  const about = fields(snippet);
  const live = fields(liveStreamingDetails);
  const id = text(rawId);
  const channelId = text(about.channelId);
  if (!id || !channelId) return null;
  const { liveBroadcastContent: broadcast, tags } = about;
  return {
    id,
    channelId,
    title: text(about.title) ?? '',
    description: text(about.description) ?? '',
    tags: Array.isArray(tags) ? tags.filter((tag) => text(tag) !== null) : [],
    publishedAt: time(about.publishedAt),
    durationSeconds: seconds(fields(contentDetails).duration),
    tall: isTall(player),
    isPublic: fields(status).privacyStatus === 'public',
    broadcast: broadcast === 'live' || broadcast === 'upcoming' ? broadcast : 'none',
    scheduledStartAt: time(live.scheduledStartTime),
    startedAt: time(live.actualStartTime),
    endedAt: time(live.actualEndTime),
  };
}

function toUpload(item: unknown): YouTubeUpload | null {
  const { snippet, contentDetails } = fields(item);
  const { videoId, videoPublishedAt } = fields(contentDetails);
  const about = fields(snippet);
  const id = text(videoId);
  if (!id) return null;
  return {
    videoId: id,
    title: text(about.title) ?? '',
    description: text(about.description) ?? '',
    publishedAt: time(videoPublishedAt),
  };
}

export function youTubeApi(settings: YouTubeSettings): YouTubeApi {
  const origin = (settings.apiOrigin ?? YOUTUBE_API_ORIGIN).replace(/\/+$/, '');
  const fetcher = settings.fetch ?? globalThis.fetch;
  const { meter } = settings;

  /** The items of one `list` call; `what` is what an error says was asked for. */
  const list = async (
    resource: 'channels' | 'playlistItems' | 'videos',
    query: Record<string, string>,
    what: string,
    { signal }: CallOptions = {},
  ): Promise<unknown[]> => {
    signal?.throwIfAborted();
    if (meter && !(await meter.spend(`${resource}.list`, UNITS_A_CALL))) {
      const why = 'our share of the day’s YouTube quota is used up';
      throw new YouTubeApiError(why, null, 'dailyLimitExceeded');
    }
    const url = new URL(`${origin}/youtube/v3/${resource}`);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const timeout = AbortSignal.timeout(settings.timeoutMs ?? 10_000);
    let response: Response;
    try {
      response = await fetcher(url.toString(), {
        headers: { 'X-Goog-Api-Key': settings.apiKey, Accept: 'application/json' },
        // It never redirects, and our key must not follow a redirect elsewhere.
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw new YouTubeApiError(`YouTube could not be reached: ${(error as Error).message}`);
    }
    const body = (await response.json().catch(() => null)) as {
      items?: unknown;
      error?: { errors?: { reason?: unknown }[] };
    } | null;
    if (response.status !== 200 || !body) {
      signal?.throwIfAborted();
      const error = new YouTubeApiError(
        `YouTube did not answer the ${what} lookup`,
        response.status,
        text(body?.error?.errors?.[0]?.reason),
      );
      if (error.quotaUsedUp) await meter?.refused();
      throw error;
    }
    // With nothing found, `items` is left out altogether.
    return Array.isArray(body.items) ? body.items : [];
  };

  const channelBy = async (
    by: 'id' | 'forHandle' | 'forUsername',
    value: string,
  ): Promise<YouTubeChannel | null> => {
    const query = {
      part: 'snippet',
      fields: `items(id,snippet(description,${CHANNEL_FACE}))`,
      [by]: value,
    };
    const [item] = await list('channels', query, 'channel');
    return item ? toChannel(item) : null;
  };

  return {
    async channel(ref) {
      if (ref.by === 'id') return channelBy('id', ref.id);
      const handle = () => channelBy('forHandle', `@${ref.name}`);
      // Old usernames were Latin letters and digits only.
      const username = () =>
        /^[A-Za-z0-9]{1,60}$/.test(ref.name)
          ? channelBy('forUsername', ref.name)
          : Promise.resolve(null);
      return ref.first === 'handle'
        ? ((await handle()) ?? (await username()))
        : ((await username()) ?? (await handle()));
    },

    async videos(ids, options) {
      const found: YouTubeVideo[] = [];
      for (const lot of lots(ids)) {
        const query = {
          part: 'snippet,contentDetails,liveStreamingDetails,player,status',
          fields:
            'items(id,snippet(channelId,title,description,tags,publishedAt,liveBroadcastContent),' +
            'contentDetails/duration,status/privacyStatus,player(embedWidth,embedHeight),' +
            'liveStreamingDetails(scheduledStartTime,actualStartTime,actualEndTime))',
          id: lot.join(','),
          maxWidth: PLAYER_BOX,
          maxHeight: PLAYER_BOX,
        };
        for (const item of await list('videos', query, 'video', options)) {
          const video = toVideo(item);
          if (video && lot.includes(video.id)) found.push(video);
        }
      }
      return found;
    },

    async channels(ids, options) {
      const found: YouTubeChannelUploads[] = [];
      for (const lot of lots(ids)) {
        const query = {
          part: 'snippet,contentDetails,statistics',
          fields:
            `items(id,snippet(publishedAt,${CHANNEL_FACE}),` +
            'contentDetails/relatedPlaylists/uploads,' +
            'statistics(subscriberCount,hiddenSubscriberCount))',
          id: lot.join(','),
          maxResults: String(ITEMS_A_CALL),
        };
        for (const item of await list('channels', query, 'channel', options)) {
          const channel = toChannel(fields(item));
          const { snippet, contentDetails, statistics } = fields(item);
          const createdAt = time(fields(snippet).publishedAt);
          const uploads = text(fields(fields(contentDetails).relatedPlaylists).uploads);
          const { subscriberCount, hiddenSubscriberCount } = fields(statistics);
          const number = /^\d{1,12}$/.exec(text(subscriberCount) ?? '');
          const subscribers = number && hiddenSubscriberCount !== true ? Number(number[0]) : null;
          if (channel && lot.includes(channel.id)) {
            found.push({ ...channel, createdAt, uploads, subscribers });
          }
        }
      }
      return found;
    },

    async uploads(playlistId, options) {
      const query = {
        part: 'snippet,contentDetails',
        fields: 'items(snippet(title,description),contentDetails(videoId,videoPublishedAt))',
        playlistId,
        maxResults: String(ITEMS_A_CALL),
      };
      try {
        const items = await list('playlistItems', query, 'uploads', options);
        return items.map(toUpload).filter((upload) => upload !== null);
      } catch (error) {
        if (error instanceof YouTubeApiError && error.reason === 'playlistNotFound') return [];
        throw error;
      }
    },
  };
}
