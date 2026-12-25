import { createSessionStore, issueConsoleInvite, migrate, type GameLaunch } from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { launchRow } from './lib/launch-view';
import { launchRoutes } from './lib/launches';
import { SoftPasskey, type AskedPasskey } from './test-fixtures/soft-passkey';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-04-01T09:00:00Z');

/** Putting a game on sale from the console (plan 9.5, 14.2, 15 Launch gate). */
describe('the route that puts a game on sale', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let passkey: SoftPasskey;
  let cookie = '';

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      ...{ prepare: false, max: 4, onnotice: () => undefined },
      connection: { options: '-c role=sp_app' },
    });
    const sessions = createSessionStore(app, { clock: () => NOW });
    const { userId } = await issueConsoleInvite(db.sql, { email: 'ada@example.test', now: NOW });
    passkey = await new SoftPasskey(userId, ORIGIN).register(app, NOW);
    cookie = `__Host-sp_session=${(await sessions.signIn({ userId, method: 'passkey' })).token}`;
    await db.sql`
      INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                            min_supported, size_bytes, sha256, object_key, manifest, signature,
                            key_id)
      SELECT id, 'windows', 'stable', '1.0.0', 1, false, '1.0.0', 1000, ${'ab'.repeat(32)},
             'builds/' || slug || '.zip', '{"expires_at":"2099-01-01T00:00:00Z"}', 's', 'release-test'
      FROM games
    `;
    await db.sql`UPDATE releases SET hash_verified_at = now()`;
    await db.sql`UPDATE releases SET published_at = now()`;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => app.end({ timeout: 5 }));
  beforeEach(() =>
    db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE games SET status = 'announced', launched_at = NULL, launch_mail_hours = NULL,
          notify_closed_at = NULL, platforms = '{windows}'
      `;
    }),
  );

  const BODY = { mailHours: 24, priceCents: '2999', reason: 'It is ready' };
  const post = async (body: object, who = cookie, game = 'horror') => {
    const response = await launchRoutes(() => ({
      sql: app,
      sessions: createSessionStore(app, { clock: () => NOW }),
      limiter: { check: async () => ({ allowed: true }) },
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => NOW,
    })).putOnSale(
      new Request(`${ORIGIN}/console/api/games/${game}/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(who ? { cookie: who } : {}) },
        body: JSON.stringify(body),
      }),
      game,
    );
    const json = (await response.json()) as {
      listed?: number;
      error?: { code: string; message: string; options?: AskedPasskey };
    };
    return { status: response.status, ...json };
  };
  /** As `confirmedRequest` in the browser: signs what the server asks for, and sends it again. */
  const confirmed = async (body: object, game?: string) => {
    const asked = await post(body, cookie, game);
    if (!asked.error?.options) throw new Error(`nothing to sign: ${asked.error?.code}`);
    return post({ ...body, passkey: passkey.answer(asked.error.options) }, cookie, game);
  };
  const horror = async () => {
    const [game] = await db.sql`
      SELECT status, launch_mail_hours AS hours FROM games WHERE slug = 'horror'
    `;
    return { ...game };
  };

  it('takes the founder’s passkey, for the price and the pace that they saw', async () => {
    const asked = await post(BODY);
    expect([asked.status, asked.error?.code]).toEqual([428, 'passkey_needed']);
    expect(await horror()).toEqual({ status: 'announced', hours: null });
    const signed = passkey.answer(asked.error?.options as AskedPasskey);
    // Signed for one pace, and sent with another.
    const other = await post({ ...BODY, mailHours: 6, passkey: signed });
    expect(other.error?.code).toBe('challenge_unusable');
    expect(await confirmed(BODY)).toMatchObject({ status: 200, listed: 0 });
    expect(await horror()).toEqual({ status: 'on_sale', hours: 24 });
    const [entry] = await db.sql`
      SELECT reason FROM audit_log WHERE action = 'game.launch' ORDER BY id DESC LIMIT 1
    `;
    expect(entry).toEqual({ reason: 'It is ready' });
  });

  it('refuses what is not so any more, and says why', async () => {
    const wrong = await confirmed({ ...BODY, priceCents: '1999' });
    expect([wrong.status, wrong.error?.code]).toEqual([409, 'price_changed']);
    expect(wrong.error?.message).toBe('Its price has changed. Check it, and try again.');
    expect((await confirmed(BODY, 'nothing')).status).toBe(404);
    await confirmed(BODY);
    expect((await confirmed(BODY)).error?.message).toBe('Horror game is on sale already.');
  });

  it.each([
    ['another pace', { mailHours: 5 }],
    ['no reason', { reason: '  ' }],
    ['no price', { priceCents: '' }],
    ['something else', { status: 'retired' }],
  ])('refuses %s', async (_what, change) => {
    expect((await post({ ...BODY, ...change })).status).toBe(400);
    expect(await horror()).toMatchObject({ status: 'announced' });
  });

  it('is a founder’s alone', async () => {
    expect((await post(BODY, '')).status).toBe(401);
  });
});

describe('a game on the Launches page', () => {
  const game: GameLaunch = {
    ...{ slug: 'horror', title: 'Horror', status: 'announced', listPriceCents: 2999n },
    ...{ missingBuilds: [], keyArt: true, checkoutOn: true, listed: 1204, launch: null },
  };
  const dates = { locale: 'en-US', timeZone: 'UTC', now: new Date('2027-04-02T09:00:00Z') };
  const row = (more: Partial<GameLaunch> = {}) => launchRow({ ...game, ...more }, 40, dates);

  it('says what is missing before it can go on sale, and what it could do without', () => {
    expect(row()).toMatchObject({
      ...{ price: '$29.99', priceCents: '2999', missing: null, notes: [], listed: 1204 },
      ...{ playtestCopies: 40, launch: null },
    });
    expect(row({ missingBuilds: ['mac', 'windows'] }).missing).toBe(
      'Publish a build for Mac and Windows to its stable channel first, under Releases.',
    );
    expect(row({ keyArt: false, checkoutOn: false }).notes).toEqual([
      'Its checkout is switched off under Kill switches.',
      'It has no key art, so the email goes without a picture.',
    ]);
  });

  it('says how far the news of it has come, and how fast it goes', () => {
    const launch = { at: NOW, mailHours: 6, news: true, told: 812, waiting: 392, leads: 120 };
    expect(row({ status: 'on_sale', launch }).launch).toEqual({
      ...{ since: 'Apr 1', told: '812 of 1,204', leads: 120 },
      waiting: '392 to go, about 201 an hour',
    });
    expect(row({ launch: { ...launch, waiting: 0 } }).launch).toMatchObject({
      ...{ told: '812 of 812', waiting: null },
    });
  });
});
