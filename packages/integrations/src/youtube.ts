import type { YouTubeChannelRef } from '@sp/domain';

/**
 * The YouTube Data API with our own API key: public data only (plan 10.2, 10.6), never a
 * creator's token. `channels.list` costs one of the day's 10,000 quota units a call; `search.list`
 * (100) is never used. The key goes in a header, so it is in no address that could be logged.
 */
export const YOUTUBE_API_ORIGIN = 'https://www.googleapis.com';

export interface YouTubeSettings {
  apiKey: string;
  /** Default `YOUTUBE_API_ORIGIN`; the UI checks point it at their stand-in. */
  apiOrigin?: string;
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
}

export interface YouTubeApi {
  /** The channel a link names, or null when YouTube knows none by it. */
  channel(ref: YouTubeChannelRef): Promise<YouTubeChannel | null>;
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

export function youTubeApi(settings: YouTubeSettings): YouTubeApi {
  const origin = (settings.apiOrigin ?? YOUTUBE_API_ORIGIN).replace(/\/+$/, '');
  const fetcher = settings.fetch ?? globalThis.fetch;

  const list = async (
    by: 'id' | 'forHandle' | 'forUsername',
    value: string,
  ): Promise<YouTubeChannel | null> => {
    const url = new URL(`${origin}/youtube/v3/channels`);
    url.searchParams.set('part', 'snippet');
    url.searchParams.set(
      'fields',
      'items(id,snippet(title,description,customUrl,thumbnails(default/url,medium/url,high/url)))',
    );
    url.searchParams.set(by, value);
    let response: Response;
    try {
      response = await fetcher(url.toString(), {
        headers: { 'X-Goog-Api-Key': settings.apiKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(settings.timeoutMs ?? 10_000),
      });
    } catch (error) {
      throw new YouTubeApiError(`YouTube could not be reached: ${(error as Error).message}`);
    }
    const body = (await response.json().catch(() => null)) as {
      items?: unknown;
      error?: { errors?: { reason?: unknown }[] };
    } | null;
    if (response.status !== 200 || !body) {
      throw new YouTubeApiError(
        'YouTube did not answer the channel lookup',
        response.status,
        text(body?.error?.errors?.[0]?.reason),
      );
    }
    // With nothing found, `items` is left out altogether.
    const [item] = Array.isArray(body.items) ? (body.items as ChannelItem[]) : [];
    return item ? toChannel(item) : null;
  };

  return {
    async channel(ref) {
      if (ref.by === 'id') return list('id', ref.id);
      const handle = () => list('forHandle', `@${ref.name}`);
      // Old usernames were Latin letters and digits only.
      const username = () =>
        /^[A-Za-z0-9]{1,60}$/.test(ref.name)
          ? list('forUsername', ref.name)
          : Promise.resolve(null);
      return ref.first === 'handle'
        ? ((await handle()) ?? (await username()))
        : ((await username()) ?? (await handle()));
    },
  };
}
