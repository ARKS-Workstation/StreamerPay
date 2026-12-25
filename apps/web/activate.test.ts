import { randomUUID } from 'node:crypto';

import { DEVICE_CODE_SECONDS, ROUTE_LIMITS } from '@sp/config';
import {
  createRateLimiter,
  createSessionStore,
  giveFreeCopies,
  issueCreatorCode,
  migrate,
  pollActivation,
  startActivation,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { hashSessionToken, SESSION_COOKIE_NAME } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { activateRoutes, type ActivateAnswer, type ActivationView } from './lib/activate';
import { creatorTermsVersion } from './lib/creator-terms';
import { webLogger } from './lib/log';
import { tooManyTries } from './lib/too-many';

/**
 * What `/activate` asks for (plan 8.2, 3.10), on a real database as the app's role: a signed-in
 * person finds what is asking by the code from its screen, and approves it or turns it down.
 */
describe('the requests of /activate (plan 8.2)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  const NOW = new Date('2027-01-10T12:00:00Z');
  const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };
  const logged: string[] = [];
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
    await app?.end({ timeout: 5 });
  });

  const routes = (over: { limiter?: RateLimiter; ip?: string; now?: Date } = {}) =>
    activateRoutes(() => ({
      sql: app,
      sessions,
      limiter: over.limiter ?? allowAll,
      clientIp: () => over.ip ?? '203.0.113.7',
      clock: () => over.now ?? NOW,
      logger: webLogger('info', { write: (line: string) => logged.push(line) }),
    }));
  type Routes = ReturnType<typeof routes>;

  const request = (cookie: string | null, body: unknown) =>
    new Request('https://streamerpay.example/activate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  /** The four requests of one person, each giving its answer. */
  const as = (cookie: string, over: Parameters<typeof routes>[0] = {}) => {
    const send = async (route: keyof Routes, body: unknown): Promise<ActivateAnswer> => {
      const response = await routes(over)[route](request(cookie, body));
      expect(response.headers.get('cache-control')).toBe('no-store');
      return (await response.json()) as ActivateAnswer;
    };
    return {
      find: (code: string) => send('find', { code }),
      approve: (activation: string) => send('approve', { activation }),
      deny: (activation: string) => send('deny', { activation }),
      remove: (device: string) => send('remove', { device }),
      /** Finds what is asking with a code that should lead to something. */
      see: async (code: string): Promise<ActivationView> => {
        const found = await send('find', { code });
        if (found.status !== 'waiting') throw new Error(found.status);
        return found.activation;
      },
    };
  };

  /** Someone with an account, signed in, and nothing else. */
  async function person(): Promise<{ userId: string; cookie: string }> {
    n += 1;
    const email = `activate${n}@example.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    const { token } = await sessions.signIn({ userId, method: 'twitch', presentedToken: null });
    return { userId, cookie: `${SESSION_COOKIE_NAME}=${token}` };
  }

  /** A creator as signing up leaves them, up to a step. The last one brings the free copies. */
  async function creator(step: 'channel' | 'terms' | 'done' = 'done', tier = 'full') {
    const who = await person();
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle, tier) VALUES (${who.userId}, ${`plays${n}`}, ${tier})
      RETURNING id
    `;
    const id = row?.id ?? '';
    if (step === 'channel') return who;
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
      VALUES (${id}, 'twitch', ${`t${n}`}, 'oauth')
    `;
    await issueCreatorCode(db.sql, {
      creatorId: id,
      channelName: `plays${n}`,
      platform: 'twitch',
      now: NOW,
    });
    if (step === 'terms') return who;
    await db.sql`
      INSERT INTO terms_acceptances (user_id, document, version)
      VALUES (${who.userId}, 'creator', ${creatorTermsVersion()})
    `;
    await giveFreeCopies(app, NOW, who.userId);
    return who;
  }

  /** A game that shows a code, and what its polls hear. */
  async function game(deviceName = 'Maya’s PC', installId: string = randomUUID()) {
    const started = await app.begin((tx) =>
      startActivation(tx, { game: 'horror', installId, platform: 'windows', deviceName }, NOW),
    );
    if (!started) throw new Error('no such game');
    return {
      code: started.userCode,
      hears: async () => {
        const { deviceCode } = started;
        const polled = await app.begin((tx) => pollActivation(tx, { deviceCode, installId }, NOW));
        return polled.status;
      },
    };
  }

  it('shows a creator what is asking, and approves it for their free copy', async () => {
    const maya = as((await creator()).cookie);
    const horror = await game();
    // As anyone may type it.
    const typed = ` ${horror.code.slice(0, 4).toLowerCase()}-${horror.code.slice(4)}`;
    const asking = await maya.see(typed);
    expect(asking).toEqual({
      id: expect.any(String) as string,
      game: expect.any(String) as string,
      platform: 'Windows',
      device: 'Maya’s PC',
    });
    // Looking decides nothing.
    expect(await horror.hears()).toBe('pending');
    expect(await maya.approve(asking.id)).toEqual({ status: 'approved' });
    expect(await horror.hears()).toBe('approved');
    // Pressed twice, looked up again, or regretted: it stays approved.
    expect(await maya.approve(asking.id)).toEqual({ status: 'approved' });
    expect(await maya.find(horror.code)).toEqual({ status: 'approved' });
    expect(await maya.deny(asking.id)).toEqual({ status: 'approved' });
  });

  it('turns a device down, for good', async () => {
    const maya = as((await creator()).cookie);
    const stranger = await game('Someone else’s PC');
    const { id } = await maya.see(stranger.code);
    expect(await maya.deny(id)).toEqual({ status: 'denied' });
    expect(await stranger.hears()).toBe('denied');
    expect(await maya.approve(id)).toEqual({ status: 'expired' });
  });

  it('answers a wrong, an expired and another person’s code without saying more', async () => {
    const maya = as((await creator()).cookie);
    for (const typed of ['', 'BCDF', 'BCDF-GHJ7', 'BCDFGHJK', 'x'.repeat(65)]) {
      expect(await maya.find(typed)).toEqual({ status: 'not_found' });
    }
    const { code } = await game();
    const { id } = await maya.see(code);
    const tooLate = new Date(NOW.getTime() + DEVICE_CODE_SECONDS * 1000);
    const late = as((await creator()).cookie, { now: tooLate });
    expect(await late.find(code)).toEqual({ status: 'expired' });
    expect(await late.approve(id)).toEqual({ status: 'expired' });

    const other = as((await creator()).cookie);
    expect(await maya.approve(id)).toEqual({ status: 'approved' });
    expect(await other.find(code)).toEqual({ status: 'expired' });
    expect(await other.approve(id)).toEqual({ status: 'expired' });
    // An ID that is none, or nobody's.
    for (const made of ['', 'horror', randomUUID()]) {
      expect(await maya.approve(made)).toEqual({ status: 'not_found' });
      expect(await maya.deny(made)).toEqual({ status: 'not_found' });
    }
  });

  it('approves nothing without a copy of the game, and says what would help', async () => {
    const asks = async (cookie: string) => {
      const { code, hears } = await game();
      const page = as(cookie);
      const answer = await page.approve((await page.see(code)).id);
      expect(await hears()).toBe('pending');
      return answer;
    };
    const none = { status: 'no_copy', finish: null, limited: false };
    expect(await asks((await person()).cookie)).toEqual(none);
    // A sign-up that stopped halfway leads on from where it is; the copies come at its end.
    expect(await asks((await creator('channel')).cookie)).toEqual({
      ...none,
      finish: '/join/channel',
    });
    const halfway = await creator('terms');
    const byCode = await sessions.signIn({ userId: halfway.userId, method: 'email_code' });
    for (const cookie of [halfway.cookie, `${SESSION_COOKIE_NAME}=${byCode.token}`]) {
      expect(await asks(cookie)).toEqual({ ...none, finish: '/join/terms' });
    }
    // A streamer of the limited tier has none, and hears why.
    expect(await asks((await creator('done', 'limited')).cookie)).toEqual({
      ...none,
      limited: true,
    });
    const ended = await creator();
    await db.sql`
      UPDATE entitlements SET status = 'revoked', revoked_at = ${NOW} WHERE user_id = ${ended.userId}
    `;
    expect(await asks(ended.cookie)).toEqual(none);
    const disputed = await creator();
    await db.sql`UPDATE entitlements SET status = 'suspended' WHERE user_id = ${disputed.userId}`;
    expect(await asks(disputed.cookie)).toEqual({ status: 'on_hold' });
  });

  it('at the device limit lists the devices, and gives a removed one’s place away', async () => {
    const maya = as((await creator()).cookie);
    for (const name of ['Desk', 'Laptop', 'Living room']) {
      await maya.approve((await maya.see((await game(name)).code)).id);
    }
    const fourth = await game('New PC');
    const { id } = await maya.see(fourth.code);
    const full = await maya.approve(id);
    if (full.status !== 'device_limit') throw new Error(full.status);
    expect(full.limit).toBe(3);
    expect(full.devices.map(({ name }) => name).sort()).toEqual(['Desk', 'Laptop', 'Living room']);
    expect(full.devices[0]).toMatchObject({ platform: 'Windows', lastSeen: NOW.toISOString() });
    expect(await fourth.hears()).toBe('pending');

    // Nobody else removes a device of theirs.
    const desk = full.devices.find(({ name }) => name === 'Desk')?.id ?? '';
    const active = () => db.sql`SELECT 1 FROM devices WHERE id = ${desk} AND removed_at IS NULL`;
    const other = as((await creator()).cookie);
    for (const device of [desk, 'desk', '']) await other.remove(device);
    expect(await active()).toHaveLength(1);

    expect(await maya.remove(desk)).toEqual({ status: 'removed' });
    expect(await active()).toHaveLength(0);
    expect(await maya.approve(id)).toEqual({ status: 'approved' });
    expect(await fourth.hears()).toBe('approved');
  });

  it('stops guesses, of an account and of an address, before looking at the code', async () => {
    const limiter = createRateLimiter(app, (scope, value) => hashSessionToken(`${scope}:${value}`));
    const { code } = await game();
    const { limit } = ROUTE_LIMITS['activate.user_code'].account;
    const guesser = (await creator()).cookie;
    const moving = (i: number) => as(guesser, { limiter, ip: `198.51.100.${i}` });
    for (let i = 0; i < limit; i += 1) {
      expect(await moving(i).find('BCDFGHJK')).toEqual({ status: 'not_found' });
    }
    // The right code comes too late, also from another address.
    const refused = await routes({ limiter, ip: '198.51.100.200' }).find(
      request(guesser, { code }),
    );
    expect(refused.status).toBe(429);
    const answer = (await refused.json()) as { status: string; retryAfterSeconds: number };
    expect(answer).toEqual({ status: 'rate_limited', retryAfterSeconds: 900 });
    expect(refused.headers.get('retry-after')).toBe('900');
    expect(refused.headers.get('cache-control')).toBe('no-store');

    // Many accounts at one address are one guesser.
    const shared = { limiter, ip: '198.51.100.250' };
    for (let i = 0; i < limit; i += 1) await as((await person()).cookie, shared).find('BCDFGHJK');
    expect(await as((await person()).cookie, shared).find(code)).toMatchObject({
      status: 'rate_limited',
    });
    expect(await as((await person()).cookie, { limiter }).find(code)).toMatchObject({
      status: 'waiting',
    });
    expect(tooManyTries(90)).toBe('Too many tries. Wait a minute, then try again.');
    expect(tooManyTries(91)).toBe('Too many tries. Wait 2 minutes, then try again.');
    expect(tooManyTries(5400)).toBe('Too many tries. Wait 90 minutes, then try again.');
    expect(tooManyTries(5401)).toBe('Too many tries. Wait 2 hours, then try again.');
  });

  it('answers nobody who is not signed in, and nothing that is not a request of the page', async () => {
    const { cookie } = await creator();
    const { code, hears } = await game();
    const { id } = await as(cookie).see(code);
    const counted: string[] = [];
    const limiter: RateLimiter = {
      check: async (route) => {
        counted.push(route);
        return { allowed: true };
      },
    };
    const ended = `${SESSION_COOKIE_NAME}=${'A'.repeat(43)}`;
    for (const nobody of [null, ended]) {
      for (const route of ['find', 'approve', 'deny', 'remove'] as const) {
        const body = { code, activation: id, device: id };
        const response = await routes({ limiter })[route](request(nobody, body));
        expect(response.status).toBe(401);
      }
    }
    expect(counted).toEqual([]);
    expect(await hears()).toBe('pending');

    const { find, approve } = routes();
    expect((await find(request(cookie, 'code=1'))).status).toBe(400);
    expect((await find(request(cookie, { code: 'x'.repeat(2000) }))).status).toBe(413);
    for (const odd of [null, [], { code: 7 }, { code: [code] }]) {
      expect(await (await find(request(cookie, odd))).json()).toEqual({ status: 'not_found' });
      expect(await (await approve(request(cookie, odd))).json()).toEqual({ status: 'not_found' });
    }
  });

  it('logs what came of each request, and neither the code nor the device', async () => {
    logged.length = 0;
    const maya = as((await creator()).cookie);
    const { code } = await game('Hideaway rig');
    const { id } = await maya.see(code);
    await maya.approve(id);
    expect(logged.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
      expect.objectContaining({ event: 'activate.find', outcome: 'waiting' }),
      expect.objectContaining({ event: 'activate.approve', outcome: 'approved' }),
    ]);
    for (const secret of [code, `${code.slice(0, 4)}-${code.slice(4)}`, 'Hideaway']) {
      expect(logged.join('')).not.toContain(secret);
    }
  });
});
