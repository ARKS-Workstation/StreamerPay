import type { YouTubeSettings } from '../youtube';

/**
 * YouTube's Data API as a small world in memory, for tests only: it knows the videos the test puts
 * there and answers as the API documents, so a test drives the real client (`youTubeApi`) against
 * it. A call it does not know, `search.list` first of all, is an error. No real video is in it.
 */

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
  broadcast?: 'none' | 'upcoming' | 'live';
  scheduledStartAt?: Date;
  startedAt?: Date;
  endedAt?: Date;
}

const API_KEY = 'fixture-youtube-key-000000';

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=UTF-8' },
  });

const refused = (code: number, reason: string, message: string): Response =>
  json(code, { error: { code, message, errors: [{ message, domain: 'youtube', reason }] } });

export class YouTubeStandIn {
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
    this.calls.push(`${resource}.list ${asked.get('id') ?? ''}`);
    init.signal?.throwIfAborted();
    const failure = this.failures.shift();
    if (failure instanceof Error) throw failure;
    if (typeof failure === 'number') return new Response('<html>Error</html>', { status: failure });
    if (failure !== undefined) return refused(403, failure, 'as the test asked');
    if (new Headers(init.headers).get('x-goog-api-key') !== API_KEY) {
      return refused(400, 'badRequest', 'API key not valid. Please pass a valid API key.');
    }
    if (resource === 'videos') return this.listVideos(asked);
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
      return video && video.privacy !== 'private' ? [listed(id, video, parts)] : [];
    });
    return json(200, { kind: 'youtube#videoListResponse', items });
  }
}

/** A video as `videos.list` gives it, with the parts that were asked for. */
function listed(id: string, video: HostedVideo, parts: ReadonlySet<string>): object {
  const { broadcast = 'none', scheduledStartAt, startedAt, endedAt } = video;
  const stream = broadcast !== 'none' || startedAt || scheduledStartAt;
  const all: Record<string, object> = {
    snippet: {
      publishedAt: (video.publishedAt ?? new Date('2026-12-24T18:00:11Z')).toISOString(),
      channelId: video.channelId,
      title: video.title ?? 'Night one, lights off',
      description: video.description ?? '',
      channelTitle: 'MossyRook',
      ...(video.tags ? { tags: video.tags } : {}),
      liveBroadcastContent: broadcast,
    },
    contentDetails: { duration: video.duration ?? 'PT12M4S', dimension: '2d' },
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
