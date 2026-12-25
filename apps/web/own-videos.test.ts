import { ROUTE_LIMITS } from '@sp/config';
import { createRateLimiter, createSessionStore, migrate, type RateLimiter } from '@sp/db';
import { hashSessionToken, SESSION_COOKIE_NAME } from '@sp/domain';
import { YouTubeApiError, type YouTubeApi, type YouTubeVideo } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { webLogger } from './lib/log';
import { ownVideoPicturePath, ownVideoRoutes, type AddVideoAnswer } from './lib/own-videos';

/** The routes for a creator's own videos (plan 9.4, 10.2) against a real database. */
describe('a creator’s own videos', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: ReturnType<typeof createSessionStore>;
  const NOW = new Date('2027-01-10T12:00:00Z');
  const KNOWN = new Set<string>();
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
    for (const { name } of await db.sql<{ name: string }[]>`
      SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'
    `) {
      KNOWN.add(name);
    }
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  /** YouTube as the test says it is: its videos, and whether it answers. */
  const youtube = { videos: [] as YouTubeVideo[], asked: [] as string[], down: false };
  beforeEach(() => {
    youtube.videos = [];
    youtube.asked = [];
    youtube.down = false;
  });
  const api: Pick<YouTubeApi, 'videos'> = {
    videos: (ids) => {
      youtube.asked.push(...ids);
      if (youtube.down) return Promise.reject(new YouTubeApiError('YouTube answered 503', 503));
      return Promise.resolve(youtube.videos.filter(({ id }) => ids.includes(id)));
    },
  };
  /** What the log says. */
  const lines: string[] = [];
  const outcomes = () => lines.map((line) => (JSON.parse(line) as { outcome?: string }).outcome);
  const allowAll = {
    check: () => Promise.resolve({ allowed: true }),
  } as unknown as RateLimiter;
  const routes = (over: { youtube?: typeof api | null; limiter?: RateLimiter } = {}) =>
    ownVideoRoutes(() => ({
      sql: app,
      sessions,
      limiter: over.limiter ?? allowAll,
      youtube: over.youtube === undefined ? api : over.youtube,
      standIn: undefined,
      clientIp: () => '203.0.113.7',
      clock: () => NOW,
      logger: webLogger('trace', { write: (line) => void lines.push(line) }),
    }));

  /** A creator with a dashboard, on YouTube unless it is said otherwise; their cookie and channel. */
  async function creator({ onYouTube = true, terms = true } = {}) {
    n += 1;
    const email = `v${n}@example.com`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${userId}, ${`v0000${n}`}) RETURNING id
    `;
    const id = row?.id ?? '';
    await db.sql`
      INSERT INTO creator_codes (code, creator_id, is_primary) VALUES (${`VIDEOS${n}`}, ${id}, true)
    `;
    if (terms) {
      await db.sql`
        INSERT INTO terms_acceptances (user_id, document, version)
        VALUES (${userId}, 'creator', '2025-01-01')
      `;
    }
    const channelId = `UC${String(n).padStart(22, 'q')}`;
    if (onYouTube) {
      await db.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via)
        VALUES (${id}, 'youtube', ${channelId}, 'Maya', 'description_code')
      `;
      await db.sql`
        INSERT INTO websub_subscriptions (creator_id, channel_id) VALUES (${id}, ${channelId})
      `;
    }
    const signIn = { userId, method: 'google', presentedToken: null } as const;
    const { token } = await sessions.signIn(signIn);
    return { id, channelId, cookie: `${SESSION_COOKIE_NAME}=${token}` };
  }

  /** A video that names no game of ours, on YouTube. */
  const video = (channelId: string, over: Partial<YouTubeVideo> = {}): YouTubeVideo => {
    n += 1;
    const made: YouTubeVideo = {
      ...{ id: `q7${String(n).padStart(9, 'Z')}`, channelId, title: 'Aubergine week' },
      ...{ description: 'A quiet one.', tags: ['aubergine'], publishedAt: new Date('2027-01-09') },
      ...{ durationSeconds: 724, tall: false, isPublic: true, broadcast: 'none' },
      ...{ scheduledStartAt: null, startedAt: null, endedAt: null },
      ...over,
    };
    youtube.videos.push(made);
    return made;
  };

  const post = (cookie: string | null, body: unknown) =>
    new Request('https://streamerpay.example/dashboard/content/add', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
  const said = async (response: Response | Promise<Response>) =>
    (await (await response).json()) as AddVideoAnswer;
  const add = (cookie: string, link: string, game = 'horror') =>
    said(routes().add(post(cookie, { link, game })));
  const onRecord = async (creatorId: string) => [
    ...(await db.sql`
        SELECT v.platform_video_id AS id, g.slug AS game FROM videos v
        LEFT JOIN games g ON g.id = v.game_id WHERE v.creator_id = ${creatorId}
        ORDER BY v.published_at, v.id
      `),
  ];
  /** Whether any row of any table says this. */
  const leftBehind = async (text: string) => {
    const tables = [];
    for (const name of KNOWN) {
      const [row] = await db.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM ${db.sql(name)} t WHERE t::text LIKE ${`%${text}%`}
      `;
      if (row?.n) tables.push(name);
    }
    return tables;
  };

  it('puts a video that names none of our games on record, with the game they say', async () => {
    const maya = await creator();
    const quiet = video(maya.channelId);
    lines.length = 0;
    expect(await add(maya.cookie, `https://youtu.be/${quiet.id}?si=share`)).toEqual({
      status: 'added',
    });
    expect(outcomes()).toEqual(['added']);
    expect(lines.join('')).not.toContain(quiet.id);
    expect(youtube.asked).toEqual([quiet.id]);
    expect(await onRecord(maya.id)).toEqual([{ id: quiet.id, game: 'horror' }]);
    expect(await leftBehind(quiet.id)).toEqual(['videos']);
    // The wrong game, put right.
    expect(await add(maya.cookie, quiet.id, 'cozy')).toEqual({ status: 'added' });
    expect(await onRecord(maya.id)).toEqual([{ id: quiet.id, game: 'cozy' }]);
  });

  it('keeps nothing of a video it does not add, and says why not', async () => {
    const [maya, alex] = [await creator(), await creator()];
    const theirs = video(alex.channelId, { title: 'Persimmon hour' });
    const unlisted = video(maya.channelId, { title: 'Persimmon hour', isPublic: false });
    lines.length = 0;
    const answers = [
      [`youtube.com/watch?v=${theirs.id}`, 'not_yours'],
      [`youtube.com/watch?v=${unlisted.id}`, 'not_public'],
      ['https://youtu.be/n0suchVide0', 'not_found'],
    ] as const;
    for (const [link, status] of answers) expect(await add(maya.cookie, link)).toEqual({ status });
    youtube.down = true;
    expect(await add(maya.cookie, 'https://youtu.be/n0t4nswered')).toEqual({
      status: 'unavailable',
    });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ event: 'video_add.youtube', status: 503 });
    for (const word of [theirs.id, unlisted.id, 'n0suchVide0', 'n0t4nswered', 'Persimmon']) {
      expect(lines.join('')).not.toContain(word);
      expect(await leftBehind(word), word).toEqual([]);
    }
    expect(await onRecord(maya.id)).toEqual([]);
  });

  it('keeps nothing either when we stopped watching the channel in the meantime', async () => {
    const maya = await creator();
    const late = video(maya.channelId, { title: 'Persimmon hour' });
    await db.sql`DELETE FROM websub_subscriptions WHERE channel_id = ${maya.channelId}`;
    lines.length = 0;
    expect(await add(maya.cookie, late.id)).toEqual({ status: 'not_yours' });
    expect(outcomes()).toEqual(['not_yours']);
    for (const word of [late.id, 'Persimmon']) {
      expect(lines.join('')).not.toContain(word);
      expect(await leftBehind(word), word).toEqual([]);
    }
  });

  it('asks YouTube only about what could be a video of theirs', async () => {
    const maya = await creator();
    for (const link of ['', 'https://twitch.tv/maya', 'youtube.com/@maya', 'not a link at all']) {
      expect(await add(maya.cookie, link)).toEqual({ status: 'not_found' });
    }
    const twitchOnly = await creator({ onYouTube: false });
    expect(await add(twitchOnly.cookie, 'https://youtu.be/aaaaaaaaaaa')).toEqual({
      status: 'not_yours',
    });
    expect(youtube.asked).toEqual([]);
    // Without a key the page still answers.
    const link = { link: 'https://youtu.be/aaaaaaaaaaa', game: 'horror' };
    expect(await said(routes({ youtube: null }).add(post(maya.cookie, link)))).toEqual({
      status: 'unavailable',
    });
  });

  it('refuses what is no such request, and whoever has no dashboard', async () => {
    const maya = await creator();
    const link = 'https://youtu.be/aaaaaaaaaaa';
    for (const body of [
      null,
      {},
      { link },
      { link: 42, game: 'horror' },
      { link, game: 'tetris' },
    ]) {
      expect((await routes().add(post(maya.cookie, body))).status).toBe(400);
    }
    const before = await creator({ terms: false });
    for (const cookie of [null, `${SESSION_COOKIE_NAME}=nope`, before.cookie]) {
      expect((await routes().add(post(cookie, { link, game: 'horror' }))).status).toBe(401);
    }
    expect(youtube.asked).toEqual([]);
  });

  it('stops after the hour’s tries, saying when to come back', async () => {
    const maya = await creator();
    const limiter = createRateLimiter(app, (scope, value) => hashSessionToken(`${scope}:${value}`));
    const link = { link: 'https://youtu.be/aaaaaaaaaaa', game: 'horror' };
    const tries = ROUTE_LIMITS['video.register'].account?.limit ?? 0;
    expect(tries).toBeGreaterThan(0);
    // One that is no video is no try, before the limit or after it.
    const nothing = async () => {
      const typed = post(maya.cookie, { link: 'hello', game: 'horror' });
      expect(await said(routes({ limiter }).add(typed))).toEqual({ status: 'not_found' });
    };
    await nothing();
    for (let i = 0; i < tries; i += 1) {
      expect(await said(routes({ limiter }).add(post(maya.cookie, link)))).toEqual({
        status: 'not_found',
      });
    }
    await nothing();
    const over = await routes({ limiter }).add(post(maya.cookie, link));
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await said(over)).toMatchObject({ status: 'rate_limited' });
    expect(youtube.asked).toHaveLength(tries);
  });

  it('shows a video’s picture only to the creator who has it on their list', async () => {
    const [maya, alex] = [await creator(), await creator()];
    const mine = video(maya.channelId);
    await add(maya.cookie, mine.id);
    const fetched = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(
          new Response(Buffer.from('picture'), { headers: { 'content-type': 'image/jpeg' } }),
        ),
      );
    const ask = (cookie: string | null, id: string) =>
      routes().picture(
        new Request(`https://streamerpay.example${ownVideoPicturePath(id)}`, {
          headers: cookie ? { cookie } : {},
        }),
        id,
      );
    try {
      const shown = await ask(maya.cookie, mine.id);
      expect(shown.status).toBe(200);
      expect(shown.headers.get('cache-control')).toBe('private, max-age=3600');
      expect(fetched.mock.calls.map(([url]) => url)).toEqual([
        `https://i.ytimg.com/vi/${mine.id}/hqdefault.jpg`,
      ]);
      for (const [cookie, id] of [
        [alex.cookie, mine.id],
        [null, mine.id],
        [maya.cookie, 'aaaaaaaaaaa'],
      ] as const) {
        const refused = await ask(cookie, id);
        expect(refused.status).toBe(404);
        expect(refused.headers.get('cache-control')).toBe('no-store');
      }
      expect(fetched).toHaveBeenCalledTimes(1);
    } finally {
      fetched.mockRestore();
    }
  });
});
