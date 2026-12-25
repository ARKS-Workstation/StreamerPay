import {
  createSessionStore,
  issueConsoleInvite,
  listGameDetection,
  migrate,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { gameLookup } from '@sp/integrations';
import { TwitchStandIn } from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { gameRoutes, type GameDeps } from './lib/games';

const ORIGIN = 'https://streamerpay.example';
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };

const SHIFT = { name: 'Night Shift: Dubai', igdbId: 301_204, categoryId: '1264310518' };

/**
 * The console's games routes (plan 10.1, 14.2) on a real database as the app role, with the real
 * IGDB and Helix clients against a stand-in for Twitch.
 */
describe('games routes (plan 10.1)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let founderCookie = '';
  let buyerCookie = '';
  let twitch: TwitchStandIn;
  const NOW = new Date('2027-01-04T09:00:00Z');

  const routes = (deps: Partial<GameDeps> = {}) =>
    gameRoutes(() => ({
      sql: app,
      sessions,
      limiter: allowAll,
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => NOW,
      lookup: gameLookup(twitch.settings),
      ...deps,
    }));
  const post = (body: unknown, cookie = founderCookie) =>
    new Request(`${ORIGIN}/console/api/games`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
  const typed = (settings: Record<string, string> = {}) => ({
    igdbId: '',
    twitchCategoryId: '',
    streamNames: '',
    lastChapter: '',
    ...settings,
  });
  const answer = async (response: Response | Promise<Response>) => {
    const { status } = await response;
    const { error, ...body } = (await (await response).json()) as {
      error?: { code: string; message: string };
    };
    return error ? { status, code: error.code, message: error.message } : { status, ...body };
  };
  const horror = async () => (await listGameDetection(app)).find(({ slug }) => slug === 'horror');

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
    const { userId } = await issueConsoleInvite(db.sql, { email: 'owner@example.test', now: NOW });
    founderCookie = `__Host-sp_session=${(await sessions.signIn({ userId, method: 'passkey' })).token}`;
    const [buyer] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('buyer@example.test', 'buyer@example.test')
      RETURNING id
    `;
    buyerCookie = `__Host-sp_session=${(await sessions.signIn({ userId: buyer?.id ?? '', method: 'email_code' })).token}`;
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    twitch = new TwitchStandIn();
    twitch.games.push(
      { ...SHIFT, released: new Date('2027-02-01T00:00:00Z'), developer: 'Sample Studio' },
      { name: 'Night Shift', igdbId: 88_120, categoryId: null },
      { name: 'Just Chatting', igdbId: null, categoryId: '509658' },
    );
    await db.sql`
      UPDATE games SET igdb_id = NULL, twitch_category_id = NULL, stream_names = '{}'
    `;
    await db.sql`UPDATE games SET twitch_category_id = '77001', igdb_id = 77 WHERE slug = 'szr'`;
  });

  it('are for founders only', async () => {
    const { lookup, check, save } = routes();
    const all = (cookie: string) => [
      lookup(post({ name: 'Night Shift' }, cookie)),
      check(post(typed({ igdbId: '5' }), cookie), 'horror'),
      save(post({ ...typed({ igdbId: '5' }), reason: 'Mine now' }, cookie), 'horror'),
    ];
    for (const response of await Promise.all(all(''))) expect(response.status).toBe(401);
    for (const response of await Promise.all(all(buyerCookie))) expect(response.status).toBe(401);
    expect(twitch.calls).toEqual([]);
    expect(await horror()).toMatchObject({ igdbId: null });
  });

  describe('looking a game up', () => {
    it('lists what IGDB and Twitch have under a name', async () => {
      expect(await answer(routes().lookup(post({ name: ' night shift ' })))).toEqual({
        status: 200,
        games: [
          {
            name: SHIFT.name,
            igdbId: SHIFT.igdbId,
            year: 2027,
            developers: ['Sample Studio'],
            category: { id: SHIFT.categoryId, name: SHIFT.name },
          },
          { name: 'Night Shift', igdbId: 88_120, year: null, developers: [], category: null },
        ],
      });
      // Only Twitch has this one.
      const chatting = { name: 'Just Chatting', category: { id: '509658', name: 'Just Chatting' } };
      expect(await answer(routes().lookup(post({ name: 'Just Chatting' })))).toEqual({
        status: 200,
        games: [{ ...chatting, igdbId: null, year: null, developers: [] }],
      });
      expect(await answer(routes().lookup(post({ name: 'Unheard of' })))).toMatchObject({
        status: 200,
        games: [],
      });
      expect(await answer(routes().lookup(post({ name: '  ' })))).toMatchObject({ status: 400 });
    });

    it('says so when Twitch does not answer, or is not set up', async () => {
      twitch.fail(503, /games/, 2);
      expect(await answer(routes().lookup(post({ name: 'Night Shift' })))).toMatchObject({
        status: 503,
        code: 'no_answer',
      });
      const response = routes({ lookup: null }).lookup(post({ name: 'Night Shift' }));
      expect(await answer(response)).toMatchObject({ status: 503, code: 'not_set_up' });
    });
  });

  describe('checking what a founder typed', () => {
    const check = (settings: Record<string, string>, slug = 'horror', deps = {}) =>
      answer(routes(deps).check(post(typed(settings)), slug));

    it('reads it, and says what the IDs stand for, without saving', async () => {
      const names = { streamNames: ' Night Shift  Dubai \r\n\nNSD\nNSD\n', lastChapter: ' ch.9 ' };
      expect(await check({ igdbId: ' 301204 ', twitchCategoryId: '1264310518', ...names })).toEqual(
        {
          status: 200,
          igdbId: 301_204,
          twitchCategoryId: '1264310518',
          ...{ streamNames: ['Night Shift Dubai', 'NSD'], lastChapter: 'ch.9' },
          found: { igdb: { name: SHIFT.name, year: 2027 }, category: SHIFT.name },
        },
      );
      // A category of something else is no error, but it is there to see.
      expect(await check({ twitchCategoryId: '509658' })).toMatchObject({
        found: { igdb: null, category: 'Just Chatting' },
      });
      expect(await horror()).toMatchObject({ igdbId: null, streamNames: [] });
    });

    it.each([
      ['igdb_id', { igdbId: 'night-shift' }, 'An IGDB ID is a number, like 119133.'],
      ['igdb_id', { igdbId: '0' }, 'An IGDB ID is a number, like 119133.'],
      ['igdb_id', { igdbId: '9'.repeat(16) }, 'An IGDB ID is a number, like 119133.'],
      ['category_id', { twitchCategoryId: '12a' }, /A Twitch category ID is a number/],
      ['stream_names', { streamNames: 'NSD\n🌙!' }, /“🌙!” is too short to look for/],
      ['stream_names', { streamNames: 'a'.repeat(61) }, /is over 60 characters/],
      [
        'stream_names',
        { streamNames: 'ab\n'.repeat(5) + 'c0\nc1\nc2\nc3\nc4\nc5\nc6\nc7\nc8\nc9' },
        /at most 10 names/,
      ],
      ['last_chapter', { lastChapter: 'the end' }, /A chapter ID is up to 64 letters/],
      ['last_chapter', { lastChapter: 'c'.repeat(65) }, /A chapter ID is up to 64 letters/],
      ['igdb_unknown', { igdbId: '5' }, 'IGDB has no game with this ID.'],
      ['category_unknown', { twitchCategoryId: '5' }, 'Twitch has no category with this ID.'],
      ['igdb_taken', { igdbId: '77' }, /has this IGDB ID\.$/],
      ['category_taken', { twitchCategoryId: '77001' }, /has this category\.$/],
      ['unchanged', {}, 'Nothing has changed.'],
    ])('says what is wrong with it: %s', async (code, settings, message) => {
      const refused = await check(settings);
      expect(refused).toMatchObject({ code });
      expect(refused).toMatchObject({
        message: message instanceof RegExp ? expect.stringMatching(message) : message,
      });
      expect(refused.status).toBe(/taken|unchanged/.test(code) ? 409 : 422);
    });

    it('knows only our games', async () => {
      expect(await check({ igdbId: '5' }, 'chess')).toMatchObject({ code: 'unknown_game' });
    });

    it('leaves the IDs to the founder when Twitch does not answer, or is not set up', async () => {
      const settings = { igdbId: '5', twitchCategoryId: '12', streamNames: '' };
      twitch.fail(500, /./, 10);
      expect(await check(settings)).toMatchObject({ status: 200, igdbId: 5, found: null });
      expect(await check(settings, 'horror', { lookup: null })).toMatchObject({ found: null });
    });
  });

  it('saves with a reason, audited, whatever Twitch is up to', async () => {
    const settings = typed({
      igdbId: '301204',
      twitchCategoryId: '1264310518',
      ...{ streamNames: 'NSD', lastChapter: 'ch9' },
    });
    twitch.fail(500, /./, 10);
    expect(await answer(routes().save(post(settings), 'horror'))).toMatchObject({ status: 400 });
    const reason = 'The name is final';
    expect(await answer(routes().save(post({ ...settings, reason }), 'horror'))).toMatchObject({
      status: 200,
    });
    const saved = {
      ...{ igdbId: 301_204, twitchCategoryId: '1264310518', streamNames: ['NSD'] },
      lastChapter: 'ch9',
    };
    expect(await horror()).toMatchObject(saved);
    const [audit] = await db.sql<{ reason: string; after: object }[]>`
      SELECT reason, after FROM audit_log WHERE entity = 'game:horror' ORDER BY at DESC LIMIT 1
    `;
    expect(audit).toEqual({ reason, after: saved });

    // What the check refuses, saving refuses too.
    const again = routes().save(post({ ...settings, reason }), 'horror');
    expect(await answer(again)).toMatchObject({ status: 409, code: 'unchanged' });
    const taken = routes().save(post({ ...settings, reason }), 'cozy');
    expect(await answer(taken)).toMatchObject({ status: 409, code: 'igdb_taken' });
    const wrong = routes().save(post({ ...typed({ igdbId: 'x' }), reason }), 'horror');
    expect(await answer(wrong)).toMatchObject({ status: 422, code: 'igdb_id' });
    const chess = routes().save(post({ ...settings, reason }), 'chess');
    expect(await answer(chess)).toMatchObject({ status: 404 });
    expect(twitch.calls).toEqual([]);
  });
});
