import { Writable } from 'node:stream';

import { createRateLimiter, createSessionStore, MESSAGE_SEND_JOB, migrate } from '@sp/db';
import {
  createLogger,
  generateKeyEntry,
  parseKeyring,
  rateLimitHash,
  readSessionCookie,
  signInCode,
  uuidv7,
} from '@sp/domain';
import type { TurnstileResult } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { emailSignInRoutes, emailSignInStart, type EmailSignInDeps } from './lib/email-sign-in';
import { startMessageQueue, type MessageQueue } from './lib/message-queue';
import type { EnterCodeAnswer, SendCodeAnswer } from './sign-in-ui/email-code';

/**
 * Signing in with a code from an email (plan 6.1 step 2, P5) through the route handlers the form
 * posts to, on a real database and job queue, as the app role.
 */

const ORIGIN = 'https://streamerpay.example';
const START = new Date('2027-03-01T18:00:00.000Z');
const MINUTE = 60_000;
const PAGE = '/checkout/horror';

describe('signing in with a code from an email (plan 6.1 step 2)', () => {
  const db = useTestDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const ipHash = parseKeyring(generateKeyEntry(2), { min: 32, max: 64 }, 'IP_HASH_KEYS');
  let app: postgres.Sql;
  let queue: MessageQueue;
  const queueErrors: unknown[] = [];

  // What the outside world says and is, for one test at a time.
  let now: Date;
  let address: string | null;
  let verdict: TurnstileResult;
  let asked: { token: string | null; ip: string | null }[];
  let logged: string[];

  beforeAll(async () => {
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('TURNSTILE_SITE_KEY', '0x4AAAAAAA000000000000');
    vi.stubEnv('TURNSTILE_SECRET_KEY', '0x4AAAAAAA00000000000000000000000');
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    queue = await startMessageQueue(app, (error) => queueErrors.push(error));
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await queue.stop();
    await app.end({ timeout: 5 });
    expect(queueErrors).toEqual([]);
  });
  beforeEach(async () => {
    now = START;
    address = '203.0.113.9';
    verdict = { success: true };
    asked = [];
    logged = [];
    await db.sql`DELETE FROM sign_in_codes`;
    await db.sql`TRUNCATE rate_limit_hits`;
    await db.sql`DELETE FROM pgboss.job`;
  });

  const routes = (over: Partial<EmailSignInDeps> = {}) =>
    emailSignInRoutes(() => ({
      sql: app,
      queue: async () => queue,
      limiter: createRateLimiter(app, (scope, value) => rateLimitHash(ipHash, scope, value)),
      sessions: createSessionStore(app),
      sealing,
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
  const BY_SCRIPT = { accept: 'application/json' };

  /** Asks for a code as our script does, and reads the answer with what it was sent with. */
  const ask = async (
    fields: Record<string, string>,
    {
      headers = {},
      deps,
    }: { headers?: Record<string, string>; deps?: Partial<EmailSignInDeps> } = {},
  ) => {
    const response = await routes(deps).send(
      post(
        '/sign-in/email',
        { page: PAGE, token: 'a-token', ...fields },
        { ...BY_SCRIPT, ...headers },
      ),
    );
    return {
      code: response.status,
      headers: [...response.headers.entries()],
      body: (await response.json()) as SendCodeAnswer,
    };
  };
  /** The ID of a new code for `email`. */
  const sentTo = async (email: string): Promise<string> => {
    const { body } = await ask({ email });
    expect(body).toEqual({ status: 'sent', id: expect.any(String) as string });
    return body.status === 'sent' ? body.id : '';
  };

  const rows = () => db.sql<{ id: string; email: string; hash: string; tries: number }[]>`
    SELECT id, email, code_hash AS hash, wrong_tries AS tries FROM sign_in_codes ORDER BY id
  `;
  /** The code in the email, which the worker makes from the row. */
  const codeIn = async (id: string): Promise<string> => {
    const row = (await rows()).find((one) => one.id === id);
    const code = row && signInCode(sealing, { id, codeHash: row.hash });
    if (!code) throw new Error('no such code');
    return code;
  };
  const wrongFor = async (id: string) => ((await codeIn(id)) === '000000' ? '111111' : '000000');

  const enter = (fields: Record<string, string>, headers: Record<string, string> = BY_SCRIPT) =>
    routes().enter(post('/sign-in/code', { page: PAGE, ...fields }, headers));
  const answerOf = async (response: Response) => (await response.json()) as EnterCodeAnswer;

  /** Whose session an answer started. */
  const signedIn = async (response: Response) => {
    const token = readSessionCookie(response.headers.get('set-cookie')?.split(';')[0] ?? null);
    const session = await createSessionStore(app).read(token);
    if (!session) return null;
    const [user] = await db.sql<{ email: string }[]>`
      SELECT email FROM users WHERE id = ${session.userId}
    `;
    return { email: user?.email, method: session.method };
  };
  const addUser = async (email: string) => {
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email.toLowerCase()})
      RETURNING id
    `;
    return user?.id ?? '';
  };

  it('signs a new buyer in with the code from the email, and makes their account', async () => {
    const id = await sentTo('New.Buyer@example.com');
    const [row] = await rows();
    expect(row).toMatchObject({ id, email: 'new.buyer@example.com' });
    // Stored as a hash: the code itself is nowhere in the database.
    expect(row?.hash).toMatch(/^[0-9a-f]{64}$/);

    const [message] = await db.sql`
      SELECT kind, recipient, template_id, sign_in_code_id FROM messages WHERE sign_in_code_id = ${id}
    `;
    expect(message).toEqual({
      kind: 'service',
      recipient: 'new.buyer@example.com',
      template_id: 'sign-in-code',
      sign_in_code_id: id,
    });
    const [jobs] = await db.sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM pgboss.job WHERE name = ${MESSAGE_SEND_JOB}
    `;
    expect(jobs?.count).toBe(1);

    const response = await enter({ sent: id, code: await codeIn(id) });
    expect(await signedIn(response)).toEqual({
      email: 'new.buyer@example.com',
      method: 'email_code',
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toMatch(/^__Host-sp_session=.*HttpOnly/);
    expect(await answerOf(response)).toEqual({ status: 'signed_in' });
  });

  it('signs somebody who has an account in to that one, and only once with a code', async () => {
    const userId = await addUser('known@example.com');
    const id = await sentTo('Known@Example.com');
    const code = await codeIn(id);
    const first = await enter({ sent: id, code });
    expect(await signedIn(first)).toEqual({ email: 'known@example.com', method: 'email_code' });
    const [users] = await db.sql<{ ids: string[] }[]>`
      SELECT array_agg(id::text) AS ids FROM users WHERE email_normalized = 'known@example.com'
    `;
    expect(users?.ids).toEqual([userId]);

    const second = await enter({ sent: id, code });
    expect(second.headers.get('set-cookie')).toBeNull();
    expect(await answerOf(second)).toEqual({ status: 'ended' });
  });

  it('ends the session the browser had before', async () => {
    const before = await createSessionStore(app).signIn({
      userId: await addUser('before@example.com'),
      method: 'twitch',
      presentedToken: null,
    });
    const id = await sentTo('after@example.com');
    const response = await enter(
      { sent: id, code: await codeIn(id) },
      { ...BY_SCRIPT, cookie: `__Host-sp_session=${before.token}` },
    );
    expect(await signedIn(response)).toMatchObject({ email: 'after@example.com' });
    expect(await createSessionStore(app).read(before.token)).toBeNull();
  });

  it('answers the same whoever’s address it is, and does the same work', async () => {
    await addUser('has.account@example.com');
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES ('stopped@example.com', 'complaint', 'webhook')
    `;
    const answers = [];
    for (const email of ['has.account@example.com', 'nobody@example.com', 'stopped@example.com']) {
      const { code, headers, body } = await ask({ email });
      answers.push({ code, headers, body: { ...body, id: 'an ID' } });
    }
    expect(answers[0]).toMatchObject({ code: 200, body: { status: 'sent' } });
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    // Whether an address gets mail is found out when it is sent, not here.
    expect(await rows()).toHaveLength(3);
    // Nor does the log say who asked.
    expect(logged.join('')).toContain('sign_in.code_sent');
    expect(logged.join('')).not.toMatch(/example\.com|203\.0\.113/);
  });

  it('takes a try for each wrong code, says how many are left, and ends with the last', async () => {
    const id = await sentTo('guess@example.com');
    const wrong = await wrongFor(id);
    for (const triesLeft of [2, 1]) {
      expect(await answerOf(await enter({ sent: id, code: wrong }))).toEqual({
        status: 'wrong',
        triesLeft,
      });
    }
    expect(await answerOf(await enter({ sent: id, code: wrong }))).toEqual({ status: 'ended' });
    // Too late for the right one.
    const late = await enter({ sent: id, code: await codeIn(id) });
    expect(await answerOf(late)).toEqual({ status: 'ended' });
    expect(late.headers.get('set-cookie')).toBeNull();
    expect(logged.join('')).not.toMatch(new RegExp(`${wrong}|${id}|guess@`));
  });

  it('lets one of two people win who type the same code at the same moment', async () => {
    const id = await sentTo('twice@example.com');
    const code = await codeIn(id);
    const answers = await Promise.all([enter({ sent: id, code }), enter({ sent: id, code })]);
    const said = await Promise.all(answers.map(answerOf));
    expect(said.map(({ status }) => status).sort()).toEqual(['ended', 'signed_in']);
  });

  it('ends a code after ten minutes, and knows none that it did not send', async () => {
    const id = await sentTo('slow@example.com');
    now = new Date(START.getTime() + 10 * MINUTE);
    expect(await answerOf(await enter({ sent: id, code: await codeIn(id) }))).toEqual({
      status: 'ended',
    });
    for (const sent of [uuidv7(), 'nonsense', '']) {
      expect(await answerOf(await enter({ sent, code: '123456' })), sent).toEqual({
        status: 'ended',
      });
    }
  });

  it('sends a new code to the address of the one before, without being told it again', async () => {
    const id = await sentTo('again@example.com');
    now = new Date(START.getTime() + 11 * MINUTE);
    const { body } = await ask({ sent: id });
    expect(body.status).toBe('sent');
    const [, second] = await rows();
    expect(second?.email).toBe('again@example.com');
    expect(second?.id).not.toBe(id);

    // Deleted since, or never one of ours: the address has to be typed again.
    await db.sql`DELETE FROM sign_in_codes`;
    expect((await ask({ sent: id })).body).toEqual({ status: 'stale' });
    expect((await ask({ sent: 'nonsense' })).body).toEqual({ status: 'stale' });
    expect(await rows()).toEqual([]);
  });

  it('refuses what is no address, before the bot check and for no limit', async () => {
    for (const email of ['', 'nobody', 'a@b', 'two@example.com, three@example.com']) {
      expect((await ask({ email })).body, email).toEqual({ status: 'bad_email' });
    }
    expect(asked).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it('sends nothing when the bot check says no, and tells our fault from theirs', async () => {
    verdict = { success: false, reason: 'invalid' };
    // More often than an address may be sent codes: nobody can use up its owner's.
    for (let i = 0; i < 6; i++) {
      expect((await ask({ email: 'kept.out@example.com' })).body).toEqual({ status: 'bot_check' });
    }
    expect(asked[0]).toEqual({ token: 'a-token', ip: '203.0.113.9' });
    expect(await rows()).toEqual([]);
    address = '203.0.113.10';
    verdict = { success: true };
    await sentTo('kept.out@example.com');

    for (const reason of ['unavailable', 'misconfigured'] as const) {
      verdict = { success: false, reason };
      logged = [];
      expect((await ask({ email: 'ours@example.com' })).body).toEqual({ status: 'unavailable' });
      // An error, 50 in the log, since it is ours to mend.
      expect(logged.map((line) => JSON.parse(line) as unknown)).toEqual([
        expect.objectContaining({ level: 50, event: 'sign_in.bot_check', reason }),
      ]);
    }
  });

  it('limits the codes one network asks for, and the codes one address is sent', async () => {
    for (let i = 0; i < 10; i++) await sentTo(`viewer.${i}@example.com`);
    const network = await ask({ email: 'viewer.10@example.com' });
    expect(network).toMatchObject({ code: 429, body: { status: 'rate_limited' } });
    expect(new Headers(network.headers).get('retry-after')).toMatch(/^\d+$/);

    // However it is written, and wherever it is asked from.
    for (let i = 0; i < 5; i++) {
      address = `198.51.100.${i}`;
      await sentTo(i % 2 ? 'Flooded+x@example.com' : 'flooded@example.com');
    }
    address = '198.51.100.9';
    expect(await ask({ email: 'flooded@example.com' })).toMatchObject({
      code: 429,
      body: { status: 'rate_limited' },
    });
    await sentTo('somebody.else@example.com');
    now = new Date(START.getTime() + 15 * MINUTE);
    await sentTo('flooded@example.com');
  });

  it('lets the owner of an address in, however often a stranger guesses at it (M2 review)', async () => {
    // Every code that the address gets in a quarter of an hour, but for one, and more tries than each has.
    const said = [];
    for (let i = 1; i < 5; i++) {
      address = `198.51.100.${i}`;
      const id = await sentTo('target@example.com');
      const code = await wrongFor(id);
      for (let tries = 0; tries < 6; tries++) {
        said.push((await answerOf(await enter({ sent: id, code }))).status);
      }
    }
    expect(said.filter((status) => status === 'wrong')).toHaveLength(4 * 2);
    expect(said.filter((status) => status === 'ended')).toHaveLength(4 * 4);

    address = '203.0.113.77';
    const id = await sentTo('target@example.com');
    const entered = await enter({ sent: id, code: await codeIn(id) });
    expect(await answerOf(entered)).toEqual({ status: 'signed_in' });
    expect(entered.headers.get('set-cookie')).toContain('__Host-sp_session=');
  });

  it('limits the tries from one network, whatever they are at', async () => {
    const id = await sentTo('viewer@example.com');
    for (let i = 0; i < 30; i++) await enter({ sent: uuidv7(), code: '123456' });
    const limited = await enter({ sent: id, code: await codeIn(id) });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('set-cookie')).toBeNull();
    expect(await answerOf(limited)).toMatchObject({ status: 'rate_limited' });
    expect((await rows()).find((row) => row.id === id)?.tries).toBe(0);
  });

  it('takes a form that the browser sent by itself, before the script ran', async () => {
    // The address cannot be taken without the bot check, which needs the script.
    const sent = await routes().send(
      post('/sign-in/email', { page: `${PAGE}?sent=${uuidv7()}`, email: 'early@example.com' }),
    );
    expect(sent.status).toBe(303);
    expect(sent.headers.get('location')).toBe(`${PAGE}?sent=again`);
    expect(await rows()).toEqual([]);

    const id = await sentTo('early@example.com');
    const wrong = await enter({ sent: id, code: await wrongFor(id) }, {});
    expect(wrong.status).toBe(303);
    expect(wrong.headers.get('location')).toBe(`${PAGE}?sent=${id}&wrong=1`);
    const right = await enter({ sent: id, code: await codeIn(id) }, {});
    expect(right.status).toBe(303);
    expect(right.headers.get('location')).toBe(PAGE);
    expect(await signedIn(right)).toMatchObject({ email: 'early@example.com' });
    const used = await enter({ sent: id, code: await codeIn(id) }, {});
    expect(used.headers.get('location')).toBe(`${PAGE}?sent=${id}`);
  });

  it('gets nobody anywhere but to a page of ours', async () => {
    for (const page of ['https://evil.example/x', '//evil.example', '/\\evil.example', '']) {
      const id = await sentTo('traveller@example.com');
      const response = await routes().enter(
        post('/sign-in/code', { page, sent: id, code: await codeIn(id) }),
      );
      expect(response.headers.get('location'), page).toBe('/');
      await db.sql`TRUNCATE rate_limit_hits`;
    }
  });

  it('keeps the code and its email together, or neither', async () => {
    const broken = {
      queue: async () => ({ ...queue, send: () => Promise.reject(new Error('the queue is down')) }),
    } as Partial<EmailSignInDeps>;
    await expect(ask({ email: 'lost@example.com' }, { deps: broken })).rejects.toThrow(
      'the queue is down',
    );
    expect(await rows()).toEqual([]);
  });

  it('refuses a form that is too large', async () => {
    const response = await routes().send(
      post('/sign-in/email', { page: PAGE, email: 'x'.repeat(5000) }, BY_SCRIPT),
    );
    expect(response.status).toBe(413);
  });

  it('tells a page where the form on it stands, from its address', async () => {
    const start = (search: Record<string, string | string[]>) =>
      emailSignInStart(PAGE, search, () => app, now);
    const fresh = {
      page: PAGE,
      botCheck: {
        siteKey: '0x4AAAAAAA000000000000',
        script: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
      },
      sent: null,
      problem: null,
      minutes: 10,
    };
    expect(await start({})).toEqual(fresh);
    expect(await start({ sent: 'again' })).toEqual({ ...fresh, problem: 'again' });
    for (const sent of ['nonsense', uuidv7(), ['a', 'b']]) {
      expect(await start({ sent, wrong: '1' }), String(sent)).toEqual(fresh);
    }
    // Whose code it is, the page is not told: whoever has its address may be somebody else.
    const id = await sentTo('reload@example.com');
    expect(await start({ sent: id })).toEqual({ ...fresh, sent: { id, live: true } });
    expect(await start({ sent: id, wrong: '1' })).toEqual({
      ...fresh,
      sent: { id, live: true },
      problem: 'wrong',
    });
    await enter({ sent: id, code: await codeIn(id) });
    expect(await start({ sent: id, wrong: '1' })).toEqual({ ...fresh, sent: { id, live: false } });
  });
});
