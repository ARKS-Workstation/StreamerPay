import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vitest';

import { shortsPage } from './youtube-shorts';

const VIDEO = 'k3Vq9ZtLw2M';

/** YouTube's site, giving these answers one after another. */
function site(...answers: (Response | Error)[]) {
  const asked: string[] = [];
  const page = shortsPage({
    fetch: ((url: string, init: RequestInit) => {
      asked.push(`${init.method} ${url} ${init.redirect}`);
      const answer = answers.shift() ?? new Error('nothing more to say');
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    }) as typeof globalThis.fetch,
  });
  return { asked, page };
}
const answer = (status: number, location?: string) =>
  new Response(null, { status, headers: location ? { location } : {} });

describe('whether a video opens as a Short (P19)', () => {
  it('is yes when its page opens, and nothing is followed to find out', async () => {
    const { asked, page } = site(answer(200));
    expect(await page(VIDEO)).toBe(true);
    expect(asked).toEqual([`HEAD https://www.youtube.com/shorts/${VIDEO} manual`]);
  });

  it('is no when that leads to the video’s usual page', async () => {
    for (const [status, location] of [
      [303, `https://www.youtube.com/watch?v=${VIDEO}`],
      [302, `/watch?v=${VIDEO}&feature=share`],
      [301, `https://m.youtube.com/watch?app=m&v=${VIDEO}`],
    ] as const) {
      expect(await site(answer(status, location)).page(VIDEO), location).toBe(false);
    }
  });

  it('reads a real answer the same way: a redirect is seen, not followed', async () => {
    const asked: string[] = [];
    const server = http.createServer((request, response) => {
      asked.push(`${request.method} ${request.url}`);
      const to = request.url?.replace('/shorts/', 'https://www.youtube.com/watch?v=');
      if (request.url?.endsWith(VIDEO)) response.writeHead(303, { location: to }).end();
      else response.writeHead(200, { 'content-type': 'text/html' }).end('<html>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const here = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const page = shortsPage({
      fetch: ((url: string, init: RequestInit) =>
        fetch(url.replace('https://www.youtube.com', here), init)) as typeof globalThis.fetch,
    });
    try {
      expect([await page(VIDEO), await page('aSh0rtaSh0r')]).toEqual([false, true]);
      expect(asked).toEqual([`HEAD /shorts/${VIDEO}`, 'HEAD /shorts/aSh0rtaSh0r']);
    } finally {
      server.close();
    }
  });

  it.each([
    ['a page about cookies', 302, `https://consent.youtube.com/m?continue=%2Fshorts%2F${VIDEO}`],
    ['a page to sign in on', 302, 'https://accounts.google.com/ServiceLogin'],
    ['another video', 303, 'https://www.youtube.com/watch?v=an0therV1de'],
    ['the home page', 302, 'https://www.youtube.com/'],
    ['another site', 302, `https://youtube.com.evil.test/watch?v=${VIDEO}`],
    ['nowhere', 302, undefined],
    ['nonsense', 302, 'https://['],
    ['no page', 204, undefined],
    ['too many requests', 429, undefined],
    ['a page that is not there', 404, undefined],
    ['an error', 503, undefined],
  ])('is not known from %s', async (_what, status, location) => {
    expect(await site(answer(status, location)).page(VIDEO)).toBeNull();
  });

  it('is not known when YouTube cannot be reached, or not in time', async () => {
    expect(await site(new TypeError('fetch failed')).page(VIDEO)).toBeNull();
    const never = shortsPage({
      timeoutMs: 20,
      fetch: ((_url: string, { signal }: RequestInit) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason as Error));
        })) as typeof globalThis.fetch,
    });
    expect(await never(VIDEO)).toBeNull();
  });

  it('ends with the job that asks', async () => {
    const stop = new AbortController();
    const asking = shortsPage({
      fetch: ((_url: string, { signal }: RequestInit) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason as Error));
          stop.abort(new Error('the worker stops'));
        })) as typeof globalThis.fetch,
    })(VIDEO, { signal: stop.signal });
    await expect(asking).rejects.toThrow('the worker stops');
    const { asked, page } = site(answer(200));
    await expect(page(VIDEO, { signal: stop.signal })).rejects.toThrow('the worker stops');
    expect(asked).toEqual([]);
  });
});
