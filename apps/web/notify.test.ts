import { Writable } from 'node:stream';

import {
  addNotifySignup,
  createRateLimiter,
  createSessionStore,
  MESSAGE_SEND_JOB,
  migrate,
  notifyCounts,
  unsubscribeAddress,
} from '@sp/db';
import {
  canonicalEmail,
  createLogger,
  generateKeyEntry,
  hashIp,
  newNotifyTokenHash,
  notifyToken,
  parseKeyring,
  rateLimitHash,
  serializeCodeCookie,
  serializeSessionCookie,
  uuidv7,
} from '@sp/domain';
import type { TurnstileResult } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedStoreCreators } from './e2e/support/store-creators';
import { notifyRoutes, type NotifyDeps } from './lib/notify';
import { startMessageQueue, type MessageQueue } from './lib/message-queue';
import { NOTIFY_CONSENT_VERSION, NOTIFY_CONSENTS, notifyConsent } from './storefront/notify-me';

/**
 * Notify-me sign-ups (plan 9.5, T36, T57) through the route handlers the form and the confirmation
 * page post to, on a real database and job queue, as the app role.
 */

const ORIGIN = 'https://streamerpay.example';
const START = new Date('2027-03-01T18:00:00.000Z');
const HOUR = 3600;

describe('notify-me sign-ups (plan 9.5)', () => {
  const db = useTestDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const ipHash = parseKeyring(generateKeyEntry(2), { min: 32, max: 64 }, 'IP_HASH_KEYS');
  const creatorIds: Record<string, string> = {};
  const userIds: Record<string, string> = {};
  let app: postgres.Sql;
  let queue: MessageQueue;
  const queueErrors: unknown[] = [];

  // What the outside world says and is, for one test at a time.
  let now: Date;
  let address: string | null;
  let verdict: TurnstileResult;
  let asked: { token: string | null; ip: string | null }[];
  const logged: string[] = [];

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const creators = await seedStoreCreators(db.sql);
    for (const [handle, { creatorId, userId }] of Object.entries(creators)) {
      creatorIds[handle] = creatorId;
      userIds[handle] = userId;
    }
    queue = await startMessageQueue(app, (error) => queueErrors.push(error));
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await queue.stop();
    await app.end({ timeout: 5 });
    expect(queueErrors).toEqual([]);
  });
  beforeEach(async () => {
    now = START;
    address = '203.0.113.9';
    verdict = { success: true };
    asked = [];
    await db.sql`DELETE FROM notify_signups`;
    await db.sql`TRUNCATE rate_limit_hits`;
    await db.sql`DELETE FROM pgboss.job`;
  });

  const routes = (over: Partial<NotifyDeps> = {}) =>
    notifyRoutes(() => ({
      sql: app,
      sessions: createSessionStore(app),
      queue: async () => queue,
      limiter: createRateLimiter(app, (scope, value) => rateLimitHash(ipHash, scope, value)),
      sealing,
      ipHash,
      clientIp: () => address,
      checkBot: async (token, ip) => {
        asked.push({ token, ip });
        return verdict;
      },
      clock: () => now,
      logger: createLogger(
        { level: 'debug' },
        new Writable({
          write(chunk: Buffer, _encoding, done) {
            logged.push(chunk.toString());
            done();
          },
        }),
      ),
      ...over,
    }));

  /** The Cookie header of a browser that came by a streamer's link. */
  const from = (code: string) => ({
    cookie: serializeCodeCookie({ code, source: 'link', tag: 'video-1' }, null).split(';')[0] ?? '',
  });

  const post = (
    path: string,
    fields: Record<string, string>,
    headers: Record<string, string> = {},
  ) =>
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, ...headers },
      body: new URLSearchParams(fields).toString(),
    });

  /** The form as our script sends it. */
  const send = async (
    email: string,
    {
      headers = {},
      fields = {},
      deps,
    }: {
      headers?: Record<string, string>;
      fields?: Record<string, string>;
      deps?: Partial<NotifyDeps>;
    } = {},
  ) => {
    const response = await routes(deps).signUp(
      post(
        '/notify',
        {
          game: 'horror',
          email,
          consent: String(NOTIFY_CONSENT_VERSION),
          token: 'a-token',
          ...fields,
        },
        { accept: 'application/json', ...headers },
      ),
    );
    return {
      code: response.status,
      headers: [...response.headers.entries()],
      body: (await response.json()) as { status: string; retryAfterSeconds?: number },
    };
  };

  const rows = () => db.sql<
    {
      id: string;
      email: string;
      code: string | null;
      uncounted: string | null;
      confirmed: boolean;
      hash: string;
    }[]
  >`
    SELECT s.id, s.email, c.code, s.uncounted, s.confirmed_at IS NOT NULL AS confirmed,
           s.confirm_token_hash AS hash
    FROM notify_signups s LEFT JOIN creator_codes c ON c.id = s.creator_code_id
    ORDER BY s.id
  `;
  const jobs = () => db.sql<{ messageId: string }[]>`
    SELECT data->'payload'->>'messageId' AS "messageId" FROM pgboss.job WHERE name = ${MESSAGE_SEND_JOB}
  `;

  /** Presses the button behind the link in the newest email to `email`. */
  const press = async (email: string) => {
    const mailed = (await rows()).filter((row) => row.email === canonicalEmail(email)).at(-1);
    const token = mailed && notifyToken(sealing, mailed.id, mailed.hash);
    const response = await routes().confirm(post('/notify/confirm/press', { t: token ?? '' }));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`/notify/confirm?t=${token}`);
    expect(response.headers.get('cache-control')).toBe('no-store');
  };
  const signUpAndConfirm = async (email: string, headers: Record<string, string> = {}) => {
    expect((await send(email, { headers })).body).toEqual({ status: 'sent' });
    await press(email);
  };

  /** What the counters on a streamer's dashboard say about the horror game. */
  const counted = async (handle: string) =>
    (await notifyCounts(app, creatorIds[handle] ?? '')).find(({ slug }) => slug === 'horror')
      ?.signups;

  it('credits the right streamer; duplicates and disposable emails don’t count (M1a exit, T57)', async () => {
    await signUpAndConfirm('viewer.one@gmail.com', from('MAYA'));
    expect([await counted('maya'), await counted('alex')]).toEqual([1, 0]);

    // The same person again, however the address is written and whoever's link it is: the first
    // confirmed sign-up keeps the credit.
    await signUpAndConfirm('viewer.one@gmail.com', from('ALEX'));
    await signUpAndConfirm('ViewerOne+games@googlemail.com', from('ALEX'));
    await signUpAndConfirm('viewerone@gmail.com', from('MAYA'));
    expect([await counted('maya'), await counted('alex')]).toEqual([1, 0]);

    // A throwaway address gets its emails, and counts for nobody.
    await signUpAndConfirm('someone@mailinator.com', from('MAYA'));
    expect((await rows()).find((row) => row.email === 'someone@mailinator.com')).toMatchObject({
      code: 'MAYA',
      uncounted: 'disposable',
      confirmed: true,
    });
    expect([await counted('maya'), await counted('alex')]).toEqual([1, 0]);

    // Another person, by an old code of hers; one by Alex's; and one who came by nobody's link.
    await signUpAndConfirm('viewer.two@example.com', from('MAYA_OLD'));
    await signUpAndConfirm('viewer.three@example.com', from('ALEX'));
    await signUpAndConfirm('viewer.four@example.com');
    expect([await counted('maya'), await counted('alex')]).toEqual([2, 1]);

    // A suspended streamer's code gets no credit (6.2), and a sign-up nobody confirmed none either.
    await signUpAndConfirm('viewer.five@example.com', from('SAM'));
    await send('viewer.six@example.com', { headers: from('MAYA') });
    expect([await counted('maya'), await counted('alex'), await counted('sam')]).toEqual([2, 1, 0]);
    expect((await rows()).find((row) => row.email === 'viewer.five@example.com')?.code).toBeNull();

    // Nor does one who has a code but has not agreed to the Creator Terms (their 1.7).
    await db.sql`
      DELETE FROM terms_acceptances
      WHERE user_id = (SELECT user_id FROM creators WHERE handle = 'alex')
    `;
    await signUpAndConfirm('viewer.seven@example.com', from('ALEX'));
    expect((await rows()).find((row) => row.email === 'viewer.seven@example.com')?.code).toBeNull();
    await db.sql`
      INSERT INTO terms_acceptances (user_id, document, version)
      SELECT user_id, 'creator', '1.0' FROM creators WHERE handle = 'alex'
    `;
  });

  it('credits no streamer with a sign-up of their own, which another’s link still can (6.2)', async () => {
    const { token } = await createSessionStore(app).signIn({
      userId: userIds.maya ?? '',
      method: 'twitch',
    });
    const maya = serializeSessionCookie(token, 60).split(';')[0] ?? '';
    const by = (code: string) => ({ cookie: `${from(code).cookie}; ${maya}` });
    await signUpAndConfirm('maya.herself@example.com', by('MAYA_OLD'));
    await signUpAndConfirm('maya.at.alex@example.com', by('ALEX'));
    expect((await rows()).map(({ code }) => code)).toEqual([null, 'ALEX']);
    expect([await counted('maya'), await counted('alex')]).toEqual([0, 1]);
  });

  it('AT-39 Notify-me emails are never visible to streamers', async () => {
    await signUpAndConfirm('viewer.private@example.com', from('MAYA'));
    // What a streamer's side is given is a number per game, and nothing else.
    expect(await notifyCounts(app, creatorIds.maya ?? '')).toEqual([
      { slug: 'horror', title: 'Horror game', signups: 1 },
      { slug: 'cozy', title: 'Cozy platformer', signups: 0 },
      { slug: 'szr', title: 'SZR racing', signups: 0 },
    ]);
    // The email to the viewer is on file as theirs, never as mail of the streamer it credits.
    const messages = await db.sql`
      SELECT creator_id, lead_id FROM messages WHERE recipient = 'viewer.private@example.com'
    `;
    expect(messages).toEqual([{ creator_id: null, lead_id: null }]);
    await expect(
      app`UPDATE messages SET creator_id = ${creatorIds.maya ?? ''}
          WHERE recipient = 'viewer.private@example.com'`,
    ).rejects.toThrow(/messages_notify_signup|permission denied/);
  });

  it('answers the same whoever’s address it is, and does the same work', async () => {
    const states: Record<string, () => Promise<unknown>> = {
      'new.here@example.com': async () => undefined,
      'waiting@example.com': () => send('waiting@example.com'),
      'listed@example.com': () => signUpAndConfirm('listed@example.com'),
      'gone@example.com': async () => {
        await signUpAndConfirm('gone@example.com');
        await unsubscribeAddress(app, 'gone@example.com', { source: 'test', now });
      },
      'bounced@example.com': () => db.sql`
        INSERT INTO suppressions (email_normalized, reason, source)
        VALUES ('bounced@example.com', 'bounce', 'test')
      `,
      'throwaway@mailinator.com': async () => undefined,
    };
    const answers = [];
    for (const [email, arrange] of Object.entries(states)) {
      await arrange();
      const before = (await rows()).length;
      const mail = (await jobs()).length;
      answers.push(await send(email));
      expect((await rows()).length - before, email).toBe(1);
      expect((await jobs()).length - mail, email).toBe(1);
    }
    expect(answers[0]).toMatchObject({ code: 200, body: { status: 'sent' } });
    for (const answer of answers) expect(answer).toEqual(answers[0]);
  });

  it('keeps what plan 10.6 allows: the address, a keyed hash of the IP, and the consent', async () => {
    await send(' Viewer@Example.com ', { headers: { 'x-request-id': 'req_notify_1' } });
    const [row] = await db.sql`SELECT * FROM notify_signups`;
    const ip = hashIp(ipHash, '203.0.113.9');
    expect(row).toMatchObject({
      email: 'viewer@example.com',
      email_normalized: 'viewer@example.com',
      consent_version: NOTIFY_CONSENT_VERSION,
      ip_hmac: ip.hash,
      ip_key_version: 2,
      confirmed_at: null,
      created_at: START,
    });
    expect(JSON.stringify(row)).not.toContain('203.0.113.9');
    // One job, for the message about it, in the worker's own form.
    const [message] = await db.sql<{ id: string }[]>`SELECT id FROM messages`;
    expect(await jobs()).toEqual([{ messageId: message?.id }]);
    // Somebody waits for it, so it goes before any wave of invitations in the queue.
    const [job] = await db.sql`
      SELECT data->>'requestId' AS "requestId", priority FROM pgboss.job
    `;
    expect(job).toEqual({ requestId: 'req_notify_1', priority: 1 });
    // With no address to go by there is no hash.
    address = null;
    await send('other@example.com');
    const [other] = await db.sql`
      SELECT ip_hmac, ip_key_version FROM notify_signups WHERE email = 'other@example.com'
    `;
    expect(other).toEqual({ ip_hmac: null, ip_key_version: null });
  });

  it('stores the sign-up and queues its email together, or neither', async () => {
    const lost = new Error('the queue is down');
    const broken: Partial<NotifyDeps> = {
      queue: async () => ({
        send: async (name, envelope, tx) => {
          await queue.send(name, envelope, tx);
          throw lost;
        },
      }),
    };
    await expect(send('viewer@example.com', { deps: broken })).rejects.toBe(lost);
    expect(await rows()).toEqual([]);
    expect(await jobs()).toEqual([]);
    expect(await db.sql`SELECT 1 FROM messages`).toEqual([]);
    // It queues what the worker sends to people, and nothing else.
    await db.sql.begin((tx) => {
      expect(() => queue.send('payout-run', { requestId: 'r', payload: {} }, tx)).toThrow(
        /does not queue/,
      );
    });
  });

  it('takes a sign-up only past the bot check, asked once for each', async () => {
    await send('viewer@example.com');
    expect(asked).toEqual([{ token: 'a-token', ip: '203.0.113.9' }]);
    await db.sql`DELETE FROM notify_signups`;
    for (const reason of ['missing', 'invalid', 'spent', 'mismatch'] as const) {
      verdict = { success: false, reason };
      expect((await send('viewer@example.com')).body, reason).toEqual({ status: 'bot_check' });
    }
    for (const reason of ['unavailable', 'misconfigured'] as const) {
      logged.length = 0;
      verdict = { success: false, reason };
      expect((await send('viewer@example.com')).body, reason).toEqual({ status: 'unavailable' });
      // Ours to put right, so it is an error in the logs.
      expect(JSON.parse(logged.at(-1) ?? '{}')).toMatchObject({
        level: 50,
        event: 'notify.bot_check',
        reason,
      });
    }
    expect(await rows()).toEqual([]);
  });

  it('says what is wrong with what was sent, before the bot check is asked', async () => {
    for (const email of ['', 'viewer', 'viewer@', '@example.com', 'a b@example.com', 'v@localhost'])
      expect((await send(email)).body, email).toEqual({ status: 'bad_email' });
    expect((await send(`${'v'.repeat(250)}@example.com`)).body).toEqual({ status: 'bad_email' });
    // A game that is not ours, and a consent sentence we never wrote.
    for (const [name, value] of [
      ['game', 'x'.repeat(60)],
      ['game', ''],
      ['consent', '0'],
      ['consent', ''],
      ['consent', 'constructor'],
    ] as const) {
      const sent = await send('viewer@example.com', { fields: { [name]: value } });
      expect(sent.body, `${name}=${value}`).toEqual({ status: 'stale' });
    }
    expect(asked).toEqual([]);
    expect((await send('viewer@example.com', { fields: { game: 'nope' } })).body).toEqual({
      status: 'stale',
    });
    const json = post('/notify', {}, { accept: 'application/json', 'content-type': 'text/json' });
    expect((await routes().signUp(json)).status).toBe(415);
    const long = post('/notify', { email: 'v'.repeat(5000) }, { accept: 'application/json' });
    expect((await routes().signUp(long)).status).toBe(413);
    expect(await rows()).toEqual([]);
  });

  it('takes nobody for a game that has launched, or left the store', async () => {
    try {
      for (const status of ['on_sale', 'retired']) {
        await db.sql`UPDATE games SET status = ${status} WHERE slug = 'horror'`;
        expect((await send('viewer@example.com')).body, status).toEqual({ status: 'stale' });
      }
      expect(await rows()).toEqual([]);
      await db.sql`
        UPDATE games SET status = 'playtest', playtest_ends_at = now() + interval '7 days'
        WHERE slug = 'horror'
      `;
      expect((await send('viewer@example.com')).body).toEqual({ status: 'sent' });
    } finally {
      await db.sql`
        UPDATE games SET status = 'announced', playtest_ends_at = NULL WHERE slug = 'horror'
      `;
    }
  });

  it('sends a form that came without our script back to its page, with nothing stored', async () => {
    const native = (fields: Record<string, string>) =>
      routes().signUp(post('/notify', fields, { accept: 'text/html' }));
    const sent = await native({ game: 'horror', email: 'viewer@example.com', consent: '1' });
    expect(sent.status).toBe(303);
    expect(sent.headers.get('location')).toBe('/games/horror?notify=again#notify-email');
    // Never on to somewhere else.
    for (const game of ['', '//evil.example', '../../x', 'Horror?x=1#y']) {
      expect((await native({ game, email: 'viewer@example.com' })).headers.get('location')).toBe(
        '/',
      );
    }
    expect(await rows()).toEqual([]);
    expect(asked).toEqual([]);
  });

  describe('limits (plan 3.10, T57)', () => {
    /** Signs up `count` people in the same second, from one network. */
    const crowd = async (count: number, name: string) => {
      const answers = [];
      for (let i = 0; i < count; i += 1) {
        answers.push((await send(`${name}.${i}@example.com`, { headers: from('MAYA') })).body);
      }
      return answers;
    };
    const wait = (seconds: number) => {
      now = new Date(now.getTime() + seconds * 1000);
    };

    it('refuses the 21st try of one network in a minute, and says how long to wait', async () => {
      expect(new Set((await crowd(20, 'first')).map((body) => body.status))).toEqual(
        new Set(['sent']),
      );
      wait(20);
      const refused = await send('late@example.com');
      expect(refused).toMatchObject({
        code: 429,
        body: { status: 'rate_limited', retryAfterSeconds: 40 },
      });
      expect(refused.headers).toContainEqual(['retry-after', '40']);
      // The next network is not held up, and nor is this one a minute later.
      address = '198.51.100.7';
      expect((await send('elsewhere@example.com')).body.status).toBe('sent');
      address = '203.0.113.9';
      wait(40);
      expect((await send('late@example.com')).body.status).toBe('sent');
    });

    it('counts the first 20 of an hour for the streamer, and not the rest of a burst', async () => {
      await crowd(20, 'first');
      wait(60);
      await crowd(5, 'second');
      for (const { email } of await rows()) await press(email);
      expect(await counted('maya')).toBe(20);
      expect((await rows()).filter((row) => row.uncounted === 'ip_burst')).toHaveLength(5);
      // Everybody is on the list all the same.
      expect((await rows()).filter((row) => row.confirmed)).toHaveLength(25);
      wait(HOUR);
      await signUpAndConfirm('next.hour@example.com', from('MAYA'));
      expect(await counted('maya')).toBe(21);
    });

    it('sends one address no more than six emails a day, and does not say so', async () => {
      const spellings = ['pestered@gmail.com', 'p.estered@gmail.com', 'pestered+x@gmail.com'];
      const answers = [];
      for (let i = 0; i < 9; i += 1) {
        address = `203.0.113.${i}`;
        answers.push(await send(spellings[i % 3] ?? ''));
      }
      for (const answer of answers) expect(answer).toEqual(answers[0]);
      expect(answers[0]?.body).toEqual({ status: 'sent' });
      expect(await jobs()).toHaveLength(6);
      wait(24 * HOUR);
      await send('pestered@gmail.com');
      expect(await jobs()).toHaveLength(7);
    });

    it('sends for one network at most 200 a day', async () => {
      const day = createRateLimiter(app, (scope, value) => rateLimitHash(ipHash, scope, value));
      for (let i = 0; i < 199; i += 1) await day.check('notify_me.day', { ip: address }, now);
      expect((await send('last@example.com')).body.status).toBe('sent');
      const refused = await send('one.more@example.com');
      expect(refused).toMatchObject({ code: 429, body: { status: 'rate_limited' } });
      // Until midnight, six hours on.
      expect(refused.body.retryAfterSeconds).toBe(6 * HOUR);
    });
  });

  it('confirms by the button, once, and takes no link that is not ours', async () => {
    await send('viewer@example.com');
    await press('viewer@example.com');
    const [first] = await db.sql<{ at: Date }[]>`SELECT confirmed_at AS at FROM notify_signups`;
    expect(first?.at).toEqual(START);
    now = new Date(START.getTime() + 60_000);
    await press('viewer@example.com');
    expect(await db.sql`SELECT confirmed_at AS at FROM notify_signups`).toEqual([first]);
    for (const t of ['', 'x', 'A'.repeat(43), 'A'.repeat(500)]) {
      const response = await routes().confirm(post('/notify/confirm/press', { t }));
      expect(response.status).toBe(303);
      // One that could be ours goes back to its page, which says that it is not.
      expect(response.headers.get('location')).toBe(
        t.length === 43 ? `/notify/confirm?t=${t}` : '/notify/confirm',
      );
    }
  });

  it('writes nobody’s address in a log line', async () => {
    logged.length = 0;
    await signUpAndConfirm('quiet.viewer@example.com', from('MAYA'));
    for (let i = 0; i < 7; i += 1) await send('quiet.viewer@example.com');
    verdict = { success: false, reason: 'unavailable' };
    await send('quiet.viewer@example.com');
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).not.toMatch(/quiet|viewer|203\.0\.113/);
    }
  });

  it('keeps the words of every consent somebody gave', () => {
    // Never edit one of these: change the form by adding the next version (9.5).
    expect(
      Object.fromEntries(
        Object.entries(NOTIFY_CONSENTS).map(([version, words]) => [version, words('SZR racing')]),
      ),
    ).toEqual({ 1: 'We’ll email you once, when SZR racing launches. Unsubscribe any time.' });
    expect(notifyConsent('SZR racing')).toBe(
      NOTIFY_CONSENTS[NOTIFY_CONSENT_VERSION]?.('SZR racing'),
    );
    expect(NOTIFY_CONSENT_VERSION).toBe(Math.max(...Object.keys(NOTIFY_CONSENTS).map(Number)));
  });

  it('knows a sign-up another process stored, by the same keys', async () => {
    const id = uuidv7();
    await addNotifySignup(app, queue, {
      id,
      gameSlug: 'szr',
      email: 'elsewhere@example.com',
      codeId: null,
      confirmTokenHash: newNotifyTokenHash(sealing, id),
      uncounted: null,
      consentVersion: 1,
      ip: null,
      requestId: 'req_other',
      now,
    });
    await press('elsewhere@example.com');
    expect((await rows())[0]?.confirmed).toBe(true);
  });
});
