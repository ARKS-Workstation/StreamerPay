import { ROUTE_LIMITS } from '@sp/config';
import {
  createRateLimiter,
  createSessionStore,
  migrate,
  startChannelCheck,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import {
  hashSessionToken,
  quotaDay,
  SESSION_COOKIE_NAME,
  type YouTubeChannelRef,
} from '@sp/domain';
import { YouTubeApiError, type YouTubeApi, type YouTubeChannel } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { avatarResponse } from './lib/avatar';
import { channelCheckRoutes, webYouTube, type ChannelAnswer } from './lib/channel-check';
import { webSql } from './lib/db';

/** The YouTube channel check's routes (plan 9.1, T35) against a real database. */
describe('the channel check’s routes', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  const NOW = new Date('2027-01-10T12:00:00Z');
  let n = 0;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app, { clock: () => NOW });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  /** YouTube as the test says it is: its channels, and whether it answers. */
  const youtube = {
    channels: [] as YouTubeChannel[],
    asked: [] as YouTubeChannelRef[],
    down: false,
  };
  beforeEach(() => {
    youtube.channels = [];
    youtube.asked = [];
    youtube.down = false;
  });
  const api: Pick<YouTubeApi, 'channel'> = {
    channel: (ref) => {
      youtube.asked.push(ref);
      if (youtube.down) return Promise.reject(new YouTubeApiError('down', 503));
      const found = youtube.channels.find((c) =>
        ref.by === 'id' ? c.id === ref.id : c.handle?.toLowerCase() === ref.name.toLowerCase(),
      );
      return Promise.resolve(found ?? null);
    },
  };

  const allowAll: RateLimiter = {
    check: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
  } as unknown as RateLimiter;

  const routes = (over: { youtube?: typeof api | null; limiter?: RateLimiter } = {}) =>
    channelCheckRoutes('/next', () => ({
      sql: app,
      sessions,
      limiter: over.limiter ?? allowAll,
      youtube: over.youtube === undefined ? api : over.youtube,
      standIns: [],
      clientIp: () => '203.0.113.7',
      next: '/next',
      clock: () => NOW,
    }));

  /** A creator signed in with Google, and the cookie their browser holds. */
  async function creator(): Promise<{ id: string; cookie: string }> {
    n += 1;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES (${`c${n}@example.com`}, ${`c${n}@example.com`}) RETURNING id
    `;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, ${`y0000${n}`}) RETURNING id
    `;
    const { token } = await sessions.signIn({
      userId: user?.id ?? '',
      method: 'google',
      presentedToken: null,
    });
    return { id: row?.id ?? '', cookie: `${SESSION_COOKIE_NAME}=${token}` };
  }

  const channel = (over: Partial<YouTubeChannel> = {}): YouTubeChannel => {
    n += 1;
    const made = {
      id: `UC${String(n).padStart(22, 'x')}`,
      title: `Tube ${n}`,
      handle: `tube${n}`,
      description: 'Horror, mostly.',
      avatarUrl: 'https://yt3.ggpht.com/a=s240',
      ...over,
    };
    youtube.channels.push(made);
    return made;
  };

  const post = (cookie: string | null, body: unknown = {}) =>
    new Request('https://streamerpay.example/join/channel', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
  const said = async (response: Response | Promise<Response>) =>
    (await (await response).json()) as ChannelAnswer;

  it('finds the channel, waits for the code, and proves it once the code is there', async () => {
    const me = await creator();
    const mine = channel({ handle: 'Maya.Live' });
    const opened = await said(routes().find(post(me.cookie, { link: 'youtube.com/@maya.live' })));
    if (opened.status !== 'open') throw new Error(opened.status);
    expect(opened.check).toMatchObject({
      displayName: mine.title,
      handle: '@Maya.Live',
      picture: expect.stringMatching(/^\/join\/channel\/avatar\?check=/) as string,
    });
    // The platform's own address stays on the server.
    expect(JSON.stringify(opened)).not.toContain('ggpht');

    expect(await said(routes().check(post(me.cookie)))).toEqual({ status: 'no_code_yet' });
    mine.description = `New videos on Fridays.\n${opened.check.code.toLowerCase()} thanks`;
    expect(await said(routes().check(post(me.cookie)))).toEqual({
      status: 'verified',
      next: '/next',
    });
    const [row] = await db.sql`
      SELECT c.handle, ch.verified_via, cc.code FROM creators c
      JOIN channels ch ON ch.creator_id = c.id JOIN creator_codes cc ON cc.creator_id = c.id
      WHERE c.id = ${me.id}
    `;
    expect(row).toEqual({
      handle: 'maya_live',
      verified_via: 'description_code',
      code: 'MAYA_LIVE',
    });
    // Pasting it again just carries on.
    expect(
      await said(routes().find(post(me.cookie, { link: `youtube.com/channel/${mine.id}` }))),
    ).toEqual({ status: 'verified', next: '/next' });
  });

  it('uses the title of a channel without a handle', async () => {
    const me = await creator();
    const mine = channel({ handle: null, title: 'Lena Spielt' });
    const opened = await said(
      routes().find(post(me.cookie, { link: `https://www.youtube.com/channel/${mine.id}` })),
    );
    expect(opened).toMatchObject({
      status: 'open',
      check: { displayName: 'Lena Spielt', handle: null },
    });
  });

  it('says when there is no such channel, asking YouTube only about what could be one', async () => {
    const me = await creator();
    for (const link of ['https://twitch.tv/maya', '', 42, null, 'youtube.com/watch?v=abc']) {
      expect(await said(routes().find(post(me.cookie, { link })))).toEqual({ status: 'not_found' });
    }
    expect(youtube.asked).toEqual([]);
    expect(await said(routes().find(post(me.cookie, { link: '@nobody.here' })))).toEqual({
      status: 'not_found',
    });
    expect(youtube.asked).toHaveLength(1);
  });

  it('refuses a channel another creator has proved, from either step', async () => {
    const [first, second] = [await creator(), await creator()];
    const wanted = channel();
    const link = `youtube.com/@${wanted.handle ?? ''}`;
    const a = await said(routes().find(post(first.cookie, { link })));
    const b = await said(routes().find(post(second.cookie, { link })));
    if (a.status !== 'open' || b.status !== 'open') throw new Error('not open');
    expect(a.check.code).not.toBe(b.check.code);
    // The other person's code proves nothing for this one.
    wanted.description = a.check.code;
    expect(await said(routes().check(post(second.cookie)))).toEqual({ status: 'no_code_yet' });
    expect(await said(routes().check(post(first.cookie)))).toMatchObject({ status: 'verified' });
    wanted.description = b.check.code;
    expect(await said(routes().check(post(second.cookie)))).toEqual({ status: 'taken' });
    expect(await said(routes().find(post(second.cookie, { link })))).toEqual({ status: 'taken' });
  });

  it('shows the code there is now to a page that has an older one, as no try of theirs', async () => {
    const me = await creator();
    const mine = channel();
    const link = `youtube.com/@${mine.handle ?? ''}`;
    const old = await said(routes().find(post(me.cookie, { link })));
    if (old.status !== 'open') throw new Error(old.status);
    // On their phone: "Not your channel?", and the same link again.
    await routes().reset(post(me.cookie));
    const now = await said(routes().find(post(me.cookie, { link })));
    if (now.status !== 'open') throw new Error(now.status);
    expect(now.check.code).not.toBe(old.check.code);
    mine.description = now.check.code;
    youtube.asked.length = 0;
    const limiter = createRateLimiter(app, (scope, value) => hashSessionToken(`${scope}:${value}`));
    const tries = ROUTE_LIMITS['description_code.check'].account?.limit ?? 0;
    for (let i = 0; i <= tries; i += 1) {
      const stale = post(me.cookie, { code: old.check.code });
      expect(await said(routes({ limiter }).check(stale))).toEqual(now);
    }
    expect(youtube.asked).toEqual([]);
    expect(
      await said(routes({ limiter }).check(post(me.cookie, { code: now.check.code }))),
    ).toMatchObject({ status: 'verified' });
  });

  it('says YouTube cannot be reached, and keeps the open check', async () => {
    const me = await creator();
    const mine = channel();
    const link = `youtube.com/@${mine.handle ?? ''}`;
    const opened = await said(routes().find(post(me.cookie, { link })));
    youtube.down = true;
    expect(await said(routes().check(post(me.cookie)))).toEqual({ status: 'unavailable' });
    expect(await said(routes().find(post(me.cookie, { link })))).toEqual({ status: 'unavailable' });
    // Without a key the page still answers.
    expect(await said(routes({ youtube: null }).find(post(me.cookie, { link })))).toEqual({
      status: 'unavailable',
    });
    youtube.down = false;
    expect(await said(routes().find(post(me.cookie, { link })))).toEqual(opened);
  });

  it('forgets the check when it is not their channel', async () => {
    const me = await creator();
    const mine = channel();
    await routes().find(post(me.cookie, { link: `youtube.com/@${mine.handle ?? ''}` }));
    await routes().reset(post(me.cookie));
    expect(await said(routes().check(post(me.cookie)))).toEqual({ status: 'gone' });
  });

  it('answers nobody who is signed out, or whose account is closed', async () => {
    const closed = await creator();
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${closed.id}`;
    for (const cookie of [null, `${SESSION_COOKIE_NAME}=nope`, closed.cookie]) {
      for (const act of ['find', 'check', 'reset', 'avatar'] as const) {
        expect((await routes()[act](post(cookie, { link: '@maya' }))).status).toBe(401);
      }
    }
    expect(youtube.asked).toEqual([]);
  });

  it('stops after the hour’s tries, saying when to come back', async () => {
    const me = await creator();
    const mine = channel();
    const limiter = createRateLimiter(app, (scope, value) => hashSessionToken(`${scope}:${value}`));
    await routes().find(post(me.cookie, { link: `youtube.com/@${mine.handle ?? ''}` }));
    const tries = ROUTE_LIMITS['description_code.check'].account?.limit ?? 0;
    for (let i = 0; i < tries; i += 1) {
      expect(await said(routes({ limiter }).check(post(me.cookie)))).toEqual({
        status: 'no_code_yet',
      });
    }
    const over = await routes({ limiter }).check(post(me.cookie));
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await said(over)).toMatchObject({ status: 'rate_limited' });
  });

  it('shows the channel’s picture only to the creator who is checking it', async () => {
    const [me, other] = [await creator(), await creator()];
    const fetched = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(
          new Response(Buffer.from('picture'), { headers: { 'content-type': 'image/png' } }),
        ),
      );
    try {
      const started = await startChannelCheck(app, {
        creatorId: me.id,
        channel: {
          platformChannelId: `UC${'p'.repeat(22)}`,
          name: 'pics',
          displayName: 'Pics',
          avatarUrl: 'https://yt3.ggpht.com/only-mine',
        },
        now: NOW,
      });
      expect(started.status).toBe('open');
      const mine = await routes().avatar(post(me.cookie));
      expect(mine.headers.get('content-type')).toBe('image/png');
      expect(mine.headers.get('cache-control')).toContain('private');
      expect((await routes().avatar(post(other.cookie))).status).toBe(404);
      expect(fetched).toHaveBeenCalledTimes(1);
    } finally {
      fetched.mockRestore();
    }
  });

  it('counts its calls toward YouTube’s quota, and makes them though monitoring has stopped', async () => {
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('LOG_LEVEL', 'fatal');
    vi.stubEnv('DATABASE_URL', db.url);
    vi.stubEnv('YOUTUBE_API_KEY', 'fixture-youtube-key-000000');
    // Where nobody answers.
    vi.stubEnv('YOUTUBE_API_ORIGIN', 'http://127.0.0.1:1');
    const today = quotaDay(new Date());
    await db.sql`
      INSERT INTO youtube_quota (day, units, refused_at) VALUES (${today}, 9500, now())
    `;
    try {
      const { api: real } = webYouTube();
      await expect(
        real?.channel({ by: 'id', id: 'UCm0ssyR00kPlaysH0rr0r_a' }),
      ).rejects.toMatchObject({
        name: 'YouTubeApiError',
        quotaUsedUp: false,
      });
      const [used] = await db.sql`SELECT units FROM youtube_quota WHERE day = ${today}`;
      expect(used).toEqual({ units: 9501 });
    } finally {
      await webSql().end({ timeout: 5 });
      vi.unstubAllEnvs();
    }
  });
});

describe('a channel’s picture (design 5.6)', () => {
  const answer = (body: BodyInit | null, init: ResponseInit = {}) => {
    const calls: RequestInit[] = [];
    const fetcher = ((_url: string, request: RequestInit) => {
      calls.push(request);
      return Promise.resolve(new Response(body, init));
    }) as typeof globalThis.fetch;
    return { fetcher, calls };
  };

  it('is served from here, as a picture and nothing else, and asked for once an hour', async () => {
    const { fetcher, calls } = answer('bytes', { headers: { 'content-type': 'image/webp' } });
    const url = 'https://yt3.ggpht.com/served';
    const first = await avatarResponse(url, undefined, fetcher);
    expect(await first.text()).toBe('bytes');
    expect(first.headers.get('content-type')).toBe('image/webp');
    expect(first.headers.get('x-content-type-options')).toBe('nosniff');
    expect(first.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect((await avatarResponse(url, undefined, fetcher)).status).toBe(200);
    expect(calls).toHaveLength(1);
    // A redirect could lead anywhere, so it is not followed.
    expect(calls[0]?.redirect).toBe('error');
  });

  it.each([
    ['another type', 'x', { headers: { 'content-type': 'image/svg+xml' } }],
    ['a page', '<html>', { headers: { 'content-type': 'text/html' } }],
    ['a refusal', 'x', { status: 404, headers: { 'content-type': 'image/png' } }],
    ['too large a file', 'x'.repeat(600 * 1024), { headers: { 'content-type': 'image/png' } }],
  ] as const)('is a 404 for %s, so the page shows a letter', async (name, body, init) => {
    const { fetcher } = answer(body, init);
    const response = await avatarResponse(`https://yt3.ggpht.com/${name}`, undefined, fetcher);
    expect(response.status).toBe(404);
  });

  it('is a 404 when there is none, or the platform cannot be reached', async () => {
    expect((await avatarResponse(null)).status).toBe(404);
    const failing = (() => Promise.reject(new Error('down'))) as typeof globalThis.fetch;
    expect((await avatarResponse('https://yt3.ggpht.com/down', undefined, failing)).status).toBe(
      404,
    );
  });
});
