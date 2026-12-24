import { crc32, deflateSync } from 'node:zlib';

import { json, readForm, serve, type MockServer } from './mock-http';

/**
 * A local stand-in for the YouTube Data API (M1a.26), so the UI checks prove a channel end to end
 * without YouTube. It answers `channels.list` by ID, handle and old username as the API does (no
 * `items` at all when nothing matches, an error object without our key), and serves the channels'
 * pictures. A check makes its own channel with `POST /__mock/channel`, and changes its description
 * the same way, as a creator would in YouTube Studio. The handle `quota` answers that the day's
 * quota is spent.
 */

export const MOCK_YOUTUBE_KEY = 'e2e-mock-youtube-key-000000000000';

export interface MockChannel {
  id: string;
  title: string;
  /** Without its `@`; empty for none. */
  handle: string;
  description: string;
}

/** A 96px square picture in one colour, as PNG. */
function picture(hue: number): Buffer {
  const size = 96;
  const channel = (offset: number) => Math.round(128 + 80 * Math.cos((hue + offset) / 57.3));
  const rgb = [channel(0), channel(120), channel(240)];
  const row = Buffer.from([0, ...Array.from({ length: size }, () => rgb).flat()]);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function startMockYouTube(port: number): Promise<MockServer> {
  const channels = new Map<string, MockChannel>();
  const origin = `http://localhost:${port}`;

  return serve(port, async (request, response, url) => {
    if (request.method === 'GET' && url.pathname === '/youtube/v3/channels') {
      const query = url.searchParams;
      if (request.headers['x-goog-api-key'] !== MOCK_YOUTUBE_KEY || query.has('key')) {
        json(response, 403, { error: { code: 403, errors: [{ reason: 'forbidden' }] } });
        return;
      }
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
      response.end(picture([...shown].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 360));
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
    }
  });
}
