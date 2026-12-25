import type { YouTubeSettings } from '../youtube';

/**
 * YouTube's Data API as a small world in memory, for tests only: it knows the channels and videos
 * the test puts there and answers as the API documents, so a test drives the real client
 * (`youTubeApi`) against it. A call it does not know, `search.list` first of all, is an error. No
 * real channel or video is in it.
 */

/** A channel as YouTube has it. */
export interface HostedChannel {
  title?: string;
  /** With its `@`. */
  handle?: string;
  avatarUrl?: string;
  createdAt?: Date;
  /** 120 unless the test says otherwise; null when the channel keeps it to itself. */
  subscribers?: number | null;
}

/** A video as YouTube has it. */
export interface HostedVideo {
  channelId: string;
  title?: string;
  description?: string;
  tags?: string[];
  privacy?: 'public' | 'unlisted' | 'private';
  publishedAt?: Date;
  /** ISO 8601, such as `PT12M4S`; `P0D` while there is none. */
  duration?: string;
  /** Its width and height, 16:9 unless the test says otherwise; null while YouTube has none. */
  shape?: readonly [number, number] | null;
  broadcast?: 'none' | 'upcoming' | 'live';
  scheduledStartAt?: Date;
  startedAt?: Date;
  endedAt?: Date;
}

const API_KEY = 'fixture-youtube-key-000000';

/** What a video is called, and when it was published, unless the test says otherwise. */
const TITLE = 'Night one, lights off';
const PUBLISHED = new Date('2026-12-24T18:00:11Z');

/** When a channel was made, unless the test says otherwise. */
const CREATED = new Date('2019-05-02T09:30:00Z');

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=UTF-8' },
  });

const refused = (code: number, reason: string, message: string): Response =>
  json(code, { error: { code, message, errors: [{ message, domain: 'youtube', reason }] } });

/** The playlist a channel's uploads are in. */
const uploadsOf = (channelId: string) => channelId.replace(/^UC/, 'UU');

export class YouTubeStandIn {
  /** The channels whose uploads can be listed, by their ID. */
  readonly channels = new Map<string, HostedChannel>();
  /** Every video there is, by its ID. */
  readonly videos = new Map<string, HostedVideo>();
  /** Every call in order, such as `videos.list a1B2c3D4e5F,b1B2c3D4e5F`, whatever the answer. */
  readonly calls: string[] = [];
  private readonly failures: (string | number | Error)[] = [];

  /** Settings for `youTubeApi` that reach this stand-in. */
  readonly settings: YouTubeSettings = {
    apiKey: API_KEY,
    fetch: ((url: string, init?: RequestInit) =>
      this.respond(new URL(url), init)) as typeof globalThis.fetch,
  };

  /**
   * Answers the next `times` calls with this status, not at all (an `Error`), or refuses them with
   * YouTube's reason (`quotaExceeded`).
   */
  fail(how: string | number | Error, times = 1): void {
    for (let i = 0; i < times; i += 1) this.failures.push(how);
  }

  /** Answers again, however many failures were still to come. */
  recover(): void {
    this.failures.length = 0;
  }

  private async respond(url: URL, init: RequestInit = {}): Promise<Response> {
    const resource = url.pathname.replace('/youtube/v3/', '');
    const asked = url.searchParams;
    this.calls.push(`${resource}.list ${asked.get('id') ?? asked.get('playlistId') ?? ''}`);
    init.signal?.throwIfAborted();
    const failure = this.failures.shift();
    if (failure instanceof Error) throw failure;
    if (typeof failure === 'number') return new Response('<html>Error</html>', { status: failure });
    if (failure !== undefined) return refused(403, failure, 'as the test asked');
    if (new Headers(init.headers).get('x-goog-api-key') !== API_KEY) {
      return refused(400, 'badRequest', 'API key not valid. Please pass a valid API key.');
    }
    if (resource === 'videos') return this.listVideos(asked);
    if (resource === 'channels') return this.listChannels(asked);
    if (resource === 'playlistItems') return this.listUploads(asked);
    return refused(404, 'notFound', `the stand-in does not answer ${resource}.list`);
  }

  private listVideos(asked: URLSearchParams): Response {
    const ids = (asked.get('id') ?? '').split(',');
    if (ids.length > 50 || asked.has('maxResults')) {
      return refused(400, 'invalidFilters', 'The request specifies an invalid filter parameter.');
    }
    const parts = new Set((asked.get('part') ?? '').split(','));
    const items = [...new Set(ids)].flatMap((id) => {
      const video = this.videos.get(id);
      return video && video.privacy !== 'private' ? [listed(id, video, parts, asked)] : [];
    });
    return json(200, { kind: 'youtube#videoListResponse', items });
  }

  private listChannels(asked: URLSearchParams): Response {
    const ids = [...new Set((asked.get('id') ?? '').split(','))];
    if (ids.length > 50) return refused(400, 'invalidFilters', 'Too many channels.');
    const items = ids.flatMap((id) => {
      const channel = this.channels.get(id);
      if (!channel) return [];
      const { title = 'MossyRook', handle = '@mossyrook' } = channel;
      const avatar = channel.avatarUrl ?? 'https://yt3.ggpht.com/fixture=s240';
      const created = (channel.createdAt ?? CREATED).toISOString();
      // Only what `fields` names comes back.
      const asks = asked.get('fields')?.includes('publishedAt') ?? true;
      return [
        {
          kind: 'youtube#channel',
          id,
          snippet: {
            ...{ title, customUrl: handle, thumbnails: { medium: { url: avatar } } },
            ...(asks ? { publishedAt: created } : {}),
          },
          contentDetails: { relatedPlaylists: { likes: '', uploads: uploadsOf(id) } },
          // YouTube writes its counts as text, and says 0 for one that is hidden.
          ...(asked.get('part')?.includes('statistics')
            ? {
                statistics: {
                  subscriberCount: String(
                    channel.subscribers === undefined ? 120 : (channel.subscribers ?? 0),
                  ),
                  hiddenSubscriberCount: channel.subscribers === null,
                },
              }
            : {}),
        },
      ];
    });
    // Five at most, unless more are asked for.
    const page = items.slice(0, Number(asked.get('maxResults') ?? 5));
    return json(200, {
      kind: 'youtube#channelListResponse',
      ...(page.length ? { items: page } : {}),
    });
  }

  private listUploads(asked: URLSearchParams): Response {
    const playlistId = asked.get('playlistId') ?? '';
    const uploads = [...this.videos]
      .filter(
        ([, { channelId, privacy = 'public' }]) =>
          this.channels.has(channelId) &&
          uploadsOf(channelId) === playlistId &&
          privacy === 'public',
      )
      .map(([id, video]) => ({ id, video, at: video.publishedAt ?? PUBLISHED }))
      .sort((a, b) => +b.at - +a.at)
      .slice(0, Number(asked.get('maxResults') ?? 5));
    // A channel that has published nothing has no such playlist.
    if (uploads.length === 0) {
      return refused(404, 'playlistNotFound', 'The playlist cannot be found.');
    }
    const items = uploads.map(({ id, video, at }) => ({
      kind: 'youtube#playlistItem',
      snippet: {
        ...{ title: video.title ?? TITLE, description: video.description ?? '' },
        ...{ playlistId, publishedAt: at.toISOString() },
      },
      contentDetails: { videoId: id, videoPublishedAt: at.toISOString() },
    }));
    return json(200, { kind: 'youtube#playlistItemListResponse', items });
  }
}

/** The size of the embedded player: only when it was asked to fit in, and the shape is known. */
function player({ shape = [1920, 1080] }: HostedVideo, asked: URLSearchParams): object {
  const [boxWidth, boxHeight] = [Number(asked.get('maxWidth')), Number(asked.get('maxHeight'))];
  if (!shape || !boxWidth || !boxHeight) return { embedHtml: '<iframe></iframe>' };
  const [width, height] = shape;
  const scale = Math.min(boxWidth / width, boxHeight / height);
  return {
    embedHtml: '<iframe></iframe>',
    embedWidth: String(Math.round(width * scale)),
    embedHeight: String(Math.round(height * scale)),
  };
}

/** A video as `videos.list` gives it, with the parts that were asked for. */
function listed(
  id: string,
  video: HostedVideo,
  parts: ReadonlySet<string>,
  asked: URLSearchParams,
): object {
  const { broadcast = 'none', scheduledStartAt, startedAt, endedAt } = video;
  const stream = broadcast !== 'none' || startedAt || scheduledStartAt;
  const all: Record<string, object> = {
    snippet: {
      publishedAt: (video.publishedAt ?? PUBLISHED).toISOString(),
      channelId: video.channelId,
      title: video.title ?? TITLE,
      description: video.description ?? '',
      channelTitle: 'MossyRook',
      ...(video.tags ? { tags: video.tags } : {}),
      liveBroadcastContent: broadcast,
    },
    contentDetails: { duration: video.duration ?? 'PT12M4S', dimension: '2d' },
    player: player(video, asked),
    status: { uploadStatus: 'processed', privacyStatus: video.privacy ?? 'public' },
    ...(stream
      ? {
          liveStreamingDetails: {
            ...(scheduledStartAt ? { scheduledStartTime: scheduledStartAt.toISOString() } : {}),
            ...(startedAt ? { actualStartTime: startedAt.toISOString() } : {}),
            ...(endedAt ? { actualEndTime: endedAt.toISOString() } : {}),
          },
        }
      : {}),
  };
  const given = Object.entries(all).filter(([part]) => parts.has(part));
  return { kind: 'youtube#video', id, ...Object.fromEntries(given) };
}
