import { afterEach, describe, expect, it, vi } from 'vitest';

import { consolePost, consoleRequest, LOST_QUESTION } from './console-ui/console-request';

const answering = (answer: () => Promise<Response>) => {
  const fetching = vi.fn<(path: string, init: RequestInit) => Promise<Response>>(answer);
  vi.stubGlobal('fetch', fetching);
  return fetching;
};
const LOST = 'We couldn’t reach StreamerPay. Reload to see whether it changed.';

describe('the console’s requests', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('posts JSON, and gives back what the route answers', async () => {
    const fetching = answering(async () => Response.json({ id: 'v1' }));
    const answer = await consoleRequest<{ id: string }>('/console/api/variants', { step: 'e1' });
    expect(answer).toEqual({ ok: true, value: { id: 'v1' } });
    const [path, init] = fetching.mock.calls[0] ?? [];
    expect(path).toBe('/console/api/variants');
    expect(init).toMatchObject({ method: 'POST', body: '{"step":"e1"}' });
    expect(await consolePost('/console/api/variants')).toBeUndefined();
  });

  it('gives back the route’s own words when it refuses', async () => {
    // The email of a queue item says what is wrong in each field, too.
    const error = {
      code: 'already_decided',
      message: 'Another founder decided this.',
      problems: [{ field: 'text', says: 'It has no text' }],
    };
    answering(async () => Response.json({ error }, { status: 409 }));
    const { code, message } = error;
    const refused = { ok: false, code, message, error };
    expect(await consoleRequest('/console/api/queue/1/decide')).toEqual(refused);
    expect(await consolePost('/console/api/queue/1/decide')).toBe(error.message);
    // A failure with no words of its own, such as a proxy's page.
    answering(async () => new Response('<h1>Bad gateway</h1>', { status: 502 }));
    expect(await consoleRequest('/console/api/switches/x')).toEqual({
      ok: false,
      code: 'unknown',
      message: 'That didn’t work. Try again.',
      error: null,
    });
  });

  it.each([
    ['the connection drops', async () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the answer is cut off', async () => new Response('{"id":', { status: 200 })],
  ])('never throws: %s', async (_, answer) => {
    answering(answer);
    // A change may have been made, with only its answer lost; a question costs nothing to repeat.
    expect(await consolePost('/console/api/switches/x', { on: false })).toBe(LOST);
    expect(await consoleRequest('/console/api/games/lookup', {}, LOST_QUESTION)).toEqual({
      ok: false,
      code: 'unreachable',
      message: LOST_QUESTION,
      error: null,
    });
  });
});
