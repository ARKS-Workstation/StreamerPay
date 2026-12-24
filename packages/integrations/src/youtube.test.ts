import { describe, expect, it } from 'vitest';

import { YouTubeApiError, youTubeApi } from './youtube';

const ID = 'UC_x5XG1OV2P6uZZ5FSM9Ttw';
const item = (over: Record<string, unknown> = {}) => ({
  id: ID,
  snippet: {
    title: 'Maya Plays',
    description: 'Horror, mostly.\nSP-7K2Q',
    customUrl: '@mayaplays',
    thumbnails: {
      default: { url: 'https://yt3.ggpht.com/a=s88' },
      medium: { url: 'https://yt3.ggpht.com/a=s240' },
    },
    ...over,
  },
});

/** An API that knows channels by the parameter it is asked for. */
function answering(known: Record<string, unknown>, status = 200) {
  const calls: { url: URL; headers: Headers }[] = [];
  const fetch = ((input: string, init: RequestInit) => {
    const url = new URL(input);
    calls.push({ url, headers: new Headers(init.headers) });
    const by = ['id', 'forHandle', 'forUsername'].find((k) => url.searchParams.has(k)) ?? '';
    const found = known[`${by}=${url.searchParams.get(by) ?? ''}`];
    const body = status === 200 ? (found ? { items: [found] } : {}) : known.error;
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof globalThis.fetch;
  return { api: youTubeApi({ apiKey: 'key-key-key-key-key-key', fetch }), calls };
}

describe('YouTube channel lookup (plan 9.1, 10.2)', () => {
  it('reads a channel by its ID, with our key in a header and never in the address', async () => {
    const { api, calls } = answering({ [`id=${ID}`]: item() });
    expect(await api.channel({ by: 'id', id: ID })).toEqual({
      id: ID,
      title: 'Maya Plays',
      handle: 'mayaplays',
      description: 'Horror, mostly.\nSP-7K2Q',
      avatarUrl: 'https://yt3.ggpht.com/a=s240',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.origin + (calls[0]?.url.pathname ?? '')).toBe(
      'https://www.googleapis.com/youtube/v3/channels',
    );
    expect(calls[0]?.url.searchParams.get('part')).toBe('snippet');
    expect(calls[0]?.headers.get('x-goog-api-key')).toBe('key-key-key-key-key-key');
    expect(calls[0]?.url.href).not.toContain('key-key');
  });

  it('looks a name up as a handle, then as an old username, and the other way round', async () => {
    const asHandle = answering({ 'forHandle=@maya': item() });
    expect((await asHandle.api.channel({ by: 'name', name: 'maya', first: 'handle' }))?.id).toBe(
      ID,
    );
    expect(asHandle.calls).toHaveLength(1);
    const asUser = answering({ 'forUsername=maya': item({ customUrl: undefined }) });
    expect(await asUser.api.channel({ by: 'name', name: 'maya', first: 'handle' })).toMatchObject({
      id: ID,
      handle: null,
    });
    expect(asUser.calls.map((c) => [...c.url.searchParams.keys()].at(-1))).toEqual([
      'forHandle',
      'forUsername',
    ]);
    const old = answering({ 'forHandle=@maya': item() });
    expect((await old.api.channel({ by: 'name', name: 'maya', first: 'username' }))?.id).toBe(ID);
    expect(old.calls).toHaveLength(2);
  });

  it('gives null when YouTube knows no such channel, without a username nobody could have', async () => {
    const { api, calls } = answering({});
    expect(await api.channel({ by: 'name', name: 'マヤ.ちゃん', first: 'handle' })).toBeNull();
    expect(calls).toHaveLength(1);
    expect(await api.channel({ by: 'id', id: ID })).toBeNull();
    // An answer that is not a channel is none.
    const odd = answering({ [`id=${ID}`]: { id: 'nonsense', snippet: { title: 'x' } } });
    expect(await odd.api.channel({ by: 'id', id: ID })).toBeNull();
  });

  it('reports a refusal with YouTube’s reason, and an unreachable API as such', async () => {
    const { api } = answering({ error: { error: { errors: [{ reason: 'quotaExceeded' }] } } }, 403);
    await expect(api.channel({ by: 'id', id: ID })).rejects.toMatchObject({
      name: 'YouTubeApiError',
      status: 403,
      reason: 'quotaExceeded',
    });
    const down = youTubeApi({
      apiKey: 'key-key-key-key-key-key',
      fetch: (() => Promise.reject(new Error('ECONNRESET'))) as typeof globalThis.fetch,
    });
    await expect(down.channel({ by: 'id', id: ID })).rejects.toBeInstanceOf(YouTubeApiError);
  });
});
