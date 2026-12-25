import { crc32, deflateSync } from 'node:zlib';

import { json, readForm, serve, type MockServer } from './mock-http';

/**
 * A local stand-in for the YouTube Data API (M1a.26), so the UI checks prove a channel end to end
 * without YouTube. It answers `channels.list` by ID, handle and old username as the API does (no
 * `items` at all when nothing matches, an error object without our key), and serves the channels'
 * pictures. A check makes its own channel with `POST /__mock/channel`, and changes its description
 * the same way, as a creator would in YouTube Studio. The handle `quota` answers that the day's
 * quota is spent.
 *
 * `videos.list` (M1b.41) answers for the videos a check published with `POST /__mock/video`, as
 * YouTube does: the ones it does not show are simply not in the list.
 *
 * It plays `i.ytimg.com` as well (M1b.42): any video has a picture, unless its ID starts with
 * `gone`.
 */

export const MOCK_YOUTUBE_KEY = 'e2e-mock-youtube-key-000000000000';

export interface MockChannel {
  id: string;
  title: string;
  /** Without its `@`; empty for none. */
  handle: string;
  description: string;
}

export interface MockVideo {
  id: string;
  channelId: string;
  title: string;
  privacy: 'public' | 'unlisted';
}

type Colour = readonly [red: number, green: number, blue: number];

/** A picture as PNG; `colour` says what is at each point. */
function png(width: number, height: number, colour: (x: number, y: number) => Colour): Buffer {
  const rows = Array.from({ length: height }, (_, y) =>
    Buffer.from([0, ...Array.from({ length: width }, (_, x) => colour(x, y)).flat()]),
  );
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A colour of its own for every ID, always the same. */
function colourOf(id: string): Colour {
  const hue = [...id].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 360;
  const channel = (offset: number) => Math.round(128 + 80 * Math.cos((hue + offset) / 57.3));
  return [channel(0), channel(120), channel(240)];
}

/** A channel's picture: 96px square, in one colour. */
function channelPicture(id: string): Buffer {
  const colour = colourOf(id);
  return png(96, 96, () => colour);
}

/** A video's, as YouTube makes it: 4:3, with a wide picture between two black bars. */
function videoPicture(id: string): Buffer {
  const [red, green, blue] = colourOf(id);
  return png(480, 360, (x, y) => {
    if (y < 45 || y >= 315) return [0, 0, 0];
    // A light over a hill, to see which part of it a page shows.
    const light = (x - 330) ** 2 + (y - 130) ** 2 < 40 ** 2;
    const hill = y > 240 - 50 * Math.sin(x / 150);
    const shade = light ? 1.2 : hill ? 0.35 : 0.8;
    return [red * shade, green * shade, blue * shade];
  });
}

export function startMockYouTube(port: number): Promise<MockServer> {
  const channels = new Map<string, MockChannel>();
  const videos = new Map<string, MockVideo>();
  const origin = `http://localhost:${port}`;

  return serve(port, async (request, response, url) => {
    const query = url.searchParams;
    const asked = request.method === 'GET' && url.pathname.startsWith('/youtube/v3/');
    if (asked && (request.headers['x-goog-api-key'] !== MOCK_YOUTUBE_KEY || query.has('key'))) {
      json(response, 403, { error: { code: 403, errors: [{ reason: 'forbidden' }] } });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/youtube/v3/videos') {
      const items = (query.get('id') ?? '').split(',').flatMap((id) => {
        const video = videos.get(id);
        if (!video) return [];
        const { channelId, title, privacy } = video;
        return [
          {
            id,
            snippet: {
              ...{ channelId, title, description: '', liveBroadcastContent: 'none' },
              publishedAt: new Date(Date.now() - 3_600_000).toISOString(),
            },
            contentDetails: { duration: 'PT12M4S' },
            status: { privacyStatus: privacy },
            player: { embedWidth: '720', embedHeight: '405' },
          },
        ];
      });
      json(response, 200, { kind: 'youtube#videoListResponse', items });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/youtube/v3/channels') {
      const handle = query.get('forHandle')?.replace(/^@/, '').toLowerCase();
      if (handle === 'quota') {
        json(response, 403, { error: { code: 403, errors: [{ reason: 'quotaExceeded' }] } });
        return;
      }
      const found = [...channels.values()].find(
        (c) => c.id === query.get('id') || (handle && c.handle.toLowerCase() === handle),
      );
      const about = { kind: 'youtube#channelListResponse' };
      if (!found) {
        json(response, 200, about);
        return;
      }
      const url_ = `${origin}/picture/${found.id}.png`;
      json(response, 200, {
        ...about,
        items: [
          {
            id: found.id,
            snippet: {
              title: found.title,
              description: found.description,
              ...(found.handle ? { customUrl: `@${found.handle}` } : {}),
              thumbnails: { default: { url: url_ }, medium: { url: url_ }, high: { url: url_ } },
            },
          },
        ],
      });
      return;
    }
    const shown = /^\/picture\/(UC[A-Za-z0-9_-]{22})\.png$/.exec(url.pathname)?.[1];
    if (request.method === 'GET' && shown && channels.has(shown)) {
      response.writeHead(200, { 'Content-Type': 'image/png' });
      response.end(channelPicture(shown));
      return;
    }
    const video = /^\/vi\/([A-Za-z0-9_-]+)\/hqdefault\.jpg$/.exec(url.pathname)?.[1];
    if (request.method === 'GET' && video && !video.startsWith('gone')) {
      response.writeHead(200, { 'Content-Type': 'image/png' });
      response.end(videoPicture(video));
      return;
    }
    if (request.method === 'POST' && url.pathname === '/__mock/channel') {
      const form = await readForm(request);
      const id = form.get('id') ?? '';
      channels.set(id, {
        id,
        title: form.get('title') ?? '',
        handle: form.get('handle') ?? '',
        description: form.get('description') ?? '',
      });
      json(response, 200, { ok: true });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/__mock/video') {
      const form = await readForm(request);
      const id = form.get('id') ?? '';
      videos.set(id, {
        id,
        channelId: form.get('channelId') ?? '',
        title: form.get('title') ?? '',
        privacy: form.get('privacy') === 'unlisted' ? 'unlisted' : 'public',
      });
      json(response, 200, { ok: true });
    }
  });
}
