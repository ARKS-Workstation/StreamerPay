import { randomUUID } from 'node:crypto';

import {
  createSessionStore,
  issueConsoleInvite,
  listGameCopies,
  listReviewCopies,
  migrate,
  syncFreeCopies,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { freeCopyRoutes } from './lib/free-copies';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-01-04T09:00:00Z');
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };

/** The console's free copies (plan 4.1, 9.2, 14.2) on a real database, as the app's role. */
describe('free copy routes (plan 4.1, T36)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let founderId = '';
  let founderCookie = '';
  let creatorCookie = '';

  const routes = () =>
    freeCopyRoutes(() => ({
      sql: app,
      sessions,
      limiter: allowAll,
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => NOW,
    }));
  const post = (body: unknown, cookie = founderCookie) =>
    new Request(`${ORIGIN}/console/api/copies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
  const answer = async (response: Promise<Response>) => {
    const { status, headers } = await response;
    expect(headers.get('cache-control')).toBe('no-store');
    const { error, ...body } = (await (await response).json()) as {
      error?: { code: string; message: string };
    };
    return error ? [status, error.code] : [status, body];
  };
  const audited = () => db.sql`
    SELECT actor, action, entity, reason FROM audit_log
    WHERE action LIKE 'game.%' OR action LIKE 'review_copy.%' ORDER BY id
  `;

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
    founderId = userId;
    const cookie = async (id: string, method: 'passkey' | 'twitch') =>
      `__Host-sp_session=${(await sessions.signIn({ userId: id, method })).token}`;
    founderCookie = await cookie(userId, 'passkey');
    const [creator] = await db.sql<{ user_id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('maya@example.test', 'maya@example.test') RETURNING id
      ), agreed AS (
        INSERT INTO terms_acceptances (user_id, document, version)
        SELECT id, 'creator', '1.0' FROM person
      ), creator AS (
        INSERT INTO creators (user_id, handle, tier) SELECT id, 'maya', 'full' FROM person
        RETURNING id, user_id
      ), channel AS (
        INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
        SELECT id, 'twitch', '4417', 'oauth' FROM creator
      )
      SELECT user_id FROM creator
    `;
    creatorCookie = await cookie(creator?.user_id ?? '', 'twitch');
    await syncFreeCopies(app, NOW);
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  const endsAt = '2027-01-25T18:00:00.000Z';

  it('are for founders only, with a passkey', async () => {
    const all = (cookie: string) => [
      routes().openPlaytest(post({ endsAt, reason: 'Mine' }, cookie), 'horror'),
      routes().tellOfPlaytest(post({ reason: 'Mine' }, cookie), 'horror'),
      routes().endPlaytest(post({ reason: 'Mine' }, cookie), 'horror'),
      routes().giveReviewCopy(post({ email: 'a@b.test', game: 'szr', reason: 'Mine' }, cookie)),
      routes().takeBackReviewCopy(post({ reason: 'Mine' }, cookie), randomUUID()),
    ];
    for (const cookie of ['', creatorCookie]) {
      for (const response of await Promise.all(all(cookie))) expect(response.status).toBe(401);
    }
    expect(await audited()).toHaveLength(0);
  });

  it('open a playtest until a date, move it, and end it, each with a reason', async () => {
    const open = (at: unknown, game = 'horror', reason: unknown = 'The build is ready') =>
      answer(routes().openPlaytest(post({ endsAt: at, reason }), game));
    expect(await open(endsAt)).toEqual([200, { given: 1 }]);
    expect(await listGameCopies(app)).toMatchObject([
      { slug: 'horror', status: 'playtest', playtestEndsAt: new Date(endsAt), playtest: 1 },
      { slug: 'cozy', status: 'announced', playtest: 0 },
      { slug: 'szr' },
    ]);
    expect(await open(endsAt)).toEqual([409, 'unchanged']);
    expect(await open('2027-01-26T18:00:00+01:00')).toEqual([200, { given: 0 }]);
    expect(await open('2027-01-04T08:00:00Z')).toEqual([422, 'in_past']);
    expect(await open('2028-01-04T08:00:00Z')).toEqual([422, 'too_far']);
    expect(await open(endsAt, 'chess')).toEqual([404, 'unknown_game']);
    for (const at of ['next week', '2027-01-25', 5, null, undefined]) {
      expect(await open(at)).toEqual([400, 'invalid_request']);
    }
    expect(await open(endsAt, 'cozy', ' ')).toEqual([400, 'invalid_request']);

    const end = (game: string) =>
      answer(routes().endPlaytest(post({ reason: 'It crashes' }), game));
    expect(await end('horror')).toEqual([200, { ended: 1 }]);
    expect(await end('horror')).toEqual([409, 'not_running']);
    await db.sql`UPDATE games SET status = 'on_sale' WHERE slug = 'szr'`;
    expect(await open(endsAt, 'szr')).toEqual([409, 'after_launch']);
    expect(await audited()).toMatchObject([
      { action: 'game.open_playtest', entity: 'game:horror', reason: 'The build is ready' },
      { action: 'game.open_playtest', actor: `founder:${founderId}` },
      { action: 'game.end_playtest', reason: 'It crashes', actor: `founder:${founderId}` },
    ]);
  });

  it('give a review copy, and take it back while nobody has used it', async () => {
    const give = (body: object) => answer(routes().giveReviewCopy(post(body)));
    const copy = { email: 'Critic@News.test', game: 'cozy', reason: 'Launch review' };
    const [status, given] = await give(copy);
    const { id } = given as { id: string };
    expect([status, given]).toEqual([200, { id, email: 'critic@news.test', newAccount: true }]);
    expect(await give(copy)).toEqual([409, 'has_one']);
    expect(await give({ ...copy, email: 'critic' })).toEqual([422, 'email']);
    expect(await give({ ...copy, game: 'chess' })).toEqual([404, 'unknown_game']);
    for (const wrong of [{ email: 5 }, { game: null }, { reason: '' }, { reason: undefined }]) {
      expect(await give({ ...copy, ...wrong })).toEqual([400, 'invalid_request']);
    }

    const takeBack = (which: string) =>
      answer(routes().takeBackReviewCopy(post({ reason: 'Wrong person' }), which));
    expect(await takeBack(id)).toEqual([200, {}]);
    expect(await takeBack(id)).toEqual([409, 'ended']);
    expect(await takeBack(randomUUID())).toEqual([404, 'unknown_copy']);
    expect(await takeBack('../x')).toEqual([404, 'unknown_copy']);
    expect(await listReviewCopies(app)).toMatchObject([
      { id, givenBy: 'owner@example.test', reason: 'Launch review', endedAt: NOW, used: false },
    ]);

    const second = (await give(copy))[1] as { id: string };
    await db.sql`
      INSERT INTO devices (entitlement_id, user_id, game_id, install_id, platform, device_name)
      SELECT id, user_id, game_id, gen_random_uuid(), 'windows', 'PC' FROM entitlements
      WHERE id = ${second.id}
    `;
    expect(await takeBack(second.id)).toEqual([409, 'in_use']);
  });

  it('have us tell people of a playtest, once there is a build and approved words', async () => {
    const tell = (game = 'cozy', reason: unknown = 'The build is out') =>
      answer(routes().tellOfPlaytest(post({ reason }), game));
    expect(await tell()).toEqual([409, 'not_running']);
    expect(await tell('chess')).toEqual([404, 'unknown_game']);
    await routes().openPlaytest(post({ endsAt, reason: 'The build is ready' }), 'cozy');
    expect(await tell()).toEqual([409, 'no_build']);
    await db.sql`
      INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                            min_supported, size_bytes, sha256, object_key, manifest, signature,
                            key_id)
      SELECT id, 'windows', 'playtest', '0.1.0', 1, false, '0.1.0', 1000, ${'ab'.repeat(32)},
             'builds/cozy.zip', '{"expires_at":"2099-01-01T00:00:00Z"}', 's', 'release-test' FROM games WHERE slug = 'cozy'
    `;
    await db.sql`UPDATE releases SET hash_verified_at = ${NOW}`;
    await db.sql`UPDATE releases SET published_at = ${NOW}`;
    expect(await tell()).toEqual([409, 'no_wording']);
    await db.sql`
      UPDATE message_variants SET status = 'approved', signature = 'Ada', approved_at = ${NOW},
                                  approved_by = ${founderId}
      WHERE step = 'playtest_invite'
    `;
    expect(await tell('cozy', ' ')).toEqual([400, 'invalid_request']);
    expect(await tell()).toEqual([200, {}]);
    expect(await tell()).toEqual([409, 'told']);
    const [cozy] = (await listGameCopies(app)).filter(({ slug }) => slug === 'cozy');
    expect(cozy?.playtestToldAt).toEqual(NOW);
    expect((await audited()).slice(-2)).toMatchObject([
      { action: 'game.open_playtest', entity: 'game:cozy' },
      { action: 'game.tell_playtest', entity: 'game:cozy', reason: 'The build is out' },
    ]);
  });
});
