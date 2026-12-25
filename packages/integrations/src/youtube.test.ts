import { describe, expect, it } from 'vitest';

import { YouTubeStandIn } from './fixtures/youtube-stand-in';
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

describe('YouTube video lookup (plan 10.2)', () => {
  const VIDEO = 'k3Vq9ZtLw2M';
  const world = () => {
    const youTube = new YouTubeStandIn();
    return { youTube, api: youTubeApi(youTube.settings) };
  };

  it('reads what a video says, how long it is and whether anyone can find it, in one call', async () => {
    const { youTube, api } = world();
    youTube.videos.set(VIDEO, {
      channelId: ID,
      title: 'Night Shift: Dubai | all endings',
      description: 'Line one\nLine two',
      tags: ['horror', 'night shift dubai'],
      publishedAt: new Date('2026-12-24T18:00:11Z'),
      duration: 'PT1H2M3S',
    });
    expect(await api.videos([VIDEO, 'g0neG0neG0n', VIDEO])).toEqual([
      {
        id: VIDEO,
        channelId: ID,
        title: 'Night Shift: Dubai | all endings',
        description: 'Line one\nLine two',
        tags: ['horror', 'night shift dubai'],
        publishedAt: new Date('2026-12-24T18:00:11Z'),
        durationSeconds: 3723,
        tall: false,
        isPublic: true,
        broadcast: 'none',
        scheduledStartAt: null,
        startedAt: null,
        endedAt: null,
      },
    ]);
    expect(youTube.calls).toEqual([`videos.list ${VIDEO},g0neG0neG0n`]);
    expect(await api.videos([])).toEqual([]);
    expect(youTube.calls).toHaveLength(1);
  });

  it('knows a stream before, while and after it is on', async () => {
    const { youTube, api } = world();
    const [soon, start, end] = ['18:00', '18:04', '20:31'].map(
      (at) => new Date(`2026-12-24T${at}:00Z`),
    ) as [Date, Date, Date];
    const seen = async (video: object) => {
      youTube.videos.set(VIDEO, { channelId: ID, ...video });
      const [found] = await api.videos([VIDEO]);
      return found;
    };
    expect(
      await seen({ broadcast: 'upcoming', scheduledStartAt: soon, duration: 'P0D' }),
    ).toMatchObject({
      broadcast: 'upcoming',
      ...{ scheduledStartAt: soon, startedAt: null, endedAt: null, durationSeconds: null },
    });
    expect(
      await seen({ broadcast: 'live', scheduledStartAt: soon, startedAt: start, duration: 'P0D' }),
    ).toMatchObject({ broadcast: 'live', startedAt: start, endedAt: null, durationSeconds: null });
    expect(await seen({ startedAt: start, endedAt: end, duration: 'PT2H27M' })).toMatchObject({
      broadcast: 'none',
      ...{ startedAt: start, endedAt: end, durationSeconds: 8820 },
    });
  });

  it.each([
    ['PT45S', 45],
    ['PT3M', 180],
    ['PT11H54M59S', 42_899],
    ['P1DT2H', 93_600],
    ['P2W', 1_209_600],
    ['P0D', null],
    ['PT0S', null],
    ['12:04', null],
    ['', null],
  ])('reads the duration %s', async (duration, expected) => {
    const { youTube, api } = world();
    youTube.videos.set(VIDEO, { channelId: ID, duration });
    expect((await api.videos([VIDEO]))[0]?.durationSeconds).toBe(expected);
  });

  it.each([
    ['upright', [1080, 1920], true],
    ['square', [1080, 1080], true],
    ['almost square', [1080, 1079], false],
    ['wide', [1920, 1080], false],
    ['of no known shape', null, null],
  ] as const)('says of a video that is %s', async (_shape, shape, tall) => {
    const { youTube, api } = world();
    youTube.videos.set(VIDEO, { channelId: ID, shape });
    expect((await api.videos([VIDEO]))[0]?.tall).toBe(tall);
  });

  it('gives an unlisted video as one that is not public, and a private one not at all', async () => {
    const { youTube, api } = world();
    youTube.videos.set(VIDEO, { channelId: ID, privacy: 'unlisted' });
    youTube.videos.set('pr1vatePr1v', { channelId: ID, privacy: 'private' });
    expect(await api.videos([VIDEO, 'pr1vatePr1v'])).toMatchObject([
      { id: VIDEO, isPublic: false },
    ]);
  });

  it('asks for fifty at a time', async () => {
    const { youTube, api } = world();
    const ids = Array.from({ length: 120 }, (_, i) => `v${String(i).padStart(10, 'x')}`);
    for (const id of ids) youTube.videos.set(id, { channelId: ID });
    expect((await api.videos(ids)).map(({ id }) => id)).toEqual(ids);
    expect(youTube.calls).toHaveLength(3);
  });

  it('passes over an answer that is no video, or not one that was asked for', async () => {
    const items = [
      null,
      { id: VIDEO },
      { id: 'an0therV1de', snippet: { channelId: ID, title: 'Not asked for' } },
      { id: 'b0rkedB0rke', snippet: { channelId: ID, tags: 'horror', publishedAt: 'soon' } },
    ];
    const api = youTubeApi({
      apiKey: 'key-key-key-key-key-key',
      fetch: (() => Promise.resolve(Response.json({ items }))) as typeof globalThis.fetch,
    });
    expect(await api.videos([VIDEO, 'b0rkedB0rke'])).toEqual([
      {
        ...{ id: 'b0rkedB0rke', channelId: ID, title: '', description: '', tags: [] },
        ...{ publishedAt: null, durationSeconds: null, tall: null, isPublic: false },
        ...{ broadcast: 'none', scheduledStartAt: null, startedAt: null, endedAt: null },
      },
    ]);
  });

  it('says when the day’s quota is used up, and never an ID in an error', async () => {
    const { youTube, api } = world();
    const failure = async (how: string | number | Error) => {
      youTube.fail(how);
      const error = await api.videos([VIDEO]).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(YouTubeApiError);
      expect(JSON.stringify([String(error), error])).not.toContain(VIDEO);
      return error as YouTubeApiError;
    };
    expect(await failure('quotaExceeded')).toMatchObject({ status: 403, quotaUsedUp: true });
    expect(await failure('rateLimitExceeded')).toMatchObject({ status: 403, quotaUsedUp: false });
    expect(await failure(503)).toMatchObject({ status: 503, reason: null, quotaUsedUp: false });
    expect(await failure(new TypeError('fetch failed'))).toMatchObject({ status: null });
  });

  it('stops when its caller does', async () => {
    const { api } = world();
    const reason = new Error('the job ran out of time');
    await expect(api.videos([VIDEO], { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  });
});

describe('YouTube uploads (plan 10.2)', () => {
  const OTHER = 'UCs0me0nesE1sesChanne1_b';
  const world = () => {
    const youTube = new YouTubeStandIn();
    youTube.channels.set(ID, { title: 'Maya Plays', handle: '@mayaplays' });
    return { youTube, api: youTubeApi(youTube.settings) };
  };

  it('gives a channel’s age and the playlist of its uploads, fifty channels a call', async () => {
    const { youTube, api } = world();
    expect(await api.channels([ID, OTHER, ID])).toEqual([
      {
        ...{ id: ID, title: 'Maya Plays', handle: 'mayaplays', description: '' },
        ...{ avatarUrl: 'https://yt3.ggpht.com/fixture=s240', uploads: 'UU_x5XG1OV2P6uZZ5FSM9Ttw' },
        ...{ createdAt: new Date('2019-05-02T09:30:00Z'), subscribers: 120 },
      },
    ]);
    expect(youTube.calls).toEqual([`channels.list ${ID},${OTHER}`]);
    const ids = Array.from({ length: 60 }, (_, i) => `UC${String(i).padStart(22, 'x')}`);
    for (const id of ids) youTube.channels.set(id, {});
    expect((await api.channels(ids)).map(({ id }) => id)).toEqual(ids);
    expect(youTube.calls).toHaveLength(3);
    expect(await api.channels([])).toEqual([]);
  });

  it('gives the number of subscribers, unless the channel keeps it to itself', async () => {
    const { youTube, api } = world();
    const subscribers = async (number: number | null) => {
      youTube.channels.set(ID, { subscribers: number });
      return (await api.channels([ID]))[0]?.subscribers;
    };
    expect(await subscribers(1240)).toBe(1240);
    expect(await subscribers(0)).toBe(0);
    // YouTube says 0 for these, and that it is hidden.
    expect(await subscribers(null)).toBeNull();
  });

  it('lists the latest uploads that everyone can see, newest first, in one call', async () => {
    const { youTube, api } = world();
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 24, 18, minute));
    for (let i = 0; i < 55; i += 1) {
      youTube.videos.set(`v${String(i).padStart(10, 'x')}`, { channelId: ID, publishedAt: at(i) });
    }
    youTube.videos.set('an0therV1de', { channelId: OTHER, publishedAt: at(58) });
    youTube.videos.set('un1istedV1d', { channelId: ID, privacy: 'unlisted', publishedAt: at(57) });
    youTube.videos.set('newestV1deo', {
      ...{ channelId: ID, title: 'SZR', description: 'A first look', publishedAt: at(56) },
    });
    const uploads = await api.uploads('UU_x5XG1OV2P6uZZ5FSM9Ttw');
    expect(uploads).toHaveLength(50);
    expect(uploads[0]).toEqual({
      ...{ videoId: 'newestV1deo', title: 'SZR', description: 'A first look' },
      publishedAt: at(56),
    });
    expect(uploads[1]).toMatchObject({ videoId: 'vxxxxxxxx54' });
    expect(youTube.calls).toEqual(['playlistItems.list UU_x5XG1OV2P6uZZ5FSM9Ttw']);
  });

  it('takes a channel that has published nothing for one without uploads', async () => {
    const { youTube, api } = world();
    expect(await api.uploads('UU_x5XG1OV2P6uZZ5FSM9Ttw')).toEqual([]);
    youTube.fail(503);
    await expect(api.uploads('UU_x5XG1OV2P6uZZ5FSM9Ttw')).rejects.toMatchObject({ status: 503 });
  });
});

describe('YouTube’s quota (plan 10.2)', () => {
  const world = (allowed = Number.POSITIVE_INFINITY) => {
    const youTube = new YouTubeStandIn();
    const spent: string[] = [];
    let refusals = 0;
    const api = youTubeApi({
      ...youTube.settings,
      meter: {
        spend: async (call, units) => {
          if (spent.length >= allowed) return false;
          spent.push(`${call} ${units}`);
          return true;
        },
        refused: async () => {
          refusals += 1;
        },
      },
    });
    return { youTube, api, spent, refusals: () => refusals };
  };

  it('is counted for every call, answered or not, before it is made', async () => {
    const { youTube, api, spent, refusals } = world();
    youTube.channels.set(ID, {});
    await api.videos(Array.from({ length: 51 }, (_, i) => `v${String(i).padStart(10, 'x')}`));
    await api.channels([ID]);
    await api.uploads('UU_x5XG1OV2P6uZZ5FSM9Ttw');
    youTube.fail(new TypeError('fetch failed'));
    await expect(api.channel({ by: 'id', id: ID })).rejects.toBeInstanceOf(YouTubeApiError);
    expect(spent).toEqual([
      ...['videos.list 1', 'videos.list 1', 'channels.list 1', 'playlistItems.list 1'],
      'channels.list 1',
    ]);
    expect(youTube.calls).toHaveLength(spent.length);
    expect(refusals()).toBe(0);
  });

  it('is not touched once there is none to spend, which reads like YouTube’s own refusal', async () => {
    const { youTube, api } = world(1);
    await api.videos(['k3Vq9ZtLw2M']);
    await expect(api.videos(['k3Vq9ZtLw2M'])).rejects.toMatchObject({
      ...{ name: 'YouTubeApiError', status: null, quotaUsedUp: true },
    });
    expect(youTube.calls).toHaveLength(1);
  });

  it('is said to be used up when YouTube says so, and only then', async () => {
    const { youTube, api, refusals } = world();
    for (const how of [503, 'rateLimitExceeded', 'quotaExceeded']) {
      youTube.fail(how);
      await expect(api.videos(['k3Vq9ZtLw2M'])).rejects.toBeInstanceOf(YouTubeApiError);
    }
    expect(refusals()).toBe(1);
  });
});
