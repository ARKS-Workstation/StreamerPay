import { FRESH_SIGN_IN_SECONDS, ROUTE_LIMITS, type SessionMethod } from '@sp/config';
import {
  createRateLimiter,
  createSessionStore,
  emailChangeLink,
  MESSAGE_SEND_JOB,
  migrate,
  type RateLimiter,
  type SessionStore,
  type TransactionalQueue,
} from '@sp/db';
import {
  emailChangeToken,
  generateKeyEntry,
  hashSessionToken,
  parseKeyring,
  SESSION_COOKIE_NAME,
  unsubscribeToken,
} from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { newAddressRoutes } from './lib/new-address';

/** A creator's new address (Creator Terms 26.6): the form's route and the one behind the link. */
describe('giving us a new address', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let limiter: RateLimiter;
  const START = new Date('2027-03-03T12:00:00Z');
  let now = START;
  const clock = () => now;
  const later = (seconds: number) => new Date(now.getTime() + seconds * 1000);
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const jobs: { name: string; messageId: string }[] = [];
  const queue: TransactionalQueue = {
    send: (name, { payload }) => {
      jobs.push({ name, messageId: (payload as { messageId: string }).messageId });
      return Promise.resolve('job');
    },
  };
  let n = 0;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app, { clock });
    limiter = createRateLimiter(app, (scope, value) => hashSessionToken(`${scope}:${value}`));
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(() => {
    now = START;
    jobs.length = 0;
  });

  const routes = newAddressRoutes(() => ({
    sql: app,
    sessions,
    queue: () => Promise.resolve(queue),
    limiter,
    sealing,
    clientIp: () => `198.51.100.${n % 250}`,
    clock,
  }));

  /** A creator, stopped as `reason` says, signed in with `method`. */
  async function someone(
    reason: 'bounce' | 'complaint' | 'manual' | null = 'bounce',
    method: SessionMethod = 'twitch',
  ) {
    n += 1;
    const email = `old${n}@example.com`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    const [creator] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${userId}, ${`moved_${n}`}) RETURNING id
    `;
    if (reason) {
      await db.sql`
        INSERT INTO suppressions (email_normalized, reason, source, created_at)
        VALUES (${email}, ${reason}, 'test', ${START})
      `;
    }
    const signIn = async (by: SessionMethod) => {
      const { token } = await sessions.signIn({ userId, method: by, presentedToken: null });
      return `${SESSION_COOKIE_NAME}=${token}`;
    };
    return {
      creatorId: creator?.id ?? '',
      email,
      cookie: await signIn(method),
      signIn,
      address: async () => {
        const [row] = await db.sql<{ email: string }[]>`
          SELECT email FROM users WHERE id = ${userId}
        `;
        return row?.email;
      },
    };
  }

  const ask = async (cookie: string | null, body: unknown) => {
    const response = await routes.ask(
      new Request('https://streamerpay.example/dashboard/settings/email/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    );
    const { error } = (await response.json().catch(() => ({}))) as { error?: { code: string } };
    return [response.status, error?.code ?? response.headers.get('cache-control')];
  };
  const confirm = async (cookie: string | null, token: string | null) => {
    const response = await routes.confirm(
      new Request('https://streamerpay.example/dashboard/settings/email/confirm', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          ...(cookie ? { cookie } : {}),
        },
        body: new URLSearchParams(token ? { t: token } : {}),
      }),
    );
    return [response.status, response.headers.get('location')];
  };
  const linkTo = (messageId: string) => emailChangeToken(sealing, messageId);
  const PAGE = '/dashboard/settings/email';

  it('sends a link to the new address, and changes nothing before it is opened', async () => {
    const maya = await someone();
    expect(await ask(maya.cookie, { email: '  New.Maya@example.org ' })).toEqual([204, 'no-store']);
    expect(jobs).toEqual([{ name: MESSAGE_SEND_JOB, messageId: expect.any(String) as string }]);
    const messageId = jobs[0]?.messageId ?? '';
    const [message] = await db.sql`
      SELECT kind, recipient, creator_id, template_id FROM messages WHERE id = ${messageId}
    `;
    expect(message).toEqual({
      kind: 'service',
      recipient: 'new.maya@example.org',
      creator_id: maya.creatorId,
      template_id: 'account.email_change',
    });
    expect(await maya.address()).toBe(maya.email);

    const token = linkTo(messageId);
    expect(await confirm(maya.cookie, token)).toEqual([303, `${PAGE}?t=${token}`]);
    expect(await maya.address()).toBe('new.maya@example.org');
    // A second press finds it done.
    expect(await confirm(maya.cookie, token)).toEqual([303, `${PAGE}?t=${token}`]);
    const link = { messageId, creatorId: maya.creatorId, now };
    expect(await emailChangeLink(app, link)).toMatchObject({ state: 'done' });
  });

  it('asks for a sign-in with Twitch or Google of a moment ago', async () => {
    const body = { email: 'new@example.org' };
    expect(await ask(null, body)).toEqual([401, 'signed_out']);
    // A code goes to the address that is to be replaced, or to somebody who reads it.
    const code = await someone('bounce', 'email_code');
    expect(await ask(code.cookie, body)).toEqual([401, 'signed_out']);

    const maya = await someone('bounce', 'google');
    now = later(FRESH_SIGN_IN_SECONDS - 1);
    expect(await ask(maya.cookie, body)).toEqual([204, 'no-store']);
    now = later(1);
    expect(await ask(maya.cookie, body)).toEqual([403, 'sign_in_again']);
    expect(jobs).toHaveLength(1);
    // The link itself asks only who they are: the email may take longer than that.
    const token = linkTo(jobs[0]?.messageId ?? '');
    expect(await confirm(maya.cookie, token)).toEqual([303, `${PAGE}?t=${token}`]);
    expect(await maya.address()).toBe('new@example.org');
  });

  it('is only for an address that our mail does not reach, and for another one than that', async () => {
    const maya = await someone('complaint');
    expect(await ask(maya.cookie, { email: maya.email.toUpperCase() })).toEqual([
      409,
      'same_address',
    ]);
    for (const reason of [null, 'manual'] as const) {
      const other = await someone(reason);
      expect(await ask(other.cookie, { email: `new${n}@example.org` })).toEqual([
        409,
        'not_stopped',
      ]);
    }
    expect(jobs).toEqual([]);
  });

  it('refuses what is no address, and more than a few tries a day', async () => {
    const maya = await someone();
    for (const body of [null, {}, { email: '' }, { email: 'maya' }, { email: ['a@example.org'] }]) {
      expect({ body, got: await ask(maya.cookie, body) }).toEqual({
        body,
        got: [400, 'bad_email'],
      });
    }
    const { limit } = ROUTE_LIMITS['email_change.ask'].account;
    for (let i = 0; i < limit; i += 1) {
      expect((await ask(maya.cookie, { email: `try${i}@example.org` }))[0]).toBe(204);
    }
    expect(await ask(maya.cookie, { email: 'more@example.org' })).toEqual([429, 'rate_limited']);
    expect(jobs).toHaveLength(limit);
  });

  it('gives an address only to the account that asked', async () => {
    const [maya, leo] = [await someone(), await someone()];
    await ask(maya.cookie, { email: `mine${n}@example.org` });
    const token = linkTo(jobs[0]?.messageId ?? '');
    // Nor to whoever is in that account with the code of an email, which may be somebody else.
    for (const cookie of [null, leo.cookie, await maya.signIn('email_code')]) {
      expect(await confirm(cookie, token)).toEqual([303, `${PAGE}?t=${token}`]);
    }
    expect([await maya.address(), await leo.address()]).toEqual([maya.email, leo.email]);
  });

  it('takes no other link than its own, and always leads back to its own page', async () => {
    const maya = await someone();
    const other = unsubscribeToken(sealing, 'new@example.org');
    expect(await confirm(maya.cookie, other)).toEqual([303, `${PAGE}?t=${other}`]);
    expect(await confirm(maya.cookie, null)).toEqual([303, PAGE]);
    // Whatever was sent comes back as the page's own parameter and as nothing else.
    expect(await confirm(maya.cookie, 'https://evil.example\r\nX: 1&u=2')).toEqual([
      303,
      `${PAGE}?t=https%3A%2F%2Fevil.example%0D%0AX%3A%201%26u%3D2`,
    ]);
    expect(await maya.address()).toBe(maya.email);
  });
});
