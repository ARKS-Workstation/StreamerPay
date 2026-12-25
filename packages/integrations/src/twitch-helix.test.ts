import { describe, expect, it } from 'vitest';

import { IGDB } from './fixtures/igdb';
import { HELIX, recorded, type RecordedAnswer } from './fixtures/twitch-helix';
import { TwitchApiError } from './twitch';
import { TwitchRateLimitedError } from './twitch-app';
import { twitchHelix, type TwitchHelixSettings } from './twitch-helix';

const SECRET = 'fixture-client-secret-value';

interface Sent {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
}

type Reply = RecordedAnswer | Response | Error;

/**
 * Twitch as recorded: the token endpoint gives `app-token-1`, `app-token-2`, ... and Helix the
 * given replies in order. Time only passes when the client sleeps, so waits are exact.
 */
function twitch(replies: Reply[], settings: Partial<TwitchHelixSettings> = {}) {
  let now = 1_797_000_000_000;
  let tokens = 0;
  const sent: Sent[] = [];
  const slept: number[] = [];
  const queue = [...replies];
  const tokenReplies: Reply[] = [];
  const fetch = ((input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const call = {
      method: init.method ?? 'GET',
      url,
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? init.body : '',
    };
    sent.push(call);
    let reply: Reply | undefined;
    if (url.pathname === '/oauth2/token') {
      tokens += 1;
      reply = tokenReplies.shift() ?? {
        ...HELIX.token,
        body: { ...HELIX.token.body, access_token: `app-token-${tokens}` },
      };
    } else {
      reply = queue.shift();
    }
    if (!reply) return Promise.reject(new Error(`unexpected call to ${url.pathname}`));
    if (reply instanceof Error) return Promise.reject(reply);
    return Promise.resolve(reply instanceof Response ? reply : recorded(reply));
  }) as typeof globalThis.fetch;
  const client = twitchHelix({
    clientId: 'clientid123456',
    clientSecret: SECRET,
    fetch,
    clock: () => now,
    sleep: (ms) => {
      slept.push(ms);
      now += ms;
      return Promise.resolve();
    },
    ...settings,
  });
  return {
    client,
    slept,
    tokenReplies,
    later: (ms: number) => {
      now += ms;
    },
    tokenCalls: () => sent.filter((call) => call.url.pathname === '/oauth2/token'),
    calls: () => sent.filter((call) => call.url.pathname.startsWith('/helix/')),
  };
}

const bearer = (call: Sent | undefined) => call?.headers.get('authorization');

describe('the Twitch app access token (plan 10.1)', () => {
  it('is asked for once with the application credentials, then reused', async () => {
    const t = twitch([HELIX.users, HELIX.users]);
    await t.client.users({ ids: ['141981764'] });
    await t.client.users({ ids: ['141981764'] });
    expect(t.tokenCalls()).toHaveLength(1);
    const ask = t.tokenCalls()[0];
    expect(ask?.method).toBe('POST');
    expect(ask?.url.toString()).toBe('https://id.twitch.tv/oauth2/token');
    expect(ask?.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(ask?.body))).toEqual({
      client_id: 'clientid123456',
      client_secret: SECRET,
      grant_type: 'client_credentials',
    });
    for (const call of t.calls()) {
      expect(bearer(call)).toBe('Bearer app-token-1');
      expect(call.headers.get('client-id')).toBe('clientid123456');
    }
  });

  it('is asked for once by calls that start together', async () => {
    const t = twitch([HELIX.users, HELIX.streamsEmpty, HELIX.users]);
    await Promise.all([
      t.client.users({ ids: ['1'] }),
      t.client.streamsByUser(['1']),
      t.client.users({ ids: ['2'] }),
    ]);
    expect(t.tokenCalls()).toHaveLength(1);
    expect(t.calls()).toHaveLength(3);
  });

  it('is renewed an hour before it runs out', async () => {
    const t = twitch([HELIX.users, HELIX.users, HELIX.users]);
    await t.client.users({ ids: ['1'] });
    t.later((HELIX.token.body.expires_in - 3601) * 1000);
    await t.client.users({ ids: ['1'] });
    expect(t.tokenCalls()).toHaveLength(1);
    t.later(2000);
    await t.client.users({ ids: ['1'] });
    expect(t.tokenCalls()).toHaveLength(2);
    expect(bearer(t.calls()[2])).toBe('Bearer app-token-2');
  });

  it('is replaced once when Twitch refuses it, and the call goes through', async () => {
    const t = twitch([HELIX.unauthorized, HELIX.users, HELIX.users]);
    expect(await t.client.users({ ids: ['141981764'] })).toHaveLength(1);
    expect(t.calls().map(bearer)).toEqual(['Bearer app-token-1', 'Bearer app-token-2']);
    await t.client.users({ ids: ['141981764'] });
    expect(t.tokenCalls()).toHaveLength(2);
    expect(bearer(t.calls()[2])).toBe('Bearer app-token-2');
  });

  it('is replaced once for calls refused together', async () => {
    const t = twitch([HELIX.unauthorized, HELIX.unauthorized, HELIX.users, HELIX.users]);
    await Promise.all([t.client.users({ ids: ['1'] }), t.client.users({ ids: ['2'] })]);
    expect(t.tokenCalls()).toHaveLength(2);
  });

  it('gives up on a second refusal rather than asking for tokens for ever', async () => {
    const t = twitch([HELIX.unauthorized, HELIX.unauthorized]);
    const failed = await t.client.users({ ids: ['1'] }).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(TwitchApiError);
    expect((failed as TwitchApiError).status).toBe(401);
    expect(t.tokenCalls()).toHaveLength(2);
  });

  it('reports refused credentials without repeating them, and asks again next time', async () => {
    const t = twitch([HELIX.users]);
    t.tokenReplies.push(HELIX.tokenRefused);
    const failed = await t.client.users({ ids: ['1'] }).catch((error: unknown) => error);
    expect(String(failed)).toContain('no app access token (HTTP 403: invalid client secret)');
    expect(String(failed)).not.toContain(SECRET);
    expect(t.calls()).toHaveLength(0);
    expect(await t.client.users({ ids: ['141981764'] })).toHaveLength(1);
  });

  it('refuses an answer without a usable token', async () => {
    for (const body of [{}, { access_token: '' }, { access_token: 'a b', expires_in: 10 }, null]) {
      const t = twitch([]);
      t.tokenReplies.push({ ...HELIX.token, body });
      await expect(t.client.users({ ids: ['1'] })).rejects.toThrow(/cannot use/);
    }
  });
});

describe("Twitch's rate limit (plan 10.1)", () => {
  // The fixtures' reset is 60 seconds after the test's clock starts.
  const empty = { 'ratelimit-remaining': '0' };

  it('holds the next call until the reset once an answer empties the bucket', async () => {
    const t = twitch([recorded(HELIX.users, empty), HELIX.users]);
    await t.client.users({ ids: ['1'] });
    expect(t.slept).toEqual([]);
    t.later(15_000);
    await t.client.users({ ids: ['1'] });
    expect(t.slept).toEqual([45_000]);
  });

  it('waits out a 429 and sends the same call again', async () => {
    const t = twitch([HELIX.rateLimited, HELIX.streamsByUser]);
    expect(await t.client.streamsByUser(['141981764', '98765'])).toHaveLength(1);
    expect(t.slept).toEqual([60_000]);
    expect(t.calls().map((call) => call.url.search)).toEqual([
      '?user_id=141981764&user_id=98765&first=100',
      '?user_id=141981764&user_id=98765&first=100',
    ]);
  });

  it('waits a second to a minute, whatever the reset header says', async () => {
    for (const [reset, wait] of [
      ['1796999999', 1000],
      ['1797009999', 60_000],
      ['soon', 60_000],
    ] as const) {
      const t = twitch([
        recorded(HELIX.rateLimited, { 'ratelimit-reset': reset }),
        HELIX.streamsEmpty,
      ]);
      await t.client.streamsByUser(['1']);
      expect(t.slept, reset).toEqual([wait]);
    }
  });

  it('fails at once, saying when to come back, for a caller who will not wait', async () => {
    const t = twitch([HELIX.rateLimited], { maxWaitMs: 2000 });
    const failed = await t.client.users({ ids: ['1'] }).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(TwitchRateLimitedError);
    expect((failed as TwitchRateLimitedError).retryAt).toEqual(new Date(1_797_000_060_000));
    // The next call is held too, without bothering Twitch.
    await expect(t.client.users({ ids: ['1'] })).rejects.toBeInstanceOf(TwitchRateLimitedError);
    expect(t.calls()).toHaveLength(1);
    expect(t.slept).toEqual([]);
  });

  it('gives up after a third 429 in a row', async () => {
    const t = twitch([HELIX.rateLimited, HELIX.rateLimited, HELIX.rateLimited, HELIX.users]);
    await expect(t.client.users({ ids: ['1'] })).rejects.toBeInstanceOf(TwitchRateLimitedError);
    expect(t.calls()).toHaveLength(3);
  });
});

describe('Twitch failing (plan 10.1)', () => {
  it('is tried once more after a 5xx or a dropped connection', async () => {
    for (const first of [HELIX.unavailable, new Error('ECONNRESET')]) {
      const t = twitch([first, HELIX.users]);
      expect(await t.client.users({ ids: ['141981764'] })).toHaveLength(1);
      expect(t.slept).toEqual([1000]);
    }
  });

  it('is an error the second time, for the job to try again later', async () => {
    const down = twitch([HELIX.unavailable, HELIX.unavailable]);
    const failed = await down.client.users({ ids: ['1'] }).catch((error: unknown) => error);
    expect((failed as TwitchApiError).status).toBe(503);
    const reset = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    const gone = twitch([reset, reset]);
    await expect(gone.client.users({ ids: ['1'] })).rejects.toThrow(
      'Twitch could not be reached: fetch failed (ECONNRESET)',
    );
  });

  it('gives up on an answer that does not come in time', async () => {
    let calls = 0;
    const never = ((input: string, init: RequestInit = {}) => {
      if (input.includes('/oauth2/token')) return Promise.resolve(recorded(HELIX.token));
      calls += 1;
      return new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
      });
    }) as typeof globalThis.fetch;
    const t = twitch([], { fetch: never, timeoutMs: 20 });
    await expect(t.client.users({ ids: ['1'] })).rejects.toThrow(/could not be reached/);
    expect(calls).toBe(2);
  });

  it('stops when the caller does, without another try', async () => {
    const controller = new AbortController();
    let calls = 0;
    const fetch = ((input: string) => {
      if (input.includes('/oauth2/token')) return Promise.resolve(recorded(HELIX.token));
      calls += 1;
      controller.abort(new Error('the job ran out of time'));
      return Promise.reject(new Error('aborted'));
    }) as typeof globalThis.fetch;
    const t = twitch([], { fetch });
    const call = t.client.users({ ids: ['1'] }, { signal: controller.signal });
    await expect(call).rejects.toThrow('the job ran out of time');
    expect(calls).toBe(1);
  });

  it('is an error, not a guess, when an answer is not what the API documents', async () => {
    for (const body of [null, {}, { data: 'none' }, { data: [{ hello: 'world' }] }]) {
      const t = twitch([{ ...HELIX.streamsByUser, body }]);
      await expect(t.client.streamsByUser(['1'])).rejects.toBeInstanceOf(TwitchApiError);
    }
    const page = twitch([new Response('<html>Bad gateway</html>', { status: 200 })]);
    await expect(page.client.users({ ids: ['1'] })).rejects.toBeInstanceOf(TwitchApiError);
  });
});

describe('Get Users', () => {
  it('reads accounts by ID and by login', async () => {
    const t = twitch([HELIX.users]);
    expect(
      await t.client.users({ ids: ['141981764', '141981764'], logins: ['MossyRook'] }),
    ).toEqual([
      {
        id: '141981764',
        login: 'mossyrook',
        displayName: 'MossyRook',
        avatarUrl: 'https://static-cdn.jtvnw.net/jtv_user_pictures/fixture-300x300.png',
        createdAt: new Date('2016-12-14T20:32:28Z'),
      },
    ]);
    expect(t.calls()[0]?.url.toString()).toBe(
      'https://api.twitch.tv/helix/users?id=141981764&login=mossyrook',
    );
  });

  it('gives an account whose age Twitch does not say, without one', async () => {
    const [{ created_at: _age, ...user } = {}] = HELIX.users.body.data;
    const t = twitch([{ ...HELIX.users, body: { data: [user] } }]);
    expect(await t.client.users({ ids: ['141981764'] })).toMatchObject([{ createdAt: null }]);
  });

  it('asks for at most 100 accounts at a time, and for none not at all', async () => {
    const t = twitch([HELIX.users, HELIX.users, HELIX.users]);
    await t.client.users({ ids: Array.from({ length: 250 }, (_, i) => String(i + 1)) });
    expect(t.calls().map((call) => call.url.searchParams.getAll('id').length)).toEqual([
      100, 100, 50,
    ]);
    expect(await twitch([]).client.users({})).toEqual([]);
    expect(await twitch([]).client.streamsByUser([])).toEqual([]);
    expect(await twitch([]).client.streamsByGame([])).toEqual({ streams: [], complete: true });
  });

  it('refuses a malformed ID before anything is sent', async () => {
    const t = twitch([]);
    await expect(t.client.users({ ids: ['1&login=x'] })).rejects.toBeInstanceOf(TypeError);
    await expect(t.client.streamsByGame([''])).rejects.toBeInstanceOf(TypeError);
    expect(t.calls()).toHaveLength(0);
  });
});

describe('Get Videos (plan 9.2)', () => {
  it('says when the newest video of a channel was made, or that it has none', async () => {
    const t = twitch([HELIX.videos, HELIX.videosNone]);
    expect(await t.client.latestVideoAt('141981764')).toEqual(new Date('2026-12-20T18:00:02Z'));
    expect(await t.client.latestVideoAt('98765')).toBeNull();
    expect(t.calls().map(({ url }) => url.toString())).toEqual([
      'https://api.twitch.tv/helix/videos?user_id=141981764&first=1',
      'https://api.twitch.tv/helix/videos?user_id=98765&first=1',
    ]);
  });

  it('takes nothing for a date that is none, and no ID that is not one', async () => {
    const [video] = HELIX.videos.body.data;
    const odd = { data: [{ ...video, created_at: 'yesterday' }], pagination: {} };
    const t = twitch([{ ...HELIX.videos, body: odd }]);
    await expect(t.client.latestVideoAt('141981764')).rejects.toThrow(/unknown shape/);
    await expect(t.client.latestVideoAt('1&first=9')).rejects.toBeInstanceOf(TypeError);
    expect(t.calls()).toHaveLength(1);
  });
});

describe('Get Channel Followers (P35)', () => {
  it('says how many follow a channel, and nothing about who', async () => {
    const t = twitch([HELIX.followers]);
    expect(await t.client.followers('141981764')).toBe(1240);
    expect(t.calls().map(({ url }) => url.toString())).toEqual([
      'https://api.twitch.tv/helix/channels/followers?broadcaster_id=141981764&first=1',
    ]);
  });

  it('takes nothing for a number that is none, and no ID that is not one', async () => {
    for (const total of [undefined, null, '1240', -1, 12.5]) {
      const t = twitch([{ ...HELIX.followers, body: { total, data: [], pagination: {} } }]);
      await expect(t.client.followers('141981764'), String(total)).rejects.toThrow(/no number/);
    }
    const t = twitch([HELIX.followers]);
    await expect(t.client.followers('1&first=9')).rejects.toBeInstanceOf(TypeError);
    expect(t.calls()).toEqual([]);
  });
});

describe('Get Streams (T43)', () => {
  it('says which of the given channels are live, with category, title, start and viewers', async () => {
    const t = twitch([HELIX.streamsByUser]);
    expect(await t.client.streamsByUser(['141981764', '98765'])).toEqual([
      {
        id: '40952121085',
        userId: '141981764',
        gameId: '900001',
        title: 'Night one, lights off',
        startedAt: new Date('2026-12-24T18:04:21Z'),
        viewers: 312,
      },
    ]);
  });

  it('gives a stream without its viewers when Twitch does not say how many there are', async () => {
    const [stream] = HELIX.streamsByUser.body.data;
    for (const viewer_count of [undefined, '312', -1]) {
      const body = { data: [{ ...stream, viewer_count }], pagination: {} };
      const t = twitch([{ ...HELIX.streamsByUser, body }]);
      expect(await t.client.streamsByUser(['141981764'])).toMatchObject([{ viewers: null }]);
    }
  });

  it('gives an empty list while Twitch has nothing yet', async () => {
    expect(await twitch([HELIX.streamsEmpty]).client.streamsByUser(['141981764'])).toEqual([]);
  });

  it('reads every page of a category, counting a stream that moved between pages once', async () => {
    const t = twitch([HELIX.streamsByGamePage1, HELIX.streamsByGamePage2]);
    const { streams, complete } = await t.client.streamsByGame(['900001']);
    expect(streams.map((stream) => [stream.id, stream.gameId])).toEqual([
      ['40952121085', '900001'],
      ['40952121086', '900001'],
      ['40952121087', null],
    ]);
    expect(complete).toBe(true);
    expect(t.calls().map((call) => call.url.search)).toEqual([
      '?game_id=900001&first=100',
      '?game_id=900001&first=100&after=eyJiIjp7IkN1cnNvciI6IjIifX0',
    ]);
  });

  it('stops, and says so, when the pages do not end', async () => {
    const same = twitch([HELIX.streamsByGamePage1, HELIX.streamsByGamePage1]);
    expect((await same.client.streamsByGame(['900001'])).complete).toBe(false);
    const endless = twitch(
      Array.from({ length: 60 }, (_, i) => ({
        ...HELIX.streamsByGamePage1,
        body: { ...HELIX.streamsByGamePage1.body, pagination: { cursor: `page-${i}` } },
      })),
    );
    expect((await endless.client.streamsByGame(['900001'])).complete).toBe(false);
    expect(endless.calls()).toHaveLength(50);
  });
});

describe('Get Games (plan 10.1)', () => {
  it('finds categories by ID, by exact name and by IGDB ID, and those without one', async () => {
    const t = twitch([IGDB.categories]);
    const which = { ids: ['509900'], names: ['Night Shift', 'Night Shift'], igdbIds: [301_204] };
    expect(await t.client.games(which)).toEqual([
      { id: '1690801234', name: 'Night Shift: Dubai', igdbId: 301_204 },
      { id: '509900', name: 'night shift', igdbId: null },
      { id: '509901', name: 'Odd one', igdbId: null },
    ]);
    expect(t.calls().map((call) => call.url.pathname + call.url.search)).toEqual([
      '/helix/games?id=509900&name=Night+Shift&igdb_id=301204',
    ]);
  });

  it('asks for a hundred at a time, and for nothing when nothing is asked', async () => {
    const t = twitch([IGDB.categories, IGDB.categories]);
    const igdbIds = Array.from({ length: 101 }, (_, i) => i + 1);
    // The same category in two answers is one category.
    expect(await t.client.games({ igdbIds })).toHaveLength(3);
    expect(t.calls().map((call) => call.url.searchParams.size)).toEqual([100, 1]);
    expect(await twitch([]).client.games({})).toEqual([]);
    for (const wrong of [{ ids: ['horror'] }, { igdbIds: [1.5] }, { igdbIds: [-1] }]) {
      await expect(t.client.games(wrong)).rejects.toBeInstanceOf(TypeError);
    }
    expect(t.calls()).toHaveLength(2);
  });

  it('gives none for an ID that Twitch does not have', async () => {
    expect(await twitch([IGDB.noCategories]).client.games({ ids: ['999999999'] })).toEqual([]);
  });
});

describe('EventSub subscriptions (plan 10.1)', () => {
  const wanted = {
    type: 'stream.online',
    version: '1',
    condition: { broadcaster_user_id: '141981764' },
    callback: 'https://streamerpay.example/webhooks/twitch',
    secret: 'eventsub-signing-secret',
  };

  it('creates one with our callback and secret', async () => {
    const t = twitch([HELIX.subscriptionCreated]);
    const result = await t.client.createSubscription(wanted);
    expect(result).toEqual({
      outcome: 'created',
      subscription: {
        id: '26b1c993-bfcf-44d9-b876-379dacafe75a',
        status: 'webhook_callback_verification_pending',
        type: 'stream.online',
        version: '1',
        condition: { broadcaster_user_id: '141981764' },
        callback: 'https://streamerpay.example/webhooks/twitch',
        cost: 0,
      },
      cost: { totalCost: 1, maxTotalCost: 10_000 },
    });
    const call = t.calls()[0];
    expect(call?.method).toBe('POST');
    expect(call?.url.toString()).toBe('https://api.twitch.tv/helix/eventsub/subscriptions');
    expect(call?.headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(call?.body ?? '')).toEqual({
      type: 'stream.online',
      version: '1',
      condition: { broadcaster_user_id: '141981764' },
      transport: {
        method: 'webhook',
        callback: 'https://streamerpay.example/webhooks/twitch',
        secret: 'eventsub-signing-secret',
      },
    });
  });

  it('says when it is there already, as after an answer that got lost', async () => {
    const t = twitch([new Error('ECONNRESET'), HELIX.subscriptionExists]);
    expect(await t.client.createSubscription(wanted)).toEqual({
      outcome: 'exists',
      id: '26b1c993-bfcf-44d9-b876-379dacafe75a',
    });
  });

  it('tells the subscription limit from the rate limit', async () => {
    const t = twitch([HELIX.subscriptionLimit]);
    expect(await t.client.createSubscription(wanted)).toEqual({ outcome: 'limit' });
    expect(t.slept).toEqual([]);
    const busy = twitch([HELIX.rateLimited, HELIX.subscriptionCreated]);
    expect((await busy.client.createSubscription(wanted)).outcome).toBe('created');
    expect(busy.slept).toEqual([60_000]);
  });

  it("gives Twitch's reason for a refusal, and never our secret", async () => {
    const t = twitch([HELIX.subscriptionBadRequest]);
    const failed = await t.client.createSubscription(wanted).catch((error: unknown) => error);
    expect((failed as TwitchApiError).status).toBe(400);
    expect(String(failed)).toContain('HTTP 400: invalid transport and auth combination');
    expect(String(failed)).not.toContain('eventsub-signing-secret');
  });

  it('lists every page, with the cost against the limit', async () => {
    const t = twitch([HELIX.subscriptionsPage1, HELIX.subscriptionsPage2]);
    const { subscriptions, cost } = await t.client.subscriptions();
    expect(subscriptions.map(({ type, version, status }) => [type, version, status])).toEqual([
      ['stream.online', '1', 'enabled'],
      ['channel.update', '2', 'notification_failures_exceeded'],
      ['user.authorization.revoke', '1', 'enabled'],
    ]);
    expect(subscriptions[2]?.condition).toEqual({ client_id: 'clientid123456' });
    expect(cost).toEqual({ totalCost: 1, maxTotalCost: 10_000 });
    expect(t.calls()[1]?.url.searchParams.get('after')).toBe(
      'eyJiIjpudWxsLCJhIjp7IkN1cnNvciI6IjIifX0',
    );
  });

  it('lists one user’s when asked for them', async () => {
    const t = twitch([HELIX.subscriptionsPage2]);
    await t.client.subscriptions({ userId: '141981764' });
    expect(t.calls()[0]?.url.searchParams.get('user_id')).toBe('141981764');
    await expect(t.client.subscriptions({ userId: 'mossyrook' })).rejects.toThrow(
      'not a Twitch ID',
    );
  });

  it('fails rather than giving part of a list', async () => {
    const t = twitch([HELIX.subscriptionsPage1, HELIX.unavailable, HELIX.unavailable]);
    await expect(t.client.subscriptions()).rejects.toThrow(/did not list/);
    const loop = twitch([HELIX.subscriptionsPage1, HELIX.subscriptionsPage1]);
    await expect(loop.client.subscriptions()).rejects.toThrow(/does not end/);
  });

  it('deletes one, and counts one that is gone as done', async () => {
    const id = '26b1c993-bfcf-44d9-b876-379dacafe75a';
    const t = twitch([
      HELIX.subscriptionDeleted,
      HELIX.subscriptionNotFound,
      HELIX.subscriptionBadRequest,
    ]);
    expect(await t.client.deleteSubscription(id)).toBe(true);
    expect(t.calls()[0]?.method).toBe('DELETE');
    expect(t.calls()[0]?.url.search).toBe(`?id=${id}`);
    expect(await t.client.deleteSubscription(id)).toBe(false);
    await expect(t.client.deleteSubscription(id)).rejects.toThrow(/did not delete/);
  });

  it('points every call at another origin when told to', async () => {
    const t = twitch([HELIX.streamsEmpty], {
      idOrigin: 'http://localhost:3550/',
      apiOrigin: 'http://localhost:3550',
    });
    await t.client.streamsByUser(['1']);
    expect(t.tokenCalls()[0]?.url.origin).toBe('http://localhost:3550');
    expect(t.calls()[0]?.url.toString()).toBe(
      'http://localhost:3550/helix/streams?user_id=1&first=100',
    );
  });
});
