import type { WebSubHubSettings } from '../youtube-websub';
import { webSubSignature, youTubeFeed } from '../youtube-websub';

/**
 * WebSub as Google's hub speaks it, for tests only: the calls it makes to our callback, the notices
 * YouTube publishes, signed at run time as the hub signs them, and the hub itself as a small world in
 * memory. No real channel or video is in it.
 */

export const WEBSUB_CALLBACKS = 'https://streamerpay.example/webhooks/youtube';

/** Not a credential: it signs only these fixtures. */
export const WEBSUB_FIXTURE_SECRET = 'fixture-websub-secret-for-tests-only';

/** The streamer the fixtures are about. */
export const FIXTURE_YOUTUBE_CHANNEL = {
  id: 'UCm0ssyR00kPlaysH0rr0r_a',
  title: 'MossyRook',
} as const;

const escaped = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** A video in a notice, as its feed has it. */
export interface NoticedVideo {
  id: string;
  title?: string;
  channelId?: string;
  published?: string;
  updated?: string;
}

const entry = (video: NoticedVideo) => {
  const channelId = video.channelId ?? FIXTURE_YOUTUBE_CHANNEL.id;
  return `
 <entry>
  <id>yt:video:${video.id}</id>
  <yt:videoId>${video.id}</yt:videoId>
  <yt:channelId>${channelId}</yt:channelId>
  <title>${escaped(video.title ?? 'Night one, lights off')}</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=${video.id}"/>
  <author>
   <name>${FIXTURE_YOUTUBE_CHANNEL.title}</name>
   <uri>https://www.youtube.com/channel/${channelId}</uri>
  </author>
  <published>${video.published ?? '2026-12-24T18:00:11+00:00'}</published>
  <updated>${video.updated ?? '2026-12-24T18:04:03.121530812+00:00'}</updated>
 </entry>`;
};

/** The bodies the hub posts. */
export const YOUTUBE_NOTICE = {
  /** A video was published, or its title or description was changed: nothing says which. */
  changed: (...videos: NoticedVideo[]): string =>
    `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom"><link rel="hub" href="https://pubsubhubbub.appspot.com"/><link rel="self" href="${youTubeFeed(videos[0]?.channelId ?? FIXTURE_YOUTUBE_CHANNEL.id)}"/><title>YouTube video feed</title><updated>${videos[0]?.updated ?? '2026-12-24T18:04:03.121530812+00:00'}</updated>${videos.map(entry).join('')}</feed>
`,
  /** A video was deleted, or made private. */
  deleted: ({ id, channelId = FIXTURE_YOUTUBE_CHANNEL.id, updated }: NoticedVideo): string =>
    `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:at="http://purl.org/atompub/tombstones/1.0" xmlns="http://www.w3.org/2005/Atom"><at:deleted-entry ref="yt:video:${id}" when="${updated ?? '2026-12-24T18:30:00.000000+00:00'}">
  <link href="https://www.youtube.com/watch?v=${id}"/>
  <at:by>
   <name>${FIXTURE_YOUTUBE_CHANNEL.title}</name>
   <uri>https://www.youtube.com/channel/${channelId}</uri>
  </at:by>
 </at:deleted-entry></feed>
`,
};

export interface SignedNotice {
  headers: Record<string, string>;
  body: string;
}

/** A notice as the hub posts it. */
export function signedNotice(
  body: string,
  given: { secret?: string; signature?: string; algorithm?: string } = {},
): SignedNotice {
  const { secret = WEBSUB_FIXTURE_SECRET, algorithm } = given;
  return {
    headers: {
      'content-type': 'application/atom+xml',
      link: `<https://pubsubhubbub.appspot.com>; rel=hub, <${youTubeFeed(FIXTURE_YOUTUBE_CHANNEL.id)}>; rel=self`,
      'x-hub-signature': given.signature ?? webSubSignature(secret, Buffer.from(body), algorithm),
    },
    body,
  };
}

/** The query of the hub's call to our callback, as it asks whether we want what we asked for. */
export const webSubCall = (
  mode: string,
  given: { channelId?: string; challenge?: string; leaseSeconds?: number; reason?: string } = {},
): string =>
  new URLSearchParams({
    'hub.topic': youTubeFeed(given.channelId ?? FIXTURE_YOUTUBE_CHANNEL.id),
    'hub.mode': mode,
    ...(mode === 'denied'
      ? { 'hub.reason': given.reason ?? 'the topic is not known' }
      : { 'hub.challenge': given.challenge ?? '10438021895320498121' }),
    ...(mode === 'subscribe' ? { 'hub.lease_seconds': String(given.leaseSeconds ?? 828_000) } : {}),
  }).toString();

/** What the hub was asked for. */
export interface HubRequest {
  mode: string;
  topic: string;
  callback: string;
  secret: string | null;
  leaseSeconds: number | null;
}

/** Google's hub: it accepts what it is asked, and calls back when the test says so. */
export class HubStandIn {
  /** Everything it was asked, in order, whatever it answered. */
  readonly requests: HubRequest[] = [];
  /** What it has accepted and not yet called back about. */
  readonly pending: HubRequest[] = [];
  private readonly failures: (number | Error)[] = [];

  readonly settings: WebSubHubSettings = {
    fetch: ((url: string, init?: RequestInit) =>
      this.respond(new URL(url), init)) as typeof globalThis.fetch,
  };

  /** Answers the next `times` requests with this status, or not at all. */
  fail(how: number | Error, times = 1): void {
    for (let i = 0; i < times; i += 1) this.failures.push(how);
  }

  /** Answers again, however many failures were still to come. */
  recover(): void {
    this.failures.length = 0;
  }

  /** Forgets what it was asked. */
  clear(): void {
    this.requests.length = 0;
    this.pending.length = 0;
  }

  private respond(url: URL, init: RequestInit = {}): Promise<Response> {
    if (`${init.method} ${url.href}` !== 'POST https://pubsubhubbub.appspot.com/subscribe') {
      return Promise.resolve(new Response('not the hub', { status: 404 }));
    }
    const form = new URLSearchParams(String(init.body));
    const request: HubRequest = {
      mode: form.get('hub.mode') ?? '',
      topic: form.get('hub.topic') ?? '',
      callback: form.get('hub.callback') ?? '',
      secret: form.get('hub.secret'),
      leaseSeconds: form.has('hub.lease_seconds') ? Number(form.get('hub.lease_seconds')) : null,
    };
    this.requests.push(request);
    const failure = this.failures.shift();
    if (failure instanceof Error) return Promise.reject(failure);
    if (failure !== undefined) {
      return Promise.resolve(
        new Response(`Error trying to confirm ${request.callback}`, { status: failure }),
      );
    }
    this.pending.push(request);
    return Promise.resolve(new Response(null, { status: 202 }));
  }
}
